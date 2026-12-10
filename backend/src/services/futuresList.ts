import { CoinData, FuturesData } from '../types';
import { MarketSnapshot } from './binanceService';
import { cexUnitMultiplier, positiveOrNull, toFiniteNumber } from './coinBuilder';

// 合约页的数据来源：上过 Alpha 的代币，或直接在币安上线（未经 Alpha）的代币
export type FuturesSource = 'alpha' | 'cex';

// 合约页的一行数据
export interface FuturesListItem {
  symbol: string;
  name: string;
  source: FuturesSource;
  // 币安合约交易对（如 1000PEPEUSDT），作为隐藏名单和前端行的唯一键
  futures_symbol: string;
  // 对应的币安现货交易对，没有现货时为 null
  spot_symbol: string | null;
  current_price: number | null;
  price_change: number | null;
  volume_24h: number | null;
  market_cap: number | null;
  fdv: number | null;
  futures_data: FuturesData;
  // 币安现货首次上线时间（第一根日 K 线的开盘时间）
  spot_listed_at: string | null;
  // 首次在币安上线的时间：现货上线时间与合约上线时间中较早者，前端按它筛选新老项目
  first_listed_at: string | null;
  // 仅管理接口返回：是否在隐藏名单中
  hidden?: boolean;
}

const UNIT_PREFIX = /^(1000000|100000|10000|1000|1M)(?=[A-Z])/;

// 去掉合约代码的数量前缀：1000PEPE -> PEPE
export function stripUnitPrefix(base: string): string {
  return base.replace(UNIT_PREFIX, '');
}

// 有成交的现货 ticker 才视为在交易（已下架的交易对 24h ticker 里成交笔数为 0）
function isTradingSpot(ticker: any): boolean {
  return !!ticker && Number(ticker.count) > 0 && positiveOrNull(ticker.lastPrice) !== null;
}

/**
 * 找到合约 baseAsset 对应的现货交易对。
 * 先找去掉数量前缀的代码（PEPEUSDT），再找带前缀的代码（1000SATSUSDT，价格同样按每 N 个计）。
 */
export function resolveSpotPair(base: string, snapshot: MarketSnapshot): { pair: string; unit: number } | null {
  const token = stripUnitPrefix(base);
  if (isTradingSpot(snapshot.spotTickers.get(`${token}USDT`))) return { pair: `${token}USDT`, unit: 1 };
  if (token !== base && isTradingSpot(snapshot.spotTickers.get(`${base}USDT`))) {
    return { pair: `${base}USDT`, unit: cexUnitMultiplier(base) };
  }
  return null;
}

function earliest(...dates: Array<string | null | undefined>): string | null {
  const times = dates.map(d => (d ? Date.parse(d) : NaN)).filter(t => !Number.isNaN(t));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

// 由 Alpha 采集结果生成合约页条目（只接受已上线合约且有价格的币）
export function alphaFuturesItem(
  coin: CoinData,
  futuresSymbol: string,
  spotSymbol: string | null,
  spotListedAt: Map<string, string>
): FuturesListItem | null {
  if (!coin.futures_data?.is_listed || !coin.current_price || coin.current_price <= 0) return null;
  const spotListed = spotSymbol ? spotListedAt.get(spotSymbol) ?? null : null;
  return {
    symbol: coin.symbol,
    name: coin.name,
    source: 'alpha',
    futures_symbol: futuresSymbol,
    spot_symbol: spotSymbol,
    current_price: coin.current_price,
    price_change: coin.price_change,
    volume_24h: coin.volume_24h,
    market_cap: coin.market_cap,
    fdv: coin.fdv ?? null,
    futures_data: coin.futures_data,
    spot_listed_at: spotListed,
    first_listed_at: earliest(spotListed, coin.futures_data.listing_time),
  };
}

/**
 * 由行情快照生成未经 Alpha 的合约条目。
 * 价格优先用现货，没有现货时用合约价格；拿不到流通量/总量，所以市值和 FDV 为空。
 */
export function cexFuturesItem(
  futuresSymbol: string,
  snapshot: MarketSnapshot,
  openInterests: Map<string, number>,
  spotListedAt: Map<string, string>
): FuturesListItem | null {
  const info = snapshot.futuresSymbols.get(futuresSymbol);
  const futuresTicker = snapshot.futuresTickers.get(futuresSymbol);
  if (!info || !futuresTicker) return null;

  const base: string = info.baseAsset || futuresSymbol.replace(/USDT$/, '');
  const unit = cexUnitMultiplier(base);
  const rawFuturesPrice = positiveOrNull(futuresTicker.lastPrice);
  const futuresPrice = rawFuturesPrice === null ? null : rawFuturesPrice / unit;

  const spot = resolveSpotPair(base, snapshot);
  const spotTicker = spot ? snapshot.spotTickers.get(spot.pair) : null;
  const rawSpotPrice = spotTicker ? positiveOrNull(spotTicker.lastPrice) : null;
  const spotPrice = rawSpotPrice === null || !spot ? null : rawSpotPrice / spot.unit;

  const currentPrice = spotPrice ?? futuresPrice;
  if (currentPrice === null) return null;

  const oiContracts = openInterests.get(futuresSymbol);
  const listingTime = new Date(info.onboardDate || Date.now()).toISOString();
  const spotListed = spot ? spotListedAt.get(spot.pair) ?? null : null;

  return {
    symbol: stripUnitPrefix(base),
    name: base,
    source: 'cex',
    futures_symbol: futuresSymbol,
    spot_symbol: spot?.pair ?? null,
    current_price: currentPrice,
    price_change: toFiniteNumber((spotTicker ?? futuresTicker).priceChangePercent),
    volume_24h: toFiniteNumber((spotTicker ?? futuresTicker).quoteVolume),
    market_cap: null,
    fdv: null,
    futures_data: {
      is_listed: true,
      listing_time: listingTime,
      futures_price: futuresPrice,
      // openInterest 为合约张数（按带前缀的单位计），乘以合约原始价格得到 USDT 价值
      open_interest: oiContracts !== undefined && rawFuturesPrice !== null ? oiContracts * rawFuturesPrice : null,
      futures_volume_24h: toFiniteNumber(futuresTicker.quoteVolume),
    },
    spot_listed_at: spotListed,
    first_listed_at: earliest(spotListed, listingTime),
  };
}

// 将 Alpha 条目与未经 Alpha 的合约条目合并（同一合约交易对以 Alpha 条目为准）
export function mergeFuturesItems(alphaItems: FuturesListItem[], cexItems: FuturesListItem[]): FuturesListItem[] {
  const byPair = new Map<string, FuturesListItem>();
  for (const item of cexItems) byPair.set(item.futures_symbol, item);
  for (const item of alphaItems) byPair.set(item.futures_symbol, item);
  return Array.from(byPair.values());
}
