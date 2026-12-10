import { BinanceService, MarketSnapshot } from './binanceService';
import { dbService, NotificationInput } from '../database/dbService';
import { messageQueue } from './messageQueue';
import { logger } from '../utils/logger';
import { announcementService } from './announcementService';
import { CoinData } from '../types';
import { buildCoinData, binancePairSymbol, selectMatchingMarketData } from './coinBuilder';
import {
  FuturesListItem,
  TokenSupply,
  alphaFuturesItem,
  cexFuturesItem,
  mergeFuturesItems,
  resolveSpotPair,
  stripUnitPrefix,
} from './futuresList';
import { CACHE_KEYS } from './messageQueue';

// 一轮采集中单个 Alpha 币种的处理结果
interface ProcessedCoin {
  coin: CoinData;
  futuresSymbol: string;
  // 现货数据与该 Alpha 代币匹配时的现货交易对
  spotSymbol: string | null;
}

// 合约页列表缓存时长：每 5 分钟采集一次会覆盖，过期只发生在采集长时间失败时
const FUTURES_LIST_TTL_SECONDS = 3600;
// 每轮最多补查的现货上线时间数量（每个交易对只查一次，之后存库），避免首次运行时请求过于集中
const SPOT_LISTING_LOOKUPS_PER_RUN = 150;
// 供应量变化很慢，每 30 分钟刷新一次
const SUPPLY_REFRESH_MS = 30 * 60 * 1000;

export class DataCollector {
  private binanceService: BinanceService;
  private isCollecting: boolean = false;
  private existingCoins: Map<string, CoinData> = new Map();
  private supplies: Map<string, TokenSupply[]> = new Map();
  private suppliesFetchedAt = 0;

  constructor() {
    this.binanceService = new BinanceService();
  }

  // 开始数据收集
  async startCollection(): Promise<void> {
    if (this.isCollecting) {
      logger.info('数据收集已在进行中');
      return;
    }

    this.isCollecting = true;
    logger.info('开始数据收集...');

    const startTime = Date.now();
    const logId = await dbService.startCollectionLog('full_collection');

    try {
      // 加载现有币种数据用于检测新增
      await this.loadExistingCoins();

      // 执行一次数据收集
      await this.collectAllData();

      // 抓取即将上线的合约（每次数据采集时更新）
      try {
        await this.collectUpcomingFutures();
      } catch (error) {
        if (process.env.NODE_ENV !== 'production') {
          logger.error('抓取即将上线合约失败:', error);
        }
      }

      const duration = Date.now() - startTime;
      await dbService.completeCollectionLog(logId, 'success', this.existingCoins.size, duration);

      logger.info(`数据收集完成，耗时 ${duration}ms`);
    } catch (error) {
      const duration = Date.now() - startTime;
      await dbService.completeCollectionLog(logId, 'failed', 0, duration, String(error));
      logger.error('数据收集失败:', error);
    } finally {
      this.isCollecting = false;
    }
  }

  // 加载现有币种数据
  private async loadExistingCoins(): Promise<void> {
    try {
      const coins = await dbService.getAllCoins();
      this.existingCoins = new Map(coins.map(coin => [coin.symbol, coin]));
      logger.info(`加载了 ${this.existingCoins.size} 个现有币种`);
    } catch (error) {
      logger.error('加载现有币种失败:', error);
    }
  }

  // 停止数据收集
  stopCollection(): void {
    this.isCollecting = false;
    logger.info('数据收集已停止');
  }

  // 并发处理池大小
  private readonly CONCURRENT_LIMIT = 10;

  // 收集所有数据
  // 每轮请求：Alpha 列表 1 次 + 行情快照 3 次 + 每个永续合约的未平仓量各 1 次（限并发）
  //          + 尚未记录的现货上线时间（每个交易对只查一次）
  private async collectAllData(): Promise<void> {
    logger.info('开始收集币种数据...');

    const [rawAlphaCoins, snapshot] = await Promise.all([
      this.binanceService.getAlphaCoins(),
      this.binanceService.getMarketSnapshot(),
    ]);
    // 按 symbol 去重（保留最后一条），避免重复通知和重复请求
    const alphaCoins = Array.from(
      new Map(rawAlphaCoins.filter(c => c.symbol).map(c => [c.symbol as string, c])).values()
    );
    logger.info(
      `获取到 ${alphaCoins.length} 个Alpha币种，现货行情 ${snapshot.spotOk ? snapshot.spotTickers.size : '不可用'}，` +
      `合约 ${snapshot.futuresOk ? snapshot.futuresSymbols.size : '不可用'}`
    );

    // Alpha 列表拿不到时不写库、不推送，避免用空列表覆盖前端数据
    if (alphaCoins.length === 0) {
      logger.warn('Alpha 币种列表为空，跳过本轮保存');
      return;
    }

    // 合约页展示全部加密货币永续合约（包括未经 Alpha 的），所以为每个合约请求未平仓量
    const openInterests = await this.binanceService.getOpenInterests(
      Array.from(snapshot.futuresSymbols.keys()),
      this.CONCURRENT_LIMIT
    );

    const processed: ProcessedCoin[] = [];
    for (const alphaCoin of alphaCoins) {
      const result = this.processCoinData(alphaCoin, snapshot, openInterests);
      if (result) processed.push(result);
    }

    await this.saveData(processed.map(p => p.coin));

    // 合约页列表失败不影响主数据
    try {
      await this.updateFuturesList(processed, snapshot, openInterests);
    } catch (error) {
      logger.error('更新合约页列表失败:', error);
    }
  }

  // 生成合约页列表（Alpha 上线的合约 + 未经 Alpha 直接上线的合约）并写入缓存
  private async updateFuturesList(
    processed: ProcessedCoin[],
    snapshot: MarketSnapshot,
    openInterests: Map<string, number>
  ): Promise<void> {
    // 本轮拿不到合约数据时保留上一轮的列表
    if (!snapshot.futuresOk) return;

    const alphaListed = processed.filter(p => p.coin.futures_data?.is_listed);
    const alphaPairs = new Set(alphaListed.map(p => p.futuresSymbol));
    const cexPairs = Array.from(snapshot.futuresSymbols.keys()).filter(pair => !alphaPairs.has(pair));

    // 补查尚未记录的现货上线时间
    const spotListedAt = await dbService.getSpotListingDates();
    const spotPairs = new Set<string>();
    for (const p of alphaListed) if (p.spotSymbol) spotPairs.add(p.spotSymbol);
    for (const pair of cexPairs) {
      const base = snapshot.futuresSymbols.get(pair)?.baseAsset || pair.replace(/USDT$/, '');
      const spot = resolveSpotPair(base, snapshot);
      if (spot) spotPairs.add(spot.pair);
    }
    const missing = Array.from(spotPairs).filter(pair => !spotListedAt.has(pair)).slice(0, SPOT_LISTING_LOOKUPS_PER_RUN);
    if (missing.length > 0) {
      const fetched = await this.binanceService.getSpotFirstOpenTimes(missing);
      await dbService.saveSpotListingDates(fetched);
      fetched.forEach((time, pair) => spotListedAt.set(pair, time));
      logger.info(`补充现货上线时间 ${fetched.size}/${missing.length} 个`);
    }

    const supplies = await this.getSupplies(cexPairs.map(pair => {
      const base = snapshot.futuresSymbols.get(pair)?.baseAsset || pair.replace(/USDT$/, '');
      return stripUnitPrefix(base);
    }));

    const alphaItems = alphaListed
      .map(p => alphaFuturesItem(p.coin, p.futuresSymbol, p.spotSymbol, spotListedAt))
      .filter((item): item is FuturesListItem => item !== null);
    const cexItems = cexPairs
      .map(pair => cexFuturesItem(pair, snapshot, openInterests, spotListedAt, supplies))
      .filter((item): item is FuturesListItem => item !== null);

    const items = mergeFuturesItems(alphaItems, cexItems);
    await messageQueue.setCache(CACHE_KEYS.FUTURES_LIST, items, FUTURES_LIST_TTL_SECONDS);
    logger.info(`合约页列表已更新：Alpha ${alphaItems.length} 个，非 Alpha ${cexItems.length} 个`);
  }

  /**
   * 未经 Alpha 的合约代币的供应量：先用币安币种列表，查不到的（只有合约没有现货）再查 CMC。
   * 结果缓存 30 分钟；本次刷新失败时沿用上一次的数据。
   */
  private async getSupplies(tokens: string[]): Promise<Map<string, TokenSupply[]>> {
    if (this.supplies.size > 0 && Date.now() - this.suppliesFetchedAt < SUPPLY_REFRESH_MS) return this.supplies;

    const supplies = await this.binanceService.getBinanceSupplies();
    const missing = Array.from(new Set(tokens)).filter(token => !supplies.has(token));
    const cmc = await this.binanceService.getCmcSupplies(missing);
    cmc.forEach((list, token) => supplies.set(token, list));

    if (supplies.size > 0) {
      this.supplies = supplies;
      this.suppliesFetchedAt = Date.now();
      logger.info(`供应量已刷新：币安 ${supplies.size - cmc.size} 个，CMC ${cmc.size}/${missing.length} 个`);
    }
    return this.supplies;
  }

  // 处理单个币种数据（纯计算，不发网络请求）
  private processCoinData(
    alphaCoin: Partial<CoinData>,
    snapshot: MarketSnapshot,
    openInterests: Map<string, number>
  ): ProcessedCoin | null {
    try {
      const pairSymbol = binancePairSymbol(alphaCoin);
      const rawFutures = this.binanceService.buildFuturesData(pairSymbol, snapshot, openInterests);
      const rawTicker = snapshot.spotTickers.get(pairSymbol) ?? null;

      // 同代码不一定是同一资产：价格对不上时丢弃对应的现货/合约数据
      const { tickerData, futuresData } = selectMatchingMarketData(alphaCoin, rawTicker, rawFutures);
      return {
        coin: buildCoinData(alphaCoin, tickerData, futuresData),
        futuresSymbol: pairSymbol,
        spotSymbol: tickerData ? pairSymbol : null,
      };
    } catch (error) {
      logger.error(`处理币种 ${alphaCoin.symbol} 失败:`, error);
      return null;
    }
  }

  // 保存数据：一个事务内批量写入，提交成功后再推送事件
  private async saveData(coinDataList: CoinData[]): Promise<void> {
    const notifications: NotificationInput[] = [];
    const newCoins: CoinData[] = [];
    const newFutures: CoinData[] = [];

    for (const coin of coinDataList) {
      const existingCoin = this.existingCoins.get(coin.symbol);

      if (coin.futures_data?.is_listed && !existingCoin?.futures_data?.is_listed) {
        newFutures.push(coin);
        notifications.push({ type: 'success', title: '合约上线', message: `${coin.symbol} 永续合约已上线`, coinSymbol: coin.symbol });
      }

      if (!existingCoin) {
        newCoins.push(coin);
        notifications.push({ type: 'info', title: 'Alpha上线', message: `${coin.symbol} 已在Alpha平台上线`, coinSymbol: coin.symbol });
      }
    }

    await dbService.saveCollectionResults(coinDataList, notifications);

    await Promise.all([
      ...newFutures.map(coin => messageQueue.publishNewFutures(coin)),
      ...newCoins.map(coin => messageQueue.publishNewCoin(coin)),
    ]);

    // 先使缓存失效，再通知各实例的 WebSocket 推送最新数据（推送时会重新读库并回填缓存）
    await messageQueue.invalidateDataCache();
    await messageQueue.publishDataSync();

    logger.info(`数据保存完成，共处理 ${coinDataList.length} 个币种`);
  }

  // 抓取即将上线的合约
  private async collectUpcomingFutures(): Promise<void> {
    try {
      if (process.env.NODE_ENV !== 'production') {
        logger.info('开始抓取即将上线的合约...');
      }

      const upcomingFutures = await announcementService.getUpcomingFutures();

      if (upcomingFutures.length > 0) {
        // 保存到数据库
        const dataList = upcomingFutures.map(item => ({
          symbol: item.symbol,
          name: item.name,
          announcementId: item.announcementId,
          announcementTitle: item.announcementTitle,
          announcementUrl: item.announcementUrl,
          expectedListingDate: item.expectedListingDate,
          expectedListingTime: item.expectedListingDate,
        }));

        await dbService.batchUpsertUpcomingFutures(dataList);

        if (process.env.NODE_ENV !== 'production') {
          logger.info(`成功保存 ${upcomingFutures.length} 个即将上线的合约`);
        }
      }
    } catch (error: any) {
      // 如果表不存在，只记录警告而不是错误
      if (error.code === '42P01') {
        logger.warn('upcoming_futures表尚未创建，跳过即将上线合约抓取');
      } else if (process.env.NODE_ENV !== 'production') {
        logger.error('抓取即将上线合约失败:', error);
      }
    }
  }

  // 获取收集状态
  getCollectionStatus(): { isCollecting: boolean } {
    return { isCollecting: this.isCollecting };
  }
}