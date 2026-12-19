// Daily circuit breaker hardening (2026-12-19):
// 1) same-day transfers out of the futures wallet must not trip the breaker (on-demand TRANSFER sync + confirm window)
// 2) while latched, venue stops / fallback SL stay armed and failed flattens are retried
process.env.TURTLE_EXECUTION_MODE = 'daily_close';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/portfolio/hybrid-live-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/portfolio/hybrid-live-notice')>();
  return { ...actual, sendHybridTelegram: vi.fn().mockResolvedValue(['999']) };
});

import { HybridLiveWorker } from '../../src/portfolio/hybrid-worker';
import { CashFlowManager } from '../../src/portfolio/cashflow-manager';
import { getLastClosedDayKeyUtc } from '../../src/portfolio/turtle-dual-strategy';
import type { LiveBroker } from '../../src/portfolio/live-broker';

type W = {
  tick: () => Promise<void>;
  currentDay: string;
  dayStartEquity: number;
  breakerLatched: boolean;
  breakerPendingSince: number;
  breakerConfirmMs: number;
  breakerFlattenRetryAt: number;
  lastScanBucket4h: string;
  exchangeFilters: Record<string, unknown>;
  broker: LiveBroker;
  cashFlowManager: CashFlowManager;
  nativeStops: Set<string>;
};

interface Setup {
  worker: HybridLiveWorker;
  w: W;
  orders: Array<{ symbol: string; side: string; reduceOnly?: boolean }>;
  stops: Array<{ symbol: string; side: string; stopPrice: string }>;
  broker: Record<string, ReturnType<typeof vi.fn>>;
  tmpDir: string;
}

function setup(opts: {
  equity: string;
  incomes?: unknown[];
  position: { symbol: string; positionAmt: string; entryPrice: string; markPrice: string };
  ratchet: { side: 'LONG' | 'SHORT'; entryPrice: number; currentSl: number; tier?: string };
  failFirstOrder?: boolean;
}): Setup {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'breaker-guard-'));
  const worker = new HybridLiveWorker({ stateDir: tmpDir });
  const w = worker as unknown as W;
  w.currentDay = new Date().toISOString().slice(0, 10);
  w.dayStartEquity = 100;
  const closedKey = getLastClosedDayKeyUtc() ?? '';
  w.lastScanBucket4h = closedKey; // daily scan already done today -> tick never fetches BTC
  w.exchangeFilters = { [opts.position.symbol]: { stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 } };
  w.cashFlowManager = new CashFlowManager(path.join(tmpDir, 'cashflows.json'));
  worker.ratchetState.set(opts.position.symbol, {
    side: opts.ratchet.side,
    entryPrice: opts.ratchet.entryPrice,
    currentSl: opts.ratchet.currentSl,
    initialSlPct: 0.12,
    extremePrice: opts.ratchet.entryPrice,
    maxRet: 0,
    atr14Pct: 0.04,
    tier: (opts.ratchet.tier ?? 'initial') as 'initial',
    entryTime: Date.now() - 86_400_000,
    partialTpDone: false,
    lastTrailDay: closedKey, // trail already applied for the last closed day -> no candle fetch
  });

  const orders: Setup['orders'] = [];
  const stops: Setup['stops'] = [];
  let open = true;
  let failNext = opts.failFirstOrder === true;
  const broker = {
    getAccount: vi.fn().mockImplementation(async () => ({
      totalMarginBalance: opts.equity,
      totalWalletBalance: opts.equity,
      availableBalance: opts.equity,
      totalUnrealizedProfit: '0',
      assets: [],
    })),
    getPositions: vi.fn().mockImplementation(async () => (open ? [{ ...opts.position, positionSide: 'BOTH' }] : [])),
    getIncome: vi.fn().mockResolvedValue(opts.incomes ?? []),
    getMarkPrices: vi.fn().mockResolvedValue([{ symbol: opts.position.symbol, markPrice: opts.position.markPrice, time: Date.now() }]),
    submitMarketOrder: vi.fn().mockImplementation(async (order) => {
      if (failNext) {
        failNext = false;
        throw new Error('Binance -1001 internal error');
      }
      orders.push({ symbol: order.symbol, side: order.side, reduceOnly: order.reduceOnly });
      if (order.reduceOnly) open = false;
      return { orderId: 1, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'FILLED', executedQty: order.quantity, avgPrice: opts.position.markPrice };
    }),
    getOpenAlgoOrders: vi.fn().mockResolvedValue([]),
    submitStopMarketOrder: vi.fn().mockImplementation(async (order) => {
      stops.push({ symbol: order.symbol, side: order.side, stopPrice: order.stopPrice });
      return { orderId: 2, clientOrderId: order.clientOrderId, symbol: order.symbol, status: 'NEW', executedQty: '0' };
    }),
    cancelAlgoOrder: vi.fn().mockResolvedValue({ code: 200 }),
  };
  w.broker = broker as unknown as LiveBroker;
  return { worker, w, orders, stops, broker, tmpDir };
}

describe('Daily breaker: cash-flow guard and latched protection', () => {
  const originalFetch = global.fetch;
  let tmpDirs: string[] = [];
  beforeEach(() => {
    // No real network in these tests
    global.fetch = vi.fn().mockRejectedValue(new Error('network disabled in test'));
  });
  afterEach(() => {
    global.fetch = originalFetch;
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs = [];
  });

  it('does not trip on a same-day withdrawal: syncs TRANSFER income first and shifts the day anchor', async () => {
    const s = setup({
      equity: '85',
      incomes: [{ tranId: 'tx-1', incomeType: 'TRANSFER', income: '-15', asset: 'USDT', time: Date.now() - 5_000 }],
      position: { symbol: 'TESTUSDT', positionAmt: '1', entryPrice: '10', markPrice: '9.9' },
      ratchet: { side: 'LONG', entryPrice: 10, currentSl: 8.8 },
    });
    tmpDirs.push(s.tmpDir);

    await s.w.tick();

    expect(s.broker.getIncome).toHaveBeenCalled();
    expect(s.orders.filter((o) => o.reduceOnly)).toEqual([]);
    expect(s.w.breakerLatched).toBe(false);
    expect(s.w.breakerPendingSince).toBe(0);
    expect(s.w.dayStartEquity).toBeCloseTo(85, 6);
    const st = JSON.parse(fs.readFileSync(path.join(s.tmpDir, 'worker-status.json'), 'utf8'));
    expect(st.currentDayPnl).toBeCloseTo(0, 6);
    expect(Object.keys(st.positions)).toEqual(['TESTUSDT']);
  });

  it('a real loss trips only after the breach persists for the confirm window', async () => {
    const s = setup({
      equity: '85',
      incomes: [],
      position: { symbol: 'TESTUSDT', positionAmt: '1', entryPrice: '10', markPrice: '9.9' },
      ratchet: { side: 'LONG', entryPrice: 10, currentSl: 8.8 },
    });
    tmpDirs.push(s.tmpDir);

    await s.w.tick();
    expect(s.w.breakerLatched).toBe(false);
    expect(s.w.breakerPendingSince).toBeGreaterThan(0);
    expect(s.orders).toEqual([]);

    s.w.breakerPendingSince = Date.now() - s.w.breakerConfirmMs - 1;
    await s.w.tick();
    expect(s.w.breakerLatched).toBe(true);
    expect(s.orders).toContainEqual({ symbol: 'TESTUSDT', side: 'SELL', reduceOnly: true });
  });

  it('retries a failed breaker flatten while latched instead of leaving the position to the venue stop', async () => {
    const s = setup({
      equity: '85',
      incomes: [],
      position: { symbol: 'TESTUSDT', positionAmt: '1', entryPrice: '10', markPrice: '9.9' },
      ratchet: { side: 'LONG', entryPrice: 10, currentSl: 8.8 },
      failFirstOrder: true,
    });
    tmpDirs.push(s.tmpDir);
    s.w.breakerConfirmMs = 0;

    await s.w.tick();
    expect(s.w.breakerLatched).toBe(true);
    expect(s.orders).toEqual([]); // first flatten failed

    // Within the retry window: no new attempt
    await s.w.tick();
    expect(s.orders).toEqual([]);

    s.w.breakerFlattenRetryAt = 0;
    await s.w.tick();
    expect(s.orders).toContainEqual({ symbol: 'TESTUSDT', side: 'SELL', reduceOnly: true });
    const st = JSON.parse(fs.readFileSync(path.join(s.tmpDir, 'worker-status.json'), 'utf8'));
    expect(st.breakerLatched).toBe(true);
    expect(Object.keys(st.positions)).toEqual([]);
  });

  it('keeps venue stop sync and the software fallback SL active for a locked winner while latched', async () => {
    // SHORT entry 10, SL 9.8 (locked +2%) -> exempt from the flatten; mark 9.85 is through the SL
    const s = setup({
      equity: '100',
      incomes: [],
      position: { symbol: 'LOCKUSDT', positionAmt: '-2', entryPrice: '10', markPrice: '9.85' },
      ratchet: { side: 'SHORT', entryPrice: 10, currentSl: 9.8, tier: 'lock' },
    });
    tmpDirs.push(s.tmpDir);
    s.w.breakerLatched = true;
    s.w.breakerFlattenRetryAt = 0;

    await s.w.tick();
    await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget stop sync settle

    expect(s.stops).toContainEqual({ symbol: 'LOCKUSDT', side: 'BUY', stopPrice: '9.800' });
    expect(s.orders).toContainEqual({ symbol: 'LOCKUSDT', side: 'BUY', reduceOnly: true });
  });

  it('leaves a locked winner open on the breaker retry pass when its stop is not hit', async () => {
    const s = setup({
      equity: '100',
      incomes: [],
      position: { symbol: 'LOCKUSDT', positionAmt: '-2', entryPrice: '10', markPrice: '9.5' },
      ratchet: { side: 'SHORT', entryPrice: 10, currentSl: 9.8, tier: 'lock' },
    });
    tmpDirs.push(s.tmpDir);
    s.w.breakerLatched = true;
    s.w.breakerFlattenRetryAt = 0;

    await s.w.tick();
    expect(s.orders).toEqual([]);
    const st = JSON.parse(fs.readFileSync(path.join(s.tmpDir, 'worker-status.json'), 'utf8'));
    expect(Object.keys(st.positions)).toEqual(['LOCKUSDT']);
  });
});
