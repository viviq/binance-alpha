import { MarketSnapshot } from '../services/binanceService';
import {
  alphaFuturesItem,
  cexFuturesItem,
  mergeFuturesItems,
  pickSupply,
  resolveSpotPair,
  stripUnitPrefix,
  supplyMarketValues,
} from '../services/futuresList';
import { CoinData } from '../types';

function snapshot(): MarketSnapshot {
  return {
    spotOk: true,
    futuresOk: true,
    spotTickers: new Map<string, any>([
      ['PEPEUSDT', { symbol: 'PEPEUSDT', lastPrice: '0.00001', priceChangePercent: '3', quoteVolume: '500', count: 10 }],
      ['1000SATSUSDT', { symbol: '1000SATSUSDT', lastPrice: '0.05', priceChangePercent: '1', quoteVolume: '100', count: 5 }],
      ['BERAUSDT', { symbol: 'BERAUSDT', lastPrice: '2', priceChangePercent: '-4', quoteVolume: '900', count: 7 }],
      // 已下架现货：没有成交
      ['OLDUSDT', { symbol: 'OLDUSDT', lastPrice: '1', priceChangePercent: '0', quoteVolume: '0', count: 0 }],
    ]),
    futuresSymbols: new Map<string, any>([
      ['1000PEPEUSDT', { symbol: '1000PEPEUSDT', baseAsset: '1000PEPE', onboardDate: Date.parse('2023-05-05') }],
      ['1000SATSUSDT', { symbol: '1000SATSUSDT', baseAsset: '1000SATS', onboardDate: Date.parse('2023-12-12') }],
      ['BERAUSDT', { symbol: 'BERAUSDT', baseAsset: 'BERA', onboardDate: Date.parse('2025-02-06') }],
      ['OLDUSDT', { symbol: 'OLDUSDT', baseAsset: 'OLD', onboardDate: Date.parse('2025-06-01') }],
    ]),
    futuresTickers: new Map<string, any>([
      ['1000PEPEUSDT', { lastPrice: '0.01', priceChangePercent: '2', quoteVolume: '1000' }],
      ['1000SATSUSDT', { lastPrice: '0.05', priceChangePercent: '1', quoteVolume: '200' }],
      ['BERAUSDT', { lastPrice: '2.02', priceChangePercent: '-3', quoteVolume: '3000' }],
      ['OLDUSDT', { lastPrice: '0.9', priceChangePercent: '5', quoteVolume: '50' }],
    ]),
  };
}

describe('stripUnitPrefix / resolveSpotPair', () => {
  it('去掉数量前缀，但保留以数字开头的真实名称', () => {
    expect(stripUnitPrefix('1000PEPE')).toBe('PEPE');
    expect(stripUnitPrefix('1MBABYDOGE')).toBe('BABYDOGE');
    expect(stripUnitPrefix('0G')).toBe('0G');
  });

  it('优先匹配不带前缀的现货，其次带前缀的现货，忽略已下架现货', () => {
    const s = snapshot();
    expect(resolveSpotPair('1000PEPE', s)).toEqual({ pair: 'PEPEUSDT', unit: 1 });
    expect(resolveSpotPair('1000SATS', s)).toEqual({ pair: '1000SATSUSDT', unit: 1000 });
    expect(resolveSpotPair('OLD', s)).toBeNull();
  });
});

describe('cexFuturesItem', () => {
  it('带前缀合约按单个代币计价，现货价格优先', () => {
    const item = cexFuturesItem('1000PEPEUSDT', snapshot(), new Map([['1000PEPEUSDT', 1000]]), new Map([['PEPEUSDT', '2023-05-05T00:00:00.000Z']]))!;
    expect(item.symbol).toBe('PEPE');
    expect(item.source).toBe('cex');
    expect(item.spot_symbol).toBe('PEPEUSDT');
    expect(item.current_price).toBeCloseTo(0.00001);
    expect(item.futures_data.futures_price).toBeCloseTo(0.00001);
    expect(item.futures_data.open_interest).toBeCloseTo(10);
    expect(item.market_cap).toBeNull();
    expect(item.first_listed_at).toBe('2023-05-05T00:00:00.000Z');
  });

  it('首次上线时间取现货与合约中较早者', () => {
    const item = cexFuturesItem('BERAUSDT', snapshot(), new Map(), new Map([['BERAUSDT', '2025-02-06T08:00:00.000Z']]))!;
    expect(item.first_listed_at).toBe('2025-02-06T00:00:00.000Z');
    expect(item.spot_listed_at).toBe('2025-02-06T08:00:00.000Z');
  });

  it('没有在交易的现货时用合约价格', () => {
    const item = cexFuturesItem('OLDUSDT', snapshot(), new Map(), new Map())!;
    expect(item.spot_symbol).toBeNull();
    expect(item.current_price).toBeCloseTo(0.9);
    expect(item.price_change).toBe(5);
  });
});

describe('alphaFuturesItem / mergeFuturesItems', () => {
  const coin = {
    symbol: 'BERA', name: 'Berachain', alpha_listing_time: '2025-01-01T00:00:00.000Z',
    current_price: 2, market_cap: 100, circulating_supply: 50, fdv: 400, volume_24h: 10, price_change: 1,
    last_updated: '', is_active: true,
    futures_data: { is_listed: true, listing_time: '2025-02-06T00:00:00.000Z', futures_price: 2.01 },
  } as CoinData;

  it('未上合约或没有价格时不生成条目', () => {
    expect(alphaFuturesItem({ ...coin, futures_data: { is_listed: false } }, 'BERAUSDT', null, new Map())).toBeNull();
    expect(alphaFuturesItem({ ...coin, current_price: null }, 'BERAUSDT', null, new Map())).toBeNull();
  });

  it('同一合约交易对以 Alpha 条目为准', () => {
    const alpha = alphaFuturesItem(coin, 'BERAUSDT', 'BERAUSDT', new Map())!;
    const cex = cexFuturesItem('BERAUSDT', snapshot(), new Map(), new Map())!;
    const pepe = cexFuturesItem('1000PEPEUSDT', snapshot(), new Map(), new Map())!;
    const merged = mergeFuturesItems([alpha], [cex, pepe]);
    expect(merged).toHaveLength(2);
    expect(merged.find(i => i.futures_symbol === 'BERAUSDT')!.source).toBe('alpha');
    expect(merged.find(i => i.futures_symbol === 'BERAUSDT')!.fdv).toBe(400);
  });
});

describe('供应量与市值', () => {
  it('同代码多个资产时按价格挑选，都对不上则不用', () => {
    const monero = { circulating: 18e6, total: 18e6, max: null, price: 350 };
    const moneroAi = { circulating: 1, total: 18e6, max: 18e6, price: 0.0002 };
    expect(pickSupply([moneroAi, monero], 340)).toBe(monero);
    expect(pickSupply([moneroAi, monero], 1)).toBeNull();
    expect(pickSupply(undefined, 1)).toBeNull();
  });

  it('FDV 优先用最大供应量，没有则用总量，且不小于流通市值', () => {
    expect(supplyMarketValues({ circulating: 10, total: 50, max: 100, price: 2 }, 2)).toEqual({ market_cap: 20, fdv: 200 });
    expect(supplyMarketValues({ circulating: 10, total: 50, max: null, price: 2 }, 2)).toEqual({ market_cap: 20, fdv: 100 });
    expect(supplyMarketValues({ circulating: 10, total: 5, max: null, price: 2 }, 2)).toEqual({ market_cap: 20, fdv: 20 });
    expect(supplyMarketValues(null, 2)).toEqual({ market_cap: null, fdv: null });
  });

  it('未经 Alpha 的合约按当前价格计算流通市值和 FDV（带前缀合约按去前缀代码查）', () => {
    const supplies = new Map([
      ['PEPE', [{ circulating: 4e14, total: 4e14, max: null, price: 0.000011 }]],
      ['BERA', [{ circulating: 100, total: 500, max: null, price: 1.9 }]],
    ]);
    const pepe = cexFuturesItem('1000PEPEUSDT', snapshot(), new Map(), new Map(), supplies)!;
    expect(pepe.market_cap).toBeCloseTo(4e9);
    expect(pepe.fdv).toBeCloseTo(4e9);
    const bera = cexFuturesItem('BERAUSDT', snapshot(), new Map(), new Map(), supplies)!;
    expect(bera.market_cap).toBeCloseTo(200);
    expect(bera.fdv).toBeCloseTo(1000);
  });
});
