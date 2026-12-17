import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { formatRoseQualityLines } from '../../src/portfolio/hybrid-live-notice';

const require = createRequire(import.meta.url);
const {
  tradesModeA,
  independentOnly,
  summarize,
  simulatePortfolio,
  computeQualityStats,
  RULES_FROZEN_AT,
} = require('../../rose-agent/lib/quality');

const closed = (msgId: number, symbol: string, createdAt: string, closedAt: string, netPnlPct: number, extra = {}) => ({
  msgId,
  symbol,
  bias: 'BULLISH',
  createdAt,
  closedAt,
  status: 'CLOSED',
  netPnlPct,
  horizon: 'LONG_TERM',
  simSlPct: 20,
  ...extra,
});
const active = (msgId: number, symbol: string, createdAt: string, livePnlPct: number, extra = {}) => ({
  msgId,
  symbol,
  bias: 'BULLISH',
  createdAt,
  closedAt: null,
  status: 'ACTIVE',
  livePnlPct,
  horizon: 'LONG_TERM',
  simSlPct: 20,
  ...extra,
});

describe('rose shadow quality scorecard', () => {
  it('drops calls stacked on an still-open call of the same coin and direction', () => {
    const trades = tradesModeA([
      closed(1, 'FIGHTUSDT', '2026-12-06T00:00:00Z', '2026-12-10T00:00:00Z', 60),
      closed(2, 'FIGHTUSDT', '2026-12-09T00:00:00Z', '2026-12-11T00:00:00Z', 50), // opened while #1 open
      closed(3, 'FIGHTUSDT', '2026-12-12T00:00:00Z', '2026-12-13T00:00:00Z', 5), // #1 and #2 already closed
      active(4, 'FIGHTUSDT', '2026-12-09T00:00:00Z', 1, { bias: 'BEARISH' }), // other direction is independent
    ]);
    const kept = independentOnly(trades).map((t: { id: number }) => t.id).sort();
    expect(kept).toEqual([1, 3, 4]);
  });

  it('charges friction on open calls, counts break-even locks as scratches and reports ex-top2', () => {
    const s = summarize(
      tradesModeA([
        closed(1, 'AUSDT', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 60),
        closed(2, 'BUSDT', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 40),
        closed(3, 'CUSDT', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 1.84),
        closed(4, 'DUSDT', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', -30),
        active(5, 'EUSDT', '2026-12-01T00:00:00Z', -20),
      ])
    );
    expect(s.wins).toBe(2);
    expect(s.scratches).toBe(1);
    expect(s.losses).toBe(1);
    expect(s.realizedUsd).toBeCloseTo(71.84, 2);
    expect(s.floatingUsd).toBeCloseTo(-20.16, 2);
    expect(s.mtmUsd).toBeCloseTo(51.68, 2);
    expect(s.exTop2MtmUsd).toBeCloseTo(-48.32, 2);
    expect(s.topSymbol).toBe('AUSDT');
  });

  it('sizes the portfolio by risk over the paper stop and skips calls beyond the open-risk cap', () => {
    const trades = tradesModeA(
      Array.from({ length: 7 }, (_, i) =>
        closed(i + 1, `C${i}USDT`, `2026-12-01T0${i}:00:00Z`, '2026-12-05T00:00:00Z', -20)
      )
    );
    const p = simulatePortfolio(trades);
    // 1% risk with a 20% stop => 5u notional; only 5 calls fit under the 5% open-risk cap
    expect(p.taken).toBe(5);
    expect(p.skipped).toBe(2);
    expect(p.mtmEquity).toBeCloseTo(95, 6);
    expect(p.maxDdPct).toBeCloseTo(5, 6);
  });

  it('splits out-of-sample calls after the rules freeze and fails the gate on a thin sample', () => {
    const frozenMs = Date.parse(RULES_FROZEN_AT);
    const before = new Date(frozenMs - 86_400_000).toISOString();
    const after = new Date(frozenMs + 86_400_000).toISOString();
    const q = computeQualityStats([
      closed(1, 'AUSDT', before, after, 80),
      active(2, 'BUSDT', after, -10),
    ]);
    expect(q.modeA.oos.n).toBe(1);
    expect(q.modeA.independent.n).toBe(2);
    expect(q.gate.pass).toBe(false);
    expect(q.gate.reasons.join(' ')).toContain('closed 1/30');

    const lines = formatRoseQualityLines(q).join('\n');
    expect(lines).toContain('KIỂM ĐỊNH CHẤT LƯỢNG');
    expect(lines).toContain('Bỏ top2');
    expect(lines).toContain('Giả lập ví 100u');
    expect(lines).toContain('Chưa đạt chuẩn');
  });
});
