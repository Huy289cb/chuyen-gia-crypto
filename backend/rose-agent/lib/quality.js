'use strict';

/**
 * Honest scorecard for the Rose shadow ledger.
 *
 * The raw ledger stats (realized PnL at $100/signal) overstate the edge:
 *  - winners close fast (target / trailing) while 20-35% stop losers stay open for up to 90d,
 *  - the same coin is often called several times while the first call is still open,
 *  - a couple of pump coins dominate the total,
 *  - the paper rules were tuned on the signals up to 2026-12-12, so only later calls are out-of-sample.
 * This module derives views that correct for each of those without changing the paper-trade rules.
 */

const FRICTION_PCT = 0.16;
const SCRATCH_PCT = 3; // |net| below this is a break-even lock, not a real win/loss
// rose-agent/lib/shadow.js paper rules were last changed 2026-12-12 17:45 ICT; calls before that are in-sample.
const RULES_FROZEN_AT = '2026-12-12T10:46:00.000Z';
const MAJORS = new Set(['BTCUSDT', 'ETHUSDT']);
const PORTFOLIO = {
  startEquity: 100,
  riskPct: 1, // risk per call, sized off the paper stop distance
  maxOpenRiskPct: 5, // skip new calls once this much equity is already at risk
  maxNotionalMult: 1, // never more than 1x equity notional per call
};
const GATE = {
  minClosed: 30,
  minOosClosed: 20,
  minPf: 1.3,
};

const round2 = (v) => Number((Number(v) || 0).toFixed(2));

function toTrade({ id, symbol, bias, startIso, leg, fallbackSlPct }) {
  if (!leg || (leg.status !== 'CLOSED' && leg.status !== 'ACTIVE')) return null;
  const createdMs = Date.parse(startIso || '');
  if (!Number.isFinite(createdMs)) return null;
  const closed = leg.status === 'CLOSED';
  const pnlPct = closed ? Number(leg.netPnlPct) : Number(leg.livePnlPct) - FRICTION_PCT;
  if (!Number.isFinite(pnlPct)) return null;
  const closedMs = closed ? Date.parse(leg.closedAt || '') : null;
  const slPct = Number(leg.simSlPct) > 0 ? Number(leg.simSlPct) : fallbackSlPct;
  return {
    id,
    symbol,
    bias,
    createdMs,
    closedMs: Number.isFinite(closedMs) ? closedMs : null,
    closed,
    pnlPct,
    slPct,
  };
}

/** Mode A: market entry at the call price. */
function tradesModeA(primary) {
  return primary
    .map((s) =>
      toTrade({
        id: s.msgId,
        symbol: s.symbol,
        bias: s.bias,
        startIso: s.createdAt,
        leg: s,
        fallbackSlPct: s.horizon === 'LONG_TERM' ? 25 : 10,
      })
    )
    .filter(Boolean);
}

/** Mode C (selective): every BEARISH call (mode A) + BULLISH long-term calls aligned with Turtle via the -8% limit fill. */
function tradesSelective(primary) {
  const out = [];
  for (const s of primary) {
    if (s.bias === 'BEARISH') {
      out.push(
        toTrade({
          id: s.msgId,
          symbol: s.symbol,
          bias: s.bias,
          startIso: s.createdAt,
          leg: s,
          fallbackSlPct: s.horizon === 'LONG_TERM' ? 25 : 10,
        })
      );
    } else if (
      s.bias === 'BULLISH' &&
      s.alignment === 'THUAN_PHA_TURTLE' &&
      s.horizon === 'LONG_TERM' &&
      s.pullback &&
      typeof s.pullback === 'object'
    ) {
      out.push(
        toTrade({
          id: s.msgId,
          symbol: s.symbol,
          bias: s.bias,
          startIso: s.pullback.filledAt,
          leg: s.pullback,
          fallbackSlPct: 25,
        })
      );
    }
  }
  return out.filter(Boolean);
}

/** Drop calls made while an earlier call on the same coin & direction was still open (stacked exposure). */
function independentOnly(trades) {
  const sorted = [...trades].sort((a, b) => a.createdMs - b.createdMs);
  const kept = [];
  for (const t of sorted) {
    const overlaps = kept.some(
      (k) =>
        k.symbol === t.symbol &&
        k.bias === t.bias &&
        k.createdMs <= t.createdMs &&
        (k.closedMs === null || k.closedMs > t.createdMs)
    );
    if (!overlaps) kept.push(t);
  }
  return kept;
}

function summarize(trades) {
  const closed = trades.filter((t) => t.closed);
  const open = trades.filter((t) => !t.closed);
  const realized = closed.reduce((a, t) => a + t.pnlPct, 0);
  const floating = open.reduce((a, t) => a + t.pnlPct, 0);
  const winSum = closed.filter((t) => t.pnlPct > 0).reduce((a, t) => a + t.pnlPct, 0);
  const lossSum = Math.abs(closed.filter((t) => t.pnlPct <= 0).reduce((a, t) => a + t.pnlPct, 0));
  const top2 = [...trades].sort((a, b) => b.pnlPct - a.pnlPct).slice(0, 2);
  const top2Sum = top2.filter((t) => t.pnlPct > 0).reduce((a, t) => a + t.pnlPct, 0);

  const posBySymbol = {};
  for (const t of trades) {
    if (t.pnlPct > 0) posBySymbol[t.symbol] = (posBySymbol[t.symbol] || 0) + t.pnlPct;
  }
  const posTotal = Object.values(posBySymbol).reduce((a, v) => a + v, 0);
  const [topSymbol, topSymbolPos] = Object.entries(posBySymbol).sort((a, b) => b[1] - a[1])[0] || [null, 0];

  return {
    n: trades.length,
    closed: closed.length,
    open: open.length,
    wins: closed.filter((t) => t.pnlPct >= SCRATCH_PCT).length,
    scratches: closed.filter((t) => Math.abs(t.pnlPct) < SCRATCH_PCT).length,
    losses: closed.filter((t) => t.pnlPct <= -SCRATCH_PCT).length,
    pf: lossSum > 0 ? round2(winSum / lossSum) : winSum > 0 ? 999 : null,
    realizedUsd: round2(realized),
    floatingUsd: round2(floating),
    mtmUsd: round2(realized + floating),
    exTop2MtmUsd: round2(realized + floating - top2Sum),
    topSymbol,
    topSymbolSharePct: posTotal > 0 ? round2((topSymbolPos / posTotal) * 100) : null,
  };
}

/**
 * Size every call by risk (1% of equity over the paper stop distance), cap open risk at 5%,
 * compound realized PnL. Converts "$100 per call" into what a small real account would have seen.
 */
function simulatePortfolio(trades, opts = PORTFOLIO) {
  const events = [];
  for (const t of trades) {
    events.push({ ms: t.createdMs, kind: 'open', t });
    if (t.closed && t.closedMs !== null) events.push({ ms: t.closedMs, kind: 'close', t });
  }
  // closes before opens at the same timestamp free risk first
  events.sort((a, b) => a.ms - b.ms || (a.kind === 'close' ? -1 : 1));

  let equity = opts.startEquity;
  let peak = equity;
  let maxDdPct = 0;
  const open = new Map();
  let taken = 0;
  let skipped = 0;

  for (const ev of events) {
    if (ev.kind === 'open') {
      const openRisk = [...open.values()].reduce((a, p) => a + p.riskUsd, 0);
      const riskUsd = (equity * opts.riskPct) / 100;
      if (openRisk + riskUsd > (equity * opts.maxOpenRiskPct) / 100 + 1e-9) {
        skipped++;
        continue;
      }
      const notional = Math.min(riskUsd / (ev.t.slPct / 100), equity * opts.maxNotionalMult);
      open.set(ev.t, { riskUsd, notional });
      taken++;
    } else {
      const pos = open.get(ev.t);
      if (!pos) continue;
      open.delete(ev.t);
      equity += (pos.notional * ev.t.pnlPct) / 100;
      peak = Math.max(peak, equity);
      maxDdPct = Math.max(maxDdPct, ((peak - equity) / peak) * 100);
    }
  }
  const floating = [...open.entries()].reduce((a, [t, p]) => a + (p.notional * t.pnlPct) / 100, 0);
  const endMtm = equity + floating;
  maxDdPct = Math.max(maxDdPct, ((peak - endMtm) / peak) * 100);
  return {
    startEquity: opts.startEquity,
    riskPct: opts.riskPct,
    maxOpenRiskPct: opts.maxOpenRiskPct,
    taken,
    skipped,
    realizedEquity: round2(equity),
    mtmEquity: round2(endMtm),
    returnPct: round2(((endMtm - opts.startEquity) / opts.startEquity) * 100),
    maxDdPct: round2(maxDdPct),
  };
}

function evaluateGate(indep, oos, portfolio) {
  const reasons = [];
  if (indep.closed < GATE.minClosed) reasons.push(`closed ${indep.closed}/${GATE.minClosed}`);
  if (oos.closed < GATE.minOosClosed) reasons.push(`oos closed ${oos.closed}/${GATE.minOosClosed}`);
  if (indep.pf === null || indep.pf < GATE.minPf) reasons.push(`pf ${indep.pf ?? '-'} < ${GATE.minPf}`);
  if (oos.mtmUsd <= 0) reasons.push('oos mtm <= 0');
  if (indep.exTop2MtmUsd <= 0) reasons.push('ex-top2 mtm <= 0');
  if (portfolio.returnPct <= 0) reasons.push('risk-sized return <= 0');
  return { pass: reasons.length === 0, reasons };
}

function computeQualityStats(primarySignals, nowMs = Date.now()) {
  const frozenMs = Date.parse(RULES_FROZEN_AT);
  const allA = tradesModeA(primarySignals);
  const indepA = independentOnly(allA);
  const oosA = indepA.filter((t) => t.createdMs > frozenMs);
  const selAll = independentOnly(tradesSelective(primarySignals));
  const selOos = selAll.filter((t) => t.createdMs > frozenMs);

  const indepSummary = summarize(indepA);
  const oosSummary = summarize(oosA);
  const portfolio = simulatePortfolio(indepA);

  return {
    computedAt: new Date(nowMs).toISOString(),
    rulesFrozenAt: RULES_FROZEN_AT,
    scratchPct: SCRATCH_PCT,
    modeA: {
      all: summarize(allA),
      independent: indepSummary,
      stackedDropped: allA.length - indepA.length,
      oos: oosSummary,
      majors: summarize(indepA.filter((t) => MAJORS.has(t.symbol))),
      alts: summarize(indepA.filter((t) => !MAJORS.has(t.symbol))),
      portfolio,
    },
    selective: {
      independent: summarize(selAll),
      oos: summarize(selOos),
      portfolio: simulatePortfolio(selAll),
    },
    gate: evaluateGate(indepSummary, oosSummary, portfolio),
  };
}

module.exports = {
  FRICTION_PCT,
  SCRATCH_PCT,
  RULES_FROZEN_AT,
  PORTFOLIO,
  GATE,
  tradesModeA,
  tradesSelective,
  independentOnly,
  summarize,
  simulatePortfolio,
  computeQualityStats,
};
