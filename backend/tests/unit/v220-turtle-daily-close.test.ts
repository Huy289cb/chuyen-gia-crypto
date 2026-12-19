// v2.2.0 daily-close execution: entries + regime exits + chandelier trail once per closed UTC day, partial TP disabled.
process.env.TURTLE_EXECUTION_MODE = 'daily_close';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/portfolio/hybrid-live-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/portfolio/hybrid-live-notice')>();
  return { ...actual, sendHybridTelegram: vi.fn().mockResolvedValue(['999']) };
});

import { HybridLiveWorker, type DailyKlineBar } from '../../src/portfolio/hybrid-worker';
import {
  computeTurtleDailyCloseIndicators,
  getClosedDailyCandles,
  getLastClosedDayKeyUtc,
  isDailyScanKey,
  isPartialTpEnabled,
  resolveTurtleExecutionMode,
  CHANDELIER_ATR_MULT,
} from '../../src/portfolio/turtle-dual-strategy';
import type { LiveBroker } from '../../src/portfolio/live-broker';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const TODAY = Math.floor(NOW / DAY) * DAY;
const YKEY = '2026-12-16';

/** n closed bars ending yesterday (+ optional forming bar today). Closes rise linearly; per-bar overrides allowed. */
function bars(
  n: number,
  opts: {
    base?: number;
    step?: number;
    qv?: number;
    yesterday?: { open: number; high: number; low: number; close: number; qv?: number };
    today?: { open: number; high: number; low: number; close: number; qv?: number } | null;
  } = {}
): DailyKlineBar[] {
  const base = opts.base ?? 4.0;
  const step = opts.step ?? 0.008;
  const out: DailyKlineBar[] = [];
  for (let i = 0; i < n; i++) {
    const t = TODAY - (n - i) * DAY;
    const px = base + i * step;
    let o = px, h = px * 1.01, l = px * 0.99, c = px, q = opts.qv ?? 10_000_000;
    if (i === n - 1 && opts.yesterday) {
      ({ open: o, high: h, low: l, close: c } = opts.yesterday);
      q = opts.yesterday.qv ?? q;
    }
    out.push([t, String(o), String(h), String(l), String(c), '1000', t + DAY - 1, String(q)]);
  }
  if (opts.today) {
    const td = opts.today;
    out.push([TODAY, String(td.open), String(td.high), String(td.low), String(td.close), '1000', TODAY + DAY - 1, String(td.qv ?? 1_000_000)]);
  }
  return out;
}

function okJson(body: unknown): Response {
  return { ok: true, json: () => Promise.resolve(body) } as Response;
}

describe('v2.2.0 daily-close helpers', () => {
  it('defaults to daily_close and only re-enables partial TP in legacy intraday4h mode', () => {
    expect(resolveTurtleExecutionMode(undefined)).toBe('daily_close');
    expect(resolveTurtleExecutionMode('daily_close')).toBe('daily_close');
    expect(resolveTurtleExecutionMode('intraday4h')).toBe('intraday4h');
    expect(isPartialTpEnabled('daily_close')).toBe(false);
    expect(isPartialTpEnabled('intraday4h')).toBe(true);
  });

  it('waits 60s after 00:00 UTC before exposing the closed-day key', () => {
    expect(getLastClosedDayKeyUtc(TODAY + 30_000)).toBeNull();
    expect(getLastClosedDayKeyUtc(TODAY + 61_000)).toBe(YKEY);
    expect(getLastClosedDayKeyUtc(NOW)).toBe(YKEY);
    expect(isDailyScanKey(YKEY)).toBe(true);
    expect(isDailyScanKey('2026-12-17T08')).toBe(false);
  });

  it('signals on yesterday close and ignores the forming bar', () => {
    const breakout = bars(99, { yesterday: { open: 4.9, high: 5.7, low: 4.9, close: 5.6, qv: 30_000_000 }, today: { open: 5.6, high: 5.6, low: 4.0, close: 4.1 } });
    const ind = computeTurtleDailyCloseIndicators(breakout, NOW)!;
    expect(ind).not.toBeNull();
    expect(ind.price).toBeCloseTo(5.6, 9);
    expect(ind.price).toBeGreaterThan(ind.hi15);
    expect(ind.volRatio).toBeCloseTo(3.0, 6);
    expect(ind.intradayRet).toBeCloseTo(5.6 / 4.9 - 1, 9);

    // A forming-bar spike alone must not create a daily-close signal
    const spikeToday = bars(99, { today: { open: 4.8, high: 6.5, low: 4.8, close: 6.4, qv: 90_000_000 } });
    const ind2 = computeTurtleDailyCloseIndicators(spikeToday, NOW)!;
    expect(ind2.price).toBeLessThan(ind2.hi15);

    // Stale data (no closed bar for yesterday) -> fail-safe null
    expect(getClosedDailyCandles(bars(99).slice(0, -1), NOW)).toBeNull();
    expect(computeTurtleDailyCloseIndicators(bars(99).slice(0, -1), NOW)).toBeNull();
  });
});

describe('v2.2.0 daily-close worker', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    originalFetch = global.fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    global.fetch = originalFetch;
  });

  function makeWorker(lastScan: string) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-v220-'));
    const worker = new HybridLiveWorker({ stateDir: tmpDir });
    const w = worker as unknown as Record<string, unknown>;
    w.currentDay = '2026-12-17';
    w.dayStartEquity = 100;
    w.lastScanBucket4h = lastScan;
    w.exchangeFilters = {
      BTCUSDT: { stepSize: 0.001, tickSize: 0.1, minQty: 0.001, minNotional: 50 },
      NEARUSDT: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 },
    };
    w.dynamicUniverseScanner = { getUniverse: () => ['NEARUSDT'], getState: () => ({ lastUpdatedAt: new Date(NOW).toISOString() }) };
    return { worker, tmpDir };
  }

  function mockFetch(nearBars: DailyKlineBar[], calls: string[]) {
    const btc = bars(99, { base: 60_000, step: 100, today: { open: 69_900, high: 70_500, low: 69_000, close: 70_000 } });
    global.fetch = vi.fn().mockImplementation((url: string) => {
      calls.push(url);
      if (url.includes('klines') && url.includes('BTCUSDT')) return Promise.resolve(okJson(btc));
      if (url.includes('klines') && url.includes('NEARUSDT')) return Promise.resolve(okJson(nearBars));
      if (url.includes('ticker/24hr') && url.includes('BTCUSDT')) return Promise.resolve(okJson({ priceChangePercent: '0.5' }));
      if (url.includes('ticker/24hr')) return Promise.resolve(okJson([{ symbol: 'NEARUSDT', lastPrice: '4.1', priceChangePercent: '-20', quoteVolume: '1000' }]));
      if (url.includes('premiumIndex')) return Promise.resolve(okJson([{ symbol: 'NEARUSDT', lastFundingRate: '0.0001' }]));
      return Promise.resolve(okJson([]));
    }) as unknown as typeof global.fetch;
  }

  function mockBroker(positions: () => unknown[], onMarket?: (o: { side: string }) => void) {
    return {
      getAccount: vi.fn().mockResolvedValue({ totalMarginBalance: '100', totalWalletBalance: '100', availableBalance: '90', totalUnrealizedProfit: '0', assets: [] }),
      getPositions: vi.fn().mockImplementation(async () => positions()),
      getMarkPrices: vi.fn().mockResolvedValue([{ symbol: 'NEARUSDT', markPrice: '5.6', time: NOW }]),
      setLeverage: vi.fn().mockResolvedValue({ leverage: 5 }),
      submitMarketOrder: vi.fn().mockImplementation(async (order) => {
        onMarket?.(order);
        return { orderId: 1, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: '5.6' };
      }),
      getOpenAlgoOrders: vi.fn().mockResolvedValue([]),
      submitStopMarketOrder: vi.fn().mockImplementation(async (order) => ({ orderId: 2, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'NEW', executedQty: '0', stopPrice: order.stopPrice })),
      cancelAlgoOrder: vi.fn().mockResolvedValue({ success: true }),
    };
  }

  it('does not scan mid-day right after switching from 4h buckets', async () => {
    const { worker } = makeWorker('2026-12-17T08');
    const calls: string[] = [];
    mockFetch(bars(99, { yesterday: { open: 4.9, high: 5.7, low: 4.9, close: 5.6, qv: 30_000_000 }, today: { open: 5.6, high: 5.7, low: 5.5, close: 5.6 } }), calls);
    const broker = mockBroker(() => []);
    (worker as unknown as { broker: LiveBroker }).broker = broker as unknown as LiveBroker;
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    expect((worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h).toBe(YKEY);
    expect(broker.submitMarketOrder).not.toHaveBeenCalled();
    expect(calls.some((u) => u.includes('klines') && u.includes('BTCUSDT'))).toBe(false);
  });

  it('enters on a yesterday-close breakout once per closed day', async () => {
    const { worker } = makeWorker('2026-12-15');
    const calls: string[] = [];
    let held = false;
    mockFetch(bars(99, { yesterday: { open: 4.9, high: 5.7, low: 4.9, close: 5.6, qv: 30_000_000 }, today: { open: 5.6, high: 5.7, low: 5.5, close: 5.6 } }), calls);
    const broker = mockBroker(
      () => (held ? [{ symbol: 'NEARUSDT', positionAmt: '3', entryPrice: '5.6', markPrice: '5.6', positionSide: 'BOTH' }] : []),
      (o) => { if (o.side === 'BUY') held = true; }
    );
    (worker as unknown as { broker: LiveBroker }).broker = broker as unknown as LiveBroker;
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    expect(broker.submitMarketOrder).toHaveBeenCalledTimes(1);
    expect((broker.submitMarketOrder.mock.calls[0][0] as { side: string }).side).toBe('BUY');
    expect((worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h).toBe(YKEY);
    // new position: trail starts from entry, first trail update waits for the NEXT closed candle
    expect(worker.ratchetState.get('NEARUSDT')?.lastTrailDay).toBe(YKEY);
    expect(worker.ratchetState.get('NEARUSDT')?.extremePrice).toBeCloseTo(5.6, 9);

    await (worker as unknown as { tick: () => Promise<void> }).tick();
    expect(broker.submitMarketOrder).toHaveBeenCalledTimes(1); // no second scan the same day
  });

  it('does not enter when only the forming bar breaks out', async () => {
    const { worker } = makeWorker('2026-12-15');
    const calls: string[] = [];
    mockFetch(bars(99, { today: { open: 4.8, high: 6.5, low: 4.8, close: 6.4 } }), calls);
    const broker = mockBroker(() => []);
    (worker as unknown as { broker: LiveBroker }).broker = broker as unknown as LiveBroker;
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    expect(broker.submitMarketOrder).not.toHaveBeenCalled();
    expect((worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h).toBe(YKEY);
  });

  it('never takes partial profit and trails only on the closed daily candle', async () => {
    const { worker } = makeWorker(YKEY);
    const calls: string[] = [];
    // yesterday closed at 120 (+20%); live mark spikes to 140 (+40%)
    const near = bars(99, { base: 90, step: 0.2, yesterday: { open: 110, high: 125, low: 109, close: 120 }, today: { open: 120, high: 141, low: 119, close: 140 } });
    mockFetch(near, calls);
    const broker = mockBroker(() => [{ symbol: 'NEARUSDT', positionAmt: '3', entryPrice: '100', markPrice: '140', positionSide: 'BOTH' }]);
    (worker as unknown as { broker: LiveBroker }).broker = broker as unknown as LiveBroker;
    worker.ratchetState.set('NEARUSDT', {
      side: 'LONG', entryPrice: 100, currentSl: 90, initialSlPct: 0.1, extremePrice: 100, maxRet: 0,
      atr14Pct: 0.03, tier: 'initial', entryTime: NOW - 5 * DAY, partialTpDone: false, lastTrailDay: YKEY,
    });

    // Already trailed for yesterday: a +40% intraday mark must not move the stop or trigger partial TP
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    let st = worker.ratchetState.get('NEARUSDT')!;
    expect(broker.submitMarketOrder).not.toHaveBeenCalled();
    expect(st.currentSl).toBe(90);
    expect(st.extremePrice).toBe(100);

    // Closed-day trail due: extreme/maxRet advance with the CLOSE (120), not the intraday high/mark
    st.lastTrailDay = '2026-12-15';
    await (worker as unknown as { tick: () => Promise<void> }).tick();
    st = worker.ratchetState.get('NEARUSDT')!;
    expect(broker.submitMarketOrder).not.toHaveBeenCalled();
    expect(st.lastTrailDay).toBe(YKEY);
    expect(st.extremePrice).toBe(120);
    expect(st.maxRet).toBeCloseTo(0.2, 9);
    const expected = Math.floor(120 * (1 - CHANDELIER_ATR_MULT * st.atr14Pct) / 0.001 + 1e-9) * 0.001;
    expect(st.currentSl).toBeCloseTo(expected, 2);
    expect(st.currentSl).toBeGreaterThan(90);
    expect(st.partialTpDone).toBe(false);
  });

  it('retries the day scan (60s apart, max 3) when a symbol\'s closed candle is unavailable, without re-entering', async () => {
    const { worker } = makeWorker('2026-12-15');
    const w = worker as unknown as Record<string, unknown>;
    w.dynamicUniverseScanner = { getUniverse: () => ['NEARUSDT', 'GONEUSDT', 'YOUNGUSDT'], getState: () => ({ lastUpdatedAt: new Date(NOW).toISOString() }) };
    const calls: string[] = [];
    let held = false;
    mockFetch(bars(99, { yesterday: { open: 4.9, high: 5.7, low: 4.9, close: 5.6, qv: 30_000_000 }, today: { open: 5.6, high: 5.7, low: 5.5, close: 5.6 } }), calls);
    const base = global.fetch as unknown as (url: string) => Promise<Response>;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('klines') && url.includes('GONEUSDT')) return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
      if (url.includes('klines') && url.includes('YOUNGUSDT')) return Promise.resolve(okJson(bars(5))); // young listing: no signal, not "missing"
      return base(url);
    }) as unknown as typeof global.fetch;
    const broker = mockBroker(
      () => (held ? [{ symbol: 'NEARUSDT', positionAmt: '3', entryPrice: '5.6', markPrice: '5.6', positionSide: 'BOTH' }] : []),
      (o) => { if (o.side === 'BUY') held = true; }
    );
    (worker as unknown as { broker: LiveBroker }).broker = broker as unknown as LiveBroker;
    const tick = () => (worker as unknown as { tick: () => Promise<void> }).tick();
    const scanKey = () => (worker as unknown as { lastScanBucket4h: string }).lastScanBucket4h;

    await tick();
    expect(broker.submitMarketOrder).toHaveBeenCalledTimes(1); // available symbols still trade on the first pass
    expect(scanKey()).toBe('2026-12-15'); // day left open for a retry

    await tick(); // inside the 60s retry gap: no rescan
    const gonePolls = () => calls.length;
    const before = gonePolls();
    expect(scanKey()).toBe('2026-12-15');

    for (let i = 1; i <= 3; i++) {
      vi.setSystemTime(NOW + i * 61_000);
      await tick();
    }
    expect(gonePolls()).toBeGreaterThan(before);
    expect(scanKey()).toBe(YKEY); // gives up after 3 retries instead of blocking the day
    expect(broker.submitMarketOrder).toHaveBeenCalledTimes(1); // retries never duplicate an entry
  });
});
