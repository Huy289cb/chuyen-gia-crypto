// Legacy v2.1.1 behaviour suite (4h intraday entries, live trail, partial TP); v2.2.0 daily-close is covered in v220-turtle-daily-close.test.ts
process.env.TURTLE_EXECUTION_MODE = 'intraday4h';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/portfolio/hybrid-live-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/portfolio/hybrid-live-notice')>();
  return {
    ...actual,
    sendHybridTelegram: vi.fn().mockResolvedValue(['999']),
  };
});

import {
  HybridLiveWorker,
  DONCHIAN_LOOKBACK_DAYS,
  VOLUME_LOOKBACK_DAYS,
  TURTLE_LONG_RISK_PCT,
  TURTLE_SHORT_RISK_PCT,
  TURTLE_MAX_SLOT_CAP_PCT,
  TURTLE_MAX_TOTAL_EXPOSURE_PCT,
  ceilPriceToTickSize,
  computeChandelierStop,
  computePartialTakeProfitPlan,
  computeRiskParityOrderUsd,
  PARTIAL_TP_TRIGGER_PCT,
  computeTurtleIndicators,
  evaluateTurtleBreakoutCandidate,
  floorPriceToTickSize,
  getCurrent4hBucketUtc,
  isPositionLockedWinner,
  resolveTurtleDualRegime,
  selectTopMomentumSymbols,
  fetchBtcDualSignal,
  type DailyKlineBar,
} from '../../src/portfolio/hybrid-worker';
import { VolatilityGridController } from '../../src/portfolio/volatility-grid';
import type { LiveBroker } from '../../src/portfolio/live-broker';

function makeSeriesBars(
  closes: number[],
  opts?: { quoteVols?: number[]; spreadPct?: number; todayOverride?: { open: number; high: number; low: number; close: number; quoteVol?: number } }
): DailyKlineBar[] {
  const DAY = 86_400_000;
  const todayMidnight = Math.floor(Date.now() / DAY) * DAY;
  const n = closes.length;
  const sp = opts?.spreadPct ?? 0.01;
  return closes.map((c, idx) => {
    const t = todayMidnight - (n - 1 - idx) * DAY;
    const isLast = idx === n - 1 && opts?.todayOverride;
    const o = isLast ? opts!.todayOverride!.open : c;
    const h = isLast ? opts!.todayOverride!.high : c * (1 + sp);
    const l = isLast ? opts!.todayOverride!.low : c * (1 - sp);
    const cl = isLast ? opts!.todayOverride!.close : c;
    const qv = isLast && opts!.todayOverride!.quoteVol !== undefined
      ? opts!.todayOverride!.quoteVol
      : (opts?.quoteVols?.[idx] ?? 10_000_000);
    return [t, String(o), String(h), String(l), String(cl), '1000', t + DAY - 1, String(qv)];
  });
}

describe('v2.1.0 Strategy: O2+O3_R3.5% @4h (Turtle15 Dual L/S)', () => {
  it('defines calibrated v2.1.0 CandB parameters (Donchian15, AvgVol20, R3.5%/3.0%, 45% cap, 1.20x exposure)', () => {
    expect(DONCHIAN_LOOKBACK_DAYS).toBe(15);
    expect(VOLUME_LOOKBACK_DAYS).toBe(20);
    expect(TURTLE_LONG_RISK_PCT).toBe(0.035);
    expect(TURTLE_SHORT_RISK_PCT).toBe(0.030);
    expect(TURTLE_MAX_SLOT_CAP_PCT).toBe(0.45);
    expect(TURTLE_MAX_TOTAL_EXPOSURE_PCT).toBe(1.20);
  });

  it('resolves BTC Dual-Trend regime accurately (Bull 3L, Neutral Cash, Bear 2S, Freeze gates)', () => {
    expect(resolveTurtleDualRegime({ btcPrice: 75000, btcEma20: 73000, btcEma50: 70000, btc1dReturn: 0.01 })).toMatchObject({
      mode: 'bull_trend',
      longSlots: 3,
      shortSlots: 0,
      longBlocked: false,
    });

    // Bear regime like 2026-11-27: BTC < EMA50 and EMA20 < EMA50 -> 0 Long / 2 Short
    expect(resolveTurtleDualRegime({ btcPrice: 61700, btcEma20: 65100, btcEma50: 71800, btc1dReturn: 0.019 })).toMatchObject({
      mode: 'bear_trend',
      longSlots: 0,
      shortSlots: 2,
      shortBlocked: false,
    });

    // Short squeeze day >= +4% freezes new Short entries while keeping Bear regime (whether intraday or rolling 24h)
    expect(resolveTurtleDualRegime({ btcPrice: 63000, btcEma20: 65100, btcEma50: 71800, btc1dReturn: 0.045 })).toMatchObject({
      mode: 'bear_trend',
      longSlots: 0,
      shortSlots: 2,
      shortBlocked: true,
    });
    expect(resolveTurtleDualRegime({ btcPrice: 63000, btcEma20: 65100, btcEma50: 71800, btc1dReturn: 0.01, btcSqueezeReturn: 0.05 })).toMatchObject({
      mode: 'bear_trend',
      longSlots: 0,
      shortSlots: 2,
      longBlocked: false,
      shortBlocked: true,
    });

    // Dead-cat bounce: BTC < EMA50 but EMA20 >= EMA50 -> Neutral Cash (0L / 0S)
    expect(resolveTurtleDualRegime({ btcPrice: 69000, btcEma20: 70500, btcEma50: 70000, btc1dReturn: 0.0 })).toMatchObject({
      mode: 'neutral_cash',
      longSlots: 0,
      shortSlots: 0,
    });

    // API failure -> signal_unavailable fail-safe
    expect(resolveTurtleDualRegime({ btcPrice: 0, btcEma20: 0, btcEma50: 0, btc1dReturn: 0, signalAvailable: false })).toMatchObject({
      mode: 'signal_unavailable',
      longSlots: 0,
      shortSlots: 0,
      longBlocked: true,
      shortBlocked: true,
    });
  });

  it('enforces strict O3 (EMA20/EMA50 alignment) and O2 (Volume >= 1.25x Avg20) for both LONG and SHORT breakouts', () => {
    // Rising trend: 100 bars from 5.0 -> 10.0, today breaks out above hi15 to 10.8
    const upCloses = Array.from({ length: 100 }, (_, i) => (i < 99 ? 5.0 + i * 0.05 : 10.8));
    const upBars = makeSeriesBars(upCloses);
    const strongVolInd = computeTurtleIndicators(upBars, { rolling24hQuoteVol: 13_000_000, rolling24hRet: 0.08 });
    const weakVolInd = computeTurtleIndicators(upBars, { rolling24hQuoteVol: 9_000_000, rolling24hRet: 0.08 });

    expect(strongVolInd).not.toBeNull();
    expect(strongVolInd!.volRatio).toBeCloseTo(1.3, 2);
    expect(evaluateTurtleBreakoutCandidate('SOLUSDT', strongVolInd!, 'LONG')).not.toBeNull();
    // Fails O2 (< 1.25x)
    expect(evaluateTurtleBreakoutCandidate('SOLUSDT', weakVolInd!, 'LONG')).toBeNull();

    // Falling trend: 100 bars from 20.0 -> 10.0, today breaks below lo15 to 9.2
    const downCloses = Array.from({ length: 100 }, (_, i) => (i < 99 ? 20.0 - i * 0.10 : 9.2));
    const downBars = makeSeriesBars(downCloses);
    const shortInd = computeTurtleIndicators(downBars, { rolling24hQuoteVol: 15_000_000, rolling24hRet: -0.07 });
    expect(shortInd).not.toBeNull();
    expect(evaluateTurtleBreakoutCandidate('AVAXUSDT', shortInd!, 'SHORT')).not.toBeNull();
    // Short rejects > +15% violent dead-cat squeeze
    const squeezeInd = computeTurtleIndicators(downBars, { rolling24hQuoteVol: 15_000_000, rolling24hRet: 0.16 });
    expect(evaluateTurtleBreakoutCandidate('AVAXUSDT', squeezeInd!, 'SHORT')).toBeNull();
  });

  it('computes Risk-Parity sizing (3.5% Long / 3.0% Short, 45% slot cap, 1.20x total cap) cleanly on $92.89', () => {
    // Long: equity $92.89, risk 3.5% ($3.25), SL 10% -> raw $32.51 (< 45% cap $41.80)
    const longSz = computeRiskParityOrderUsd({
      accountEquity: 92.89,
      side: 'LONG',
      slPct: 0.10,
      activeNotionalUsd: 0,
      minNotional: 5,
      maxEffectiveExposureUsd: 111.47,
    });
    expect(longSz.allocUsd).toBeCloseTo(32.51, 1);

    // Short: equity $92.89, risk 3.0% ($2.79), SL 10% -> raw $27.87 (< 45% cap $41.80)
    const shortSz = computeRiskParityOrderUsd({
      accountEquity: 92.89,
      side: 'SHORT',
      slPct: 0.10,
      activeNotionalUsd: 0,
      minNotional: 5,
      maxEffectiveExposureUsd: 111.47,
    });
    expect(shortSz.allocUsd).toBeCloseTo(27.87, 1);

    // Tight SL 6% -> raw 92.89*0.035/0.06 = $54.19 -> capped at 45% ($41.80)
    const cappedSz = computeRiskParityOrderUsd({
      accountEquity: 92.89,
      side: 'LONG',
      slPct: 0.06,
      activeNotionalUsd: 0,
      minNotional: 5,
      maxEffectiveExposureUsd: 111.47,
    });
    expect(cappedSz.allocUsd).toBeCloseTo(41.80, 1);

    // Total exposure 1.20x allows remaining headroom above 1.05x ($97.5 -> headroom $13.97 < 20 minNotional skip when >= $20)
    const okBeyond105 = computeRiskParityOrderUsd({
      accountEquity: 92.89,
      side: 'LONG',
      slPct: 0.10,
      activeNotionalUsd: 97.5,
      minNotional: 5,
      maxEffectiveExposureUsd: 111.47,
    });
    expect(okBeyond105.allocUsd).toBeCloseTo(13.97, 1);

    // Remaining headroom below minNotional ($20) -> skipped safely (never over-sizes!)
    const skipSz = computeRiskParityOrderUsd({
      accountEquity: 92.89,
      side: 'SHORT',
      slPct: 0.14,
      activeNotionalUsd: 97.5,
      minNotional: 20,
      maxEffectiveExposureUsd: 111.47,
    });
    expect(skipSz.allocUsd).toBe(0);
    expect(skipSz.skipReason).toContain('minNotional');
  });

  it('decouples Donchian 15d channel from 20d average quote volume (D15 breakout ignores t-18 spike while using AvgVol20)', () => {
    const DAY = 86_400_000;
    const todayMidnight = Math.floor(Date.now() / DAY) * DAY;
    const bars: DailyKlineBar[] = Array.from({ length: 100 }, (_, i) => {
      const t = todayMidnight - (99 - i) * DAY;
      const baseClose = i < 99 ? 5.0 + i * 0.05 : 10.4;
      // Inject an isolated high=15.0 at completed bar index 81 (18 days prior to bar 99, outside Donchian15 [84..98])
      // Also inject elevated quote volume at bars 79..83 (16..20 days prior) so AvgVol20 differs from AvgVol15!
      const h = i === 81 ? 15.0 : baseClose * 1.01;
      const l = baseClose * 0.99;
      const qv = i >= 79 && i <= 83 ? 30_000_000 : 10_000_000;
      return [t, String(baseClose), String(h), String(l), String(baseClose), '1000', t + DAY - 1, String(qv)];
    });

    // Prior 20 completed bars [79..98]: 5 bars * 30M + 15 bars * 10M = 300M -> avg20 = 15M!
    // Prior 15 completed bars [84..98]: all 10M -> avg15 would have been 10M!
    // Passing rolling24hQuoteVol = 18M => volRatio vs Avg20 = 18/15 = 1.20 (< 1.25x, must FAIL O2 even though 18/10=1.80!)
    const indStrictVol20 = computeTurtleIndicators(bars, { rolling24hQuoteVol: 18_000_000, rolling24hRet: 0.06 });
    expect(indStrictVol20).not.toBeNull();
    expect(indStrictVol20!.hi15).toBeLessThan(10.4); // Ignored index 81's 15.0 high!
    expect(indStrictVol20!.avg20QuoteVol).toBeCloseTo(15_000_000, 0);
    expect(indStrictVol20!.volRatio).toBeCloseTo(1.2, 2);
    expect(evaluateTurtleBreakoutCandidate('SOLUSDT', indStrictVol20!, 'LONG')).toBeNull();

    // Passing rolling24hQuoteVol = 19.5M => volRatio = 19.5/15 = 1.30 >= 1.25 -> triggers D15 breakout!
    const indPass = computeTurtleIndicators(bars, { rolling24hQuoteVol: 19_500_000, rolling24hRet: 0.06 });
    expect(indPass).not.toBeNull();
    expect(evaluateTurtleBreakoutCandidate('SOLUSDT', indPass!, 'LONG')).not.toBeNull();
  });

  it('tracks symmetric Chandelier 2.5x ATR trailing stops for LONG and SHORT and identifies >= +1% locked winners', () => {
    expect(floorPriceToTickSize(1.2349, 0.001)).toBe(1.234);
    expect(ceilPriceToTickSize(1.2341, 0.001)).toBe(1.235);

    // LONG: entry 10.0, initial SL 9.0, peak hits 11.2 (+12% >= +5%), atr 4% -> trail = 11.2 * (1 - 2.5*0.04) = 10.08 (< +1% = breakeven)
    const chLongBe = computeChandelierStop({
      side: 'LONG',
      entryPrice: 10.0,
      extremePrice: 11.2,
      currentSl: 9.0,
      maxRet: 0.12,
      atr14Pct: 0.04,
      tickSize: 0.01,
    });
    expect(chLongBe.shouldUpdate).toBe(true);
    expect(chLongBe.targetSl).toBe(10.08);
    expect(chLongBe.tier).toBe('breakeven');
    expect(isPositionLockedWinner('LONG', 10.0, 10.08)).toBe(false);

    // LONG peak hits 12.0 (+20%), atr 4% -> trail = 10.80 (>= +1% lock!)
    const chLongLock = computeChandelierStop({
      side: 'LONG',
      entryPrice: 10.0,
      extremePrice: 12.0,
      currentSl: 10.08,
      maxRet: 0.20,
      atr14Pct: 0.04,
      tickSize: 0.01,
    });
    expect(chLongLock.targetSl).toBe(10.8);
    expect(chLongLock.tier).toBe('lock');
    expect(isPositionLockedWinner('LONG', 10.0, 10.8)).toBe(true);

    // SHORT: entry 10.0, initial SL 11.0, trough hits 8.0 (+20% gain), atr 4% -> trail = 8.0 * (1 + 2.5*0.04) = 8.80 (locked winner!)
    const chShort = computeChandelierStop({
      side: 'SHORT',
      entryPrice: 10.0,
      extremePrice: 8.0,
      currentSl: 11.0,
      maxRet: 0.20,
      atr14Pct: 0.04,
      tickSize: 0.01,
    });
    expect(chShort.shouldUpdate).toBe(true);
    expect(chShort.targetSl).toBe(8.8);
    expect(chShort.tier).toBe('lock');
    expect(isPositionLockedWinner('SHORT', 10.0, 8.8)).toBe(true);
    expect(isPositionLockedWinner('SHORT', 10.0, 10.5)).toBe(false);
  });

  it('rejects heavily negative funding for SHORT candidates while allowing positive funding', async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([
        { symbol: 'CROWDSHORT', lastFundingRate: '-0.0012' }, // Shorts pay -0.12%/8h -> skip
        { symbol: 'GOODSHORT', lastFundingRate: '0.0002' },
      ]),
    } as Response);

    try {
      const picked = await selectTopMomentumSymbols(
        [{ symbol: 'CROWDSHORT', score: 5.0 }, { symbol: 'GOODSHORT', score: 3.0 }],
        2,
        'TestShortFunding',
        undefined,
        undefined,
        'SHORT'
      );
      expect(picked).toEqual(['GOODSHORT']);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('opens SHORT positions under Bear regime, sets BUY STOP_MARKET, and exempts locked winners from -12% Circuit Breaker', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtle-bear-test-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });
    const today = new Date().toISOString().slice(0, 10);
    (worker as unknown as { currentDay: string }).currentDay = today;
    (worker as unknown as { dayStartEquity: number }).dayStartEquity = 100.0;
    (worker as unknown as { exchangeFilters: Record<string, unknown> }).exchangeFilters = {
      BTCUSDT: { stepSize: 0.001, tickSize: 0.1, minQty: 0.001, minNotional: 50 },
      BEARCOINUSDT: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 },
      WINLOCKUSDT: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 },
    };

    const downCloses = Array.from({ length: 100 }, (_, i) => (i < 99 ? 20.0 - i * 0.10 : 9.2));
    worker.candleCache.setCandles('BEARCOINUSDT', makeSeriesBars(downCloses));
    (worker as unknown as { dynamicUniverseScanner: { getUniverse: () => string[]; getState: () => { lastUpdatedAt: string } } }).dynamicUniverseScanner = {
      getUniverse: () => ['BEARCOINUSDT'],
      getState: () => ({ lastUpdatedAt: new Date().toISOString() }),
    };

    // Seed an existing SHORT locked winner (entry 10.0, SL 8.50 -> +15% locked)
    worker.ratchetState.set('WINLOCKUSDT', {
      side: 'SHORT',
      entryPrice: 10.0,
      currentSl: 8.5,
      initialSlPct: 0.10,
      extremePrice: 7.7,
      maxRet: 0.23,
      atr14Pct: 0.04,
      tier: 'lock',
      entryTime: Date.now() - 86_400_000,
    });

    let shortOpened = false;
    const marketOrders: Array<{ symbol: string; side: string }> = [];
    const stopOrders: Array<{ symbol: string; side: string; stopPrice: string }> = [];

    const mockBroker: Partial<LiveBroker> = {
      getAccount: vi.fn().mockResolvedValue({
        totalMarginBalance: '95',
        totalWalletBalance: '95',
        availableBalance: '80',
        totalUnrealizedProfit: '0',
        assets: [],
      }),
      getPositions: vi.fn().mockImplementation(async () => {
        const list = [{ symbol: 'WINLOCKUSDT', positionAmt: '-2', entryPrice: '10.0', markPrice: '7.8', positionSide: 'BOTH' }];
        if (shortOpened) {
          list.push({ symbol: 'BEARCOINUSDT', positionAmt: '-3', entryPrice: '9.2', markPrice: '9.2', positionSide: 'BOTH' });
        }
        return list as ReturnType<LiveBroker['getPositions']> extends Promise<infer T> ? T : never;
      }),
      getMarkPrices: vi.fn().mockResolvedValue([{ symbol: 'BEARCOINUSDT', markPrice: '9.2', time: Date.now() }]),
      setLeverage: vi.fn().mockResolvedValue({ leverage: 5 }),
      submitMarketOrder: vi.fn().mockImplementation(async (order) => {
        marketOrders.push({ symbol: order.symbol, side: order.side });
        if (order.symbol === 'BEARCOINUSDT' && order.side === 'SELL' && !order.reduceOnly) shortOpened = true;
        if (order.symbol === 'BEARCOINUSDT' && order.side === 'BUY' && order.reduceOnly) shortOpened = false;
        return { orderId: 1, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: '9.2' };
      }),
      getOpenAlgoOrders: vi.fn().mockResolvedValue([]),
      submitStopMarketOrder: vi.fn().mockImplementation(async (order) => {
        stopOrders.push({ symbol: order.symbol, side: order.side, stopPrice: order.stopPrice });
        return { orderId: 2, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'NEW', executedQty: '0' };
      }),
      cancelAlgoOrder: vi.fn().mockResolvedValue({ code: 200 }),
    };
    (worker as unknown as { broker: LiveBroker }).broker = mockBroker as LiveBroker;
    // Trip on the first breaching tick (the 10s cash-flow confirmation window is covered in breaker-cashflow-guard.test.ts)
    (worker as unknown as { breakerConfirmMs: number }).breakerConfirmMs = 0;

    const btcDownCloses = Array.from({ length: 100 }, (_, i) => (i < 60 ? 72000 : 72000 - (i - 59) * 260));
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('klines') && url.includes('BTCUSDT')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(makeSeriesBars(btcDownCloses)) } as Response);
      }
      if (url.includes('ticker/24hr') && url.includes('BTCUSDT')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ priceChangePercent: '-1.5' }) } as Response);
      }
      if (url.includes('ticker/24hr')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([{ symbol: 'BEARCOINUSDT', priceChangePercent: '-6.0', quoteVolume: '15000000' }]),
        } as Response);
      }
      if (url.includes('premiumIndex')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([{ symbol: 'BEARCOINUSDT', lastFundingRate: '0.0001' }]),
        } as Response);
      }
      return originalFetch(url);
    });

    try {
      // Tick 1: opens SHORT BEARCOINUSDT and places BUY STOP_MARKET
      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(marketOrders).toContainEqual({ symbol: 'BEARCOINUSDT', side: 'SELL' });
      expect(stopOrders.some((s) => s.symbol === 'BEARCOINUSDT' && s.side === 'BUY')).toBe(true);
      const st1 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'worker-status.json'), 'utf8'));
      expect(st1.lastScanBucket4h).toBe(getCurrent4hBucketUtc());
      expect(st1.positions.BEARCOINUSDT.side).toBe('SHORT');
      expect(st1.positions.BEARCOINUSDT.qty).toBeLessThan(0);

      // Tick 2: trigger -13u Circuit Breaker -> closes UNLOCKED BEARCOINUSDT, PRESERVES LOCKED WINLOCKUSDT!
      marketOrders.length = 0;
      (mockBroker.getAccount as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        totalMarginBalance: '86',
        totalWalletBalance: '86',
        availableBalance: '70',
        totalUnrealizedProfit: '-14',
        assets: [],
      });
      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(marketOrders).toContainEqual({ symbol: 'BEARCOINUSDT', side: 'BUY' });
      expect(marketOrders.some((m) => m.symbol === 'WINLOCKUSDT')).toBe(false);
      const st2 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'worker-status.json'), 'utf8'));
      expect(st2.breakerLatched).toBe(true);
      expect(Object.keys(st2.positions)).toEqual(['WINLOCKUSDT']);
    } finally {
      global.fetch = originalFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not mark 4h bucket scanned if broker read fails and uses livePrice from 24hr stats at breakout scan', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtle-retry-test-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });
    (worker as unknown as { exchangeFilters: Record<string, unknown> }).exchangeFilters = {
      LIVESHORTUSDT: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 },
    };
    // Cached 1d bar still shows 10.2 (above lo20=9.9), while live ticker/24hr has already broken down to 9.1!
    const downCloses = Array.from({ length: 100 }, (_, i) => (i < 99 ? 20.0 - i * 0.10 : 10.2));
    worker.candleCache.setCandles('LIVESHORTUSDT', makeSeriesBars(downCloses));
    (worker as unknown as { dynamicUniverseScanner: { getUniverse: () => string[]; getState: () => { lastUpdatedAt: string } } }).dynamicUniverseScanner = {
      getUniverse: () => ['LIVESHORTUSDT'],
      getState: () => ({ lastUpdatedAt: new Date().toISOString() }),
    };

    const marketOrders: Array<{ symbol: string; side: string }> = [];
    const getPositionsMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Binance -1003 temporary throttle'))
      .mockResolvedValue([]);
    (worker as unknown as { broker: LiveBroker }).broker = {
      getAccount: vi.fn().mockResolvedValue({
        totalMarginBalance: '95',
        totalWalletBalance: '95',
        availableBalance: '95',
        totalUnrealizedProfit: '0',
        assets: [],
      }),
      getPositions: getPositionsMock,
      getMarkPrices: vi.fn().mockResolvedValue([{ symbol: 'LIVESHORTUSDT', markPrice: '9.1', time: Date.now() }]),
      setLeverage: vi.fn().mockResolvedValue({ leverage: 5 }),
      submitMarketOrder: vi.fn().mockImplementation(async (order) => {
        marketOrders.push({ symbol: order.symbol, side: order.side });
        return { orderId: 11, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: '9.1' };
      }),
      getOpenAlgoOrders: vi.fn().mockResolvedValue([]),
      submitStopMarketOrder: vi.fn().mockResolvedValue({ orderId: 12, clientOrderId: 'sl', symbol: 'LIVESHORTUSDT', status: 'NEW', executedQty: '0' }),
    } as unknown as LiveBroker;

    const btcDownCloses = Array.from({ length: 100 }, (_, i) => (i < 60 ? 72000 : 72000 - (i - 59) * 260));
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('klines') && url.includes('BTCUSDT')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(makeSeriesBars(btcDownCloses)) } as Response);
      }
      if (url.includes('ticker/24hr') && url.includes('BTCUSDT')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ priceChangePercent: '-1.5' }) } as Response);
      }
      if (url.includes('ticker/24hr')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([{ symbol: 'LIVESHORTUSDT', lastPrice: '9.1', priceChangePercent: '-8.0', quoteVolume: '15000000' }]),
        } as Response);
      }
      if (url.includes('premiumIndex')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([{ symbol: 'LIVESHORTUSDT', lastFundingRate: '0.0001' }]),
        } as Response);
      }
      return originalFetch(url);
    });

    try {
      // 1st attempt throws -> must NOT mark bucket scanned!
      await worker.runTurtleCycle(true);
      expect((worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h).toBe('');
      expect(marketOrders).toHaveLength(0);

      // 2nd attempt succeeds -> enters using livePrice=9.1 even though cached bar close was 10.2, and marks bucket!
      await worker.runTurtleCycle(true);
      expect((worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h).toBe(getCurrent4hBucketUtc());
      expect(marketOrders).toContainEqual({ symbol: 'LIVESHORTUSDT', side: 'SELL' });
    } finally {
      global.fetch = originalFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('openTurtlePosition uses 1.20x TURTLE_MAX_TOTAL_EXPOSURE_PCT ceiling (allows opening between 1.05x and 1.20x headroom)', async () => {
    const prevMaxExp = process.env.MAINNET_MAX_TOTAL_EXPOSURE_USD;
    process.env.MAINNET_MAX_TOTAL_EXPOSURE_USD = '2000';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtle-lev120-test-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });
    (worker as unknown as { exchangeFilters: Record<string, unknown> }).exchangeFilters = {
      SOLUSDT: { stepSize: 0.1, tickSize: 0.01, minQty: 0.1, minNotional: 5 },
    };
    const submitted: Array<{ symbol: string; quantity: string }> = [];
    (worker as unknown as { broker: LiveBroker }).broker = {
      getMarkPrices: vi.fn().mockResolvedValue([{ symbol: 'SOLUSDT', markPrice: '10', time: Date.now() }]),
      setLeverage: vi.fn().mockResolvedValue({ leverage: 5 }),
      submitMarketOrder: vi.fn().mockImplementation(async (order) => {
        submitted.push({ symbol: order.symbol, quantity: order.quantity });
        return { orderId: 21, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: '10' };
      }),
      getOpenAlgoOrders: vi.fn().mockResolvedValue([]),
      submitStopMarketOrder: vi.fn().mockResolvedValue({ orderId: 22, clientOrderId: 'sl', symbol: 'SOLUSDT', status: 'NEW', executedQty: '0' }),
    } as unknown as LiveBroker;

    try {
      // Equity $100, activeNotional $104 (headroom under old 1.05x would be $1 < $5 minNotional, under 1.20x is $16 -> opens 1.6 SOL = $16!)
      const res = await (
        worker as unknown as {
          openTurtlePosition: (
            c: { symbol: string; side: 'LONG'; score: number; atr14Pct: number; slPct: number; mom15Return: number; volRatio: number; price: number },
            equity: number,
            ctx: { availableBalance: number; activeNotionalUsd: number }
          ) => Promise<{ symbol: string; qty: number } | null>;
        }
      ).openTurtlePosition(
        { symbol: 'SOLUSDT', side: 'LONG', score: 2.0, atr14Pct: 0.05, slPct: 0.10, mom15Return: 0.15, volRatio: 1.5, price: 10 },
        100,
        { availableBalance: 75, activeNotionalUsd: 104 }
      );
      expect(res).not.toBeNull();
      expect(submitted[0]).toEqual({ symbol: 'SOLUSDT', quantity: '1.6' });
    } finally {
      if (prevMaxExp === undefined) delete process.env.MAINNET_MAX_TOTAL_EXPOSURE_USD;
      else process.env.MAINNET_MAX_TOTAL_EXPOSURE_USD = prevMaxExp;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fetchBtcDualSignal preserves BTC klines signal when ticker/24hr times out (Promise.allSettled fallback)', async () => {
    const btcCloses = Array.from({ length: 65 }, (_, i) => 70000 - i * 150);
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('klines') && url.includes('BTCUSDT')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(makeSeriesBars(btcCloses)) } as Response);
      }
      if (url.includes('ticker/24hr') && url.includes('BTCUSDT')) {
        return Promise.reject(new Error('timeout'));
      }
      return originalFetch(url);
    });

    try {
      const sig = await fetchBtcDualSignal(new VolatilityGridController());
      expect(sig.signalAvailable).toBe(true);
      expect(sig.btcPrice).toBeCloseTo(btcCloses[btcCloses.length - 1], 1);
      expect(sig.btcEma50).toBeGreaterThan(0);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('openTurtlePosition falls back to mark when order.avgPrice is "0" and tick keeps non-Top30 held symbols in candle refresh', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtle-hardening-test-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });
    (worker as unknown as { exchangeFilters: Record<string, unknown> }).exchangeFilters = {
      SOLUSDT: { stepSize: 0.1, tickSize: 0.01, minQty: 0.1, minNotional: 5 },
      OUTSIDE30USDT: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 },
    };
    const submittedStops: Array<{ symbol: string; stopPrice: string }> = [];
    (worker as unknown as { broker: LiveBroker }).broker = {
      getAccount: vi.fn().mockResolvedValue({
        totalMarginBalance: '100',
        totalWalletBalance: '100',
        availableBalance: '90',
        totalUnrealizedProfit: '0',
        assets: [],
      }),
      getPositions: vi.fn().mockResolvedValue([
        { symbol: 'OUTSIDE30USDT', positionAmt: '-5', entryPrice: '10', markPrice: '9.9', positionSide: 'BOTH' },
      ]),
      getMarkPrices: vi.fn().mockResolvedValue([{ symbol: 'SOLUSDT', markPrice: '20', time: Date.now() }]),
      setLeverage: vi.fn().mockResolvedValue({ leverage: 5 }),
      submitMarketOrder: vi.fn().mockResolvedValue({
        orderId: 31,
        clientOrderId: 'cid',
        symbol: 'SOLUSDT',
        status: 'NEW',
        executedQty: '0',
        avgPrice: '0',
      }),
      getOpenAlgoOrders: vi.fn().mockImplementation(async (symbol?: string) =>
        symbol === 'OUTSIDE30USDT'
          ? [{ symbol: 'OUTSIDE30USDT', orderType: 'STOP_MARKET', algoStatus: 'NEW' }]
          : []
      ),
      submitStopMarketOrder: vi.fn().mockImplementation(async (order) => {
        submittedStops.push({ symbol: order.symbol, stopPrice: order.stopPrice });
        return { orderId: 32, clientOrderId: 'sl', symbol: order.symbol, status: 'NEW', executedQty: '0' };
      }),
    } as unknown as LiveBroker;

    try {
      const opened = await (
        worker as unknown as {
          openTurtlePosition: (
            c: { symbol: string; side: 'LONG'; score: number; atr14Pct: number; slPct: number; mom15Return: number; volRatio: number; price: number },
            equity: number,
            ctx: { availableBalance: number; activeNotionalUsd: number }
          ) => Promise<{ entryPrice: number; slPrice: number } | null>;
        }
      ).openTurtlePosition(
        { symbol: 'SOLUSDT', side: 'LONG', score: 2.0, atr14Pct: 0.05, slPct: 0.10, mom15Return: 0.15, volRatio: 1.5, price: 20 },
        100,
        { availableBalance: 90, activeNotionalUsd: 0 }
      );
      expect(opened).not.toBeNull();
      expect(opened!.entryPrice).toBe(20);
      expect(opened!.slPrice).toBe(18);
      expect(submittedStops[0].stopPrice).toBe('18.00');

      // Seed activeTrackedPositions & verify tick%20 includes OUTSIDE30USDT in watched symbols
      (worker as unknown as { dynamicUniverseScanner: { getUniverse: () => string[]; getState: () => { lastUpdatedAt: string } } }).dynamicUniverseScanner = {
        getUniverse: () => ['BTCUSDT', 'ETHUSDT'],
        getState: () => ({ lastUpdatedAt: new Date().toISOString() }),
      };
      (worker as unknown as { currentDay: string }).currentDay = new Date().toISOString().slice(0, 10);
      (worker as unknown as { dayStartEquity: number }).dayStartEquity = 100;
      (worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h = getCurrent4hBucketUtc();
      (worker as unknown as { tickCounter: number }).tickCounter = 19;
      const prefetchSpy = vi.spyOn(worker.candleCache, 'checkBackgroundPrefetch').mockResolvedValue();

      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(prefetchSpy).toHaveBeenCalledTimes(1);
      expect(prefetchSpy.mock.calls[0][0]).toContain('OUTSIDE30USDT');
      prefetchSpy.mockRestore();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('computes 50% Partial TP @ +18% safely across LONG/SHORT, stepSize, and minNotional dust guards', () => {
    expect(PARTIAL_TP_TRIGGER_PCT).toBe(0.18);

    // Exact live XMRUSDT SHORT scenario: -0.04 @ 411.46 -> mark 295.5 (+28.18%) -> close 0.02 BUY, leave -0.02
    const xmrPlan = computePartialTakeProfitPlan({
      side: 'SHORT',
      signedQty: -0.04,
      entryPrice: 411.46,
      markPrice: 295.5,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 5,
    });
    expect(xmrPlan.shouldExecute).toBe(true);
    expect(xmrPlan.closeAbsQty).toBe(0.02);
    expect(xmrPlan.residualSignedQty).toBe(-0.02);
    expect(xmrPlan.closeSide).toBe('BUY');
    expect(xmrPlan.estimatedRealizedPnlUsd).toBeCloseTo(2.3192, 3);

    // LONG position at +17.9% does NOT trigger
    const belowPlan = computePartialTakeProfitPlan({
      side: 'LONG',
      signedQty: 10,
      entryPrice: 10,
      markPrice: 11.79,
      stepSize: 0.1,
      minNotional: 5,
    });
    expect(belowPlan.shouldExecute).toBe(false);
    expect(belowPlan.reason).toBe('below_trigger');

    // Already done does NOT re-trigger
    const donePlan = computePartialTakeProfitPlan({
      side: 'LONG',
      signedQty: 10,
      entryPrice: 10,
      markPrice: 13.0,
      partialTpDone: true,
      stepSize: 0.1,
      minNotional: 5,
    });
    expect(donePlan.shouldExecute).toBe(false);

    // Guards against sub-minNotional dust (< $5 * 1.02)
    const dustPlan = computePartialTakeProfitPlan({
      side: 'SHORT',
      signedQty: -0.02,
      entryPrice: 411.46,
      markPrice: 295.5,
      stepSize: 0.001,
      minNotional: 5,
    });
    expect(dustPlan.shouldExecute).toBe(false);
    expect(dustPlan.reason).toBe('below_min_notional');

    // Enforces >= +1% residual SL lock once partialTpDone is true
    const lockShort = computeChandelierStop({
      side: 'SHORT',
      entryPrice: 411.46,
      extremePrice: 400,
      currentSl: 450,
      maxRet: 0.18,
      atr14Pct: 0.15, // Wide 2.5*15% = +37.5% above extreme would exceed entry!
      tickSize: 0.01,
      partialTpDone: true,
    });
    expect(lockShort.targetSl).toBeLessThanOrEqual(411.46 * 0.99);
    expect(lockShort.tier).toBe('lock');
  });

  it('executes 50% Partial TP once on tick(), shrinks Binance STOP_MARKET qty cleanly, and reconciles stop qty drift', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-partial-tp-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });

    (worker as unknown as { exchangeFilters: Record<string, { stepSize: number; tickSize: number; minQty: number; minNotional: number }> }).exchangeFilters = {
      XMRUSDT: { stepSize: 0.001, tickSize: 0.01, minQty: 0.001, minNotional: 5 },
      BTCUSDT: { stepSize: 0.001, tickSize: 0.1, minQty: 0.001, minNotional: 100 },
    };
    (worker as unknown as { dynamicUniverseScanner: { getUniverse: () => string[]; getState: () => { lastUpdatedAt: string } } }).dynamicUniverseScanner = {
      getUniverse: () => ['XMRUSDT', 'BTCUSDT'],
      getState: () => ({ lastUpdatedAt: new Date().toISOString() }),
    };
    (worker as unknown as { currentDay: string }).currentDay = new Date().toISOString().slice(0, 10);
    (worker as unknown as { dayStartEquity: number }).dayStartEquity = 100;
    (worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h = getCurrent4hBucketUtc();
    (worker as unknown as { nativeStops: Set<string> }).nativeStops.add('XMRUSDT');
    worker.ratchetState.set('XMRUSDT', {
      side: 'SHORT',
      entryPrice: 411.46,
      currentSl: 304.26,
      initialSlPct: 0.14,
      extremePrice: 238.16,
      maxRet: 0.42,
      atr14Pct: 0.11,
      tier: 'lock',
      entryTime: 1000,
      partialTpDone: false,
    });

    const marketCalls: Array<{ side: string; quantity: string; reduceOnly?: boolean }> = [];
    const stopCalls: Array<{ side: string; quantity: string; stopPrice: string; clientOrderId: string }> = [];
    const cancelCalls: string[] = [];
    let currentQty = '-0.04';

    (worker as unknown as { broker: LiveBroker }).broker = {
      getAccount: vi.fn().mockResolvedValue({
        totalMarginBalance: '106',
        totalWalletBalance: '101',
        availableBalance: '102',
        totalUnrealizedProfit: '4.6',
        assets: [],
      }),
      getPositions: vi.fn().mockImplementation(async () => [
        { symbol: 'XMRUSDT', positionAmt: currentQty, entryPrice: '411.46', markPrice: '295.50', positionSide: 'BOTH' },
      ]),
      submitMarketOrder: vi.fn().mockImplementation(async (order) => {
        marketCalls.push({ side: order.side, quantity: order.quantity, reduceOnly: order.reduceOnly });
        currentQty = '-0.020';
        return { orderId: 101, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: '295.50' };
      }),
      getOpenAlgoOrders: vi.fn().mockResolvedValue([
        { symbol: 'XMRUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW', clientAlgoId: 'old_xmr_sl', origQty: '0.040' },
      ]),
      submitStopMarketOrder: vi.fn().mockImplementation(async (order) => {
        stopCalls.push({ side: order.side, quantity: order.quantity, stopPrice: order.stopPrice, clientOrderId: order.clientOrderId });
        return { orderId: 102, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'NEW', executedQty: '0' };
      }),
      cancelAlgoOrder: vi.fn().mockImplementation(async (_sym, clientAlgoId) => {
        cancelCalls.push(clientAlgoId);
        return { success: true };
      }),
    } as unknown as LiveBroker;

    try {
      // Tick 1: triggers Partial TP 50% (0.02 BUY reduceOnly) and immediately shrinks STOP_MARKET qty to 0.020
      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(marketCalls).toHaveLength(1);
      expect(marketCalls[0]).toEqual({ side: 'BUY', quantity: '0.020', reduceOnly: true });
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0].quantity).toBe('0.020');
      expect(stopCalls[0].side).toBe('BUY');
      expect(cancelCalls).toContain('old_xmr_sl');
      expect(worker.ratchetState.get('XMRUSDT')?.partialTpDone).toBe(true);
      expect(worker.activeTrackedPositions.get('XMRUSDT')?.qty).toBe(-0.02);

      // Tick 2: already partialTpDone -> MUST NOT fire second partial market order
      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(marketCalls).toHaveLength(1);

      // Simulate stale Binance STOP_MARKET qty during reconciliation -> auto-replaces to 0.020
      await worker.reconcileState();
      expect(stopCalls).toHaveLength(2);
      expect(stopCalls[1].quantity).toBe('0.020');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
