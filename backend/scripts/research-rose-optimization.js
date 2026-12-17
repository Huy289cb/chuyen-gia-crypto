#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const BT_DIR = path.join(ROOT, 'data', 'rose-brain', 'backtest');
const LEDGER_PATH = path.join(BT_DIR, 'backtest-ledger.json');
const KLINES_CACHE_PATH = path.join(BT_DIR, 'klines_cache.json');

const FRICTION = 0.0016; // 0.16% round-trip taker+slippage

function roundClean(val) {
  if (!Number.isFinite(val) || val <= 0) return null;
  return Number(val.toPrecision(6));
}

function computeEmaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let ema = sum / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function ensureKlinesCache(signals) {
  let cache = fs.existsSync(KLINES_CACHE_PATH)
    ? JSON.parse(fs.readFileSync(KLINES_CACHE_PATH, 'utf8'))
    : { btc1d: [], bySig: {} };

  if (!Array.isArray(cache.btc1d) || cache.btc1d.length < 100) {
    const startBtc = Date.parse('2026-08-01T00:00:00Z');
    cache.btc1d = await fetchJson(
      `https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1d&startTime=${startBtc}&limit=200`
    );
  }

  let fetchedCount = 0;
  for (const s of signals) {
    const key = String(s.msgId);
    if (cache.bySig[key]) continue;
    const isLt = s.horizon === 'LONG_TERM';
    const interval = isLt ? '4h' : '1h';
    const stepMs = isLt ? 4 * 3_600_000 : 3_600_000;
    const limit = isLt ? 600 : 220;
    const startMs = Date.parse(s.createdAt) - stepMs;
    const rows = await fetchJson(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${s.symbol}&interval=${interval}&startTime=${startMs}&limit=${limit}`
    );
    cache.bySig[key] = rows.map((r) => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4])]);
    fetchedCount++;
    if (fetchedCount % 20 === 0) {
      fs.writeFileSync(KLINES_CACHE_PATH, JSON.stringify(cache));
      console.log(`[Cache] Fetched ${fetchedCount} signal histories...`);
    }
  }
  if (fetchedCount > 0 || !fs.existsSync(KLINES_CACHE_PATH)) {
    fs.writeFileSync(KLINES_CACHE_PATH, JSON.stringify(cache));
  }
  return cache;
}

function buildBtcRegimeAt(btc1d) {
  const closes = btc1d.map((r) => Number(r[4]));
  const e20 = computeEmaSeries(closes, 20);
  const e50 = computeEmaSeries(closes, 50);
  return function getRegime(tsMs) {
    // Use latest completed 1d bar before tsMs (and live day close)
    let idx = -1;
    for (let i = 0; i < btc1d.length; i++) {
      if (Number(btc1d[i][0]) <= tsMs) idx = i;
      else break;
    }
    if (idx < 49) return 'unknown';
    const px = closes[idx];
    const ema20 = e20[idx];
    const ema50 = e50[idx];
    if (px > ema50) return 'bull_trend';
    if (px < ema50 && ema20 < ema50) return 'bear_trend';
    return 'neutral_cash';
  };
}

function simulateVariant(sig, bars, cfg) {
  const createdMs = Date.parse(sig.createdAt);
  const dir = sig.bias === 'BULLISH' ? 1 : -1;
  const isLt = sig.horizon === 'LONG_TERM';

  // Optional direction/regime/lag filters
  if (cfg.onlyDirection && sig.bias !== cfg.onlyDirection) return null;
  if (cfg.alignedOnly && cfg.getRegime) {
    const reg = cfg.getRegime(createdMs);
    if (sig.bias === 'BULLISH' && reg !== 'bull_trend') return null;
    if (sig.bias === 'BEARISH' && reg !== 'bear_trend') return null;
  }
  if (cfg.bearPlusBullLimit && sig.bias === 'BULLISH' && cfg.getRegime && cfg.getRegime(createdMs) === 'bear_trend') {
    if (!cfg.allowCounterTrendBull) return null;
  }
  if (cfg.maxChartLagPct !== undefined && sig.chartLagPct !== null && Math.abs(sig.chartLagPct) > cfg.maxChartLagPct) {
    return null;
  }
  if (cfg.horizonFilter && sig.horizon !== cfg.horizonFilter) return null;

  let entryPx = sig.entryPrice;
  let fillMs = createdMs;
  const stepMs = isLt ? 4 * 3_600_000 : 3_600_000;

  // Compute structural SL from original sig.entryPrice (same as shadow.js baseSlPrice)
  let baseSlFrac = isLt ? 0.25 : 0.10;
  if (cfg.fixedLtSlFrac && isLt) {
    baseSlFrac = cfg.fixedLtSlFrac;
  } else if (isLt) {
    const sup = Number(sig.supportOrInvalidation || 0);
    if (sup > 0 && (dir === 1 ? sup < sig.entryPrice : sup > sig.entryPrice)) {
      const raw = Math.abs(sig.entryPrice - sup) / sig.entryPrice;
      baseSlFrac = Math.min(cfg.maxLtSlFrac ?? 0.35, Math.max(cfg.minLtSlFrac ?? 0.20, raw));
    }
  }
  if (cfg.swingSlFrac && !isLt) baseSlFrac = cfg.swingSlFrac;
  const origBaseSl = roundClean(sig.entryPrice * (1 - baseSlFrac * dir));

  // Limit Pullback Entry
  if (cfg.limitDiscountFrac && cfg.limitDiscountFrac > 0) {
    if (cfg.limitForSwingToo || isLt) {
      const limitPx = roundClean(sig.entryPrice * (1 - cfg.limitDiscountFrac * dir));
      const chaseFrac = cfg.chaseCancelFrac ?? 0.15;
      const chasePx = roundClean(sig.entryPrice * (1 + chaseFrac * dir));
      const watchDeadline = createdMs + (cfg.watchHours ?? 72) * 3_600_000;
      let filled = false;
      for (const b of bars) {
        const [bt, o, h, l] = b;
        if (bt < createdMs - stepMs) continue;
        if (bt > watchDeadline) return null; // missed time
        const limHit = dir === 1 ? l <= limitPx : h >= limitPx;
        const chHit = dir === 1 ? h >= chasePx : l <= chasePx;
        if (limHit && chHit) {
          if (Math.abs(o - chasePx) < Math.abs(o - limitPx)) return null;
          filled = true; fillMs = bt; break;
        }
        if (chHit) return null;
        if (limHit) { filled = true; fillMs = bt; break; }
      }
      if (!filled) return null;
      entryPx = limitPx;
    }
  }

  let activeSl = cfg.slFromFill ? roundClean(entryPx * (1 - baseSlFrac * dir)) : origBaseSl;
  let trailingActive = false;
  const horizonMs = isLt ? 90 * 24 * 3_600_000 : 7 * 24 * 3_600_000;
  const deadlineMs = createdMs + horizonMs;

  const hasTarget = (dir === -1 && sig.targetHigh && sig.targetHigh < entryPx) ||
                    (dir === 1 && sig.targetLow && sig.targetLow > entryPx);
  const tgtPx = dir === -1 ? sig.targetHigh : sig.targetLow;

  let mfe = 0;
  let mae = 0;
  let closed = false;
  let exitPx = null;
  let closeMs = null;
  let reason = null;

  for (const b of bars) {
    const [bt, o, h, l, c] = b;
    if (bt <= fillMs) continue;
    if (bt >= deadlineMs) {
      closed = true; exitPx = o || c; closeMs = deadlineMs; reason = isLt ? 'EXPIRED_90D' : 'EXPIRED_7D';
      break;
    }
    const slHit = activeSl && (dir === 1 ? l <= activeSl : h >= activeSl);
    if (slHit) {
      closed = true; exitPx = activeSl; closeMs = bt; reason = trailingActive ? 'TRAIL_PROFIT' : 'SL_HIT';
      break;
    }
    if (hasTarget) {
      const tpHit = dir === -1 ? l <= tgtPx : h >= tgtPx;
      if (tpHit) {
        closed = true; exitPx = tgtPx; closeMs = bt; reason = 'TARGET_HIT';
        break;
      }
    }

    // Optional Zombie / Time-Decay cut
    if (cfg.zombieDays && isLt) {
      const ageDays = (bt - fillMs) / (24 * 3_600_000);
      const curPct = ((c - entryPx) / entryPx) * dir * 100;
      if (ageDays >= cfg.zombieDays && mfe < (cfg.zombieMaxMfe ?? 10) && curPct <= (cfg.zombieCutPct ?? -12)) {
        closed = true; exitPx = c; closeMs = bt; reason = 'ZOMBIE_CUT';
        break;
      }
    }

    const adv = dir === 1 ? ((l - entryPx) / entryPx) * 100 : ((entryPx - h) / entryPx) * 100;
    const fav = dir === 1 ? ((h - entryPx) / entryPx) * 100 : ((entryPx - l) / entryPx) * 100;
    if (adv < mae) mae = adv;
    if (fav > mfe) mfe = fav;

    // Ladder trailing stop
    let newLockPct = null;
    if (isLt) {
      if (cfg.trailMode === 'tier25') {
        if (mfe >= 50) newLockPct = Math.max(25, mfe - 22);
        else if (mfe >= 35) newLockPct = 12;
        else if (mfe >= 20) newLockPct = 2;
      } else if (cfg.trailMode === 'tier15') {
        if (mfe >= 50) newLockPct = Math.max(22, mfe - 20);
        else if (mfe >= 30) newLockPct = 10;
        else if (mfe >= 15) newLockPct = 1.5;
      } else if (cfg.trailMode === 'be20') {
        if (mfe >= 50) newLockPct = Math.max(15, mfe - 25);
        else if (mfe >= 20) newLockPct = 2;
      } else {
        if (mfe >= 50) newLockPct = Math.max(15, mfe - 25);
      }
    } else {
      if (mfe >= 10) newLockPct = 2;
    }

    if (newLockPct !== null) {
      const cand = roundClean(entryPx * (1 + (newLockPct / 100) * dir));
      if (cand && (dir === 1 ? cand > activeSl : cand < activeSl)) {
        activeSl = cand;
        trailingActive = true;
      }
    }
  }

  if (!closed) return null; // still active at window end
  const netFrac = ((exitPx - entryPx) / entryPx) * dir - FRICTION;
  return {
    msgId: sig.msgId,
    sym: sig.symbol,
    bias: sig.bias,
    horizon: sig.horizon,
    createdMs,
    closeMs,
    reason,
    netUsd: 100 * netFrac,
  };
}

function summarize(trades) {
  const sorted = [...trades].sort((a, b) => a.createdMs - b.createdMs);
  const wins = sorted.filter((t) => t.netUsd > 0);
  const losses = sorted.filter((t) => t.netUsd <= 0);
  const gw = wins.reduce((a, b) => a + b.netUsd, 0);
  const gl = Math.abs(losses.reduce((a, b) => a + b.netUsd, 0));
  const net = sorted.reduce((a, b) => a + b.netUsd, 0);
  const top2 = [...wins].sort((a, b) => b.netUsd - a.netUsd).slice(0, 2).reduce((a, b) => a + b.netUsd, 0);
  let eq = 0, pk = 0, dd = 0;
  for (const t of sorted) {
    eq += t.netUsd;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
  }
  const mid = Math.floor(sorted.length / 2);
  const h1 = sorted.slice(0, mid).reduce((a, b) => a + b.netUsd, 0);
  const h2 = sorted.slice(mid).reduce((a, b) => a + b.netUsd, 0);
  return {
    n: sorted.length,
    w: wins.length,
    l: losses.length,
    wr: sorted.length ? Number(((wins.length / sorted.length) * 100).toFixed(1)) : 0,
    pf: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 99 : 0,
    net: Number(net.toFixed(1)),
    noTop2: Number((net - top2).toFixed(1)),
    dd: Number(dd.toFixed(1)),
    h1: Number(h1.toFixed(1)),
    h2: Number(h2.toFixed(1)),
  };
}

async function main() {
  const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
  const primary = ledger.signals.filter((s) => !s.isFollowUp);
  const cache = await ensureKlinesCache(primary);
  const getRegime = buildBtcRegimeAt(cache.btc1d);

  const strategies = [
    { name: '01_Baseline_A_All', cfg: {} },
    { name: '02_Baseline_A_LongTerm', cfg: { horizonFilter: 'LONG_TERM' } },
    { name: '03_Only_BEARISH', cfg: { onlyDirection: 'BEARISH' } },
    { name: '04_Aligned_Turtle_Regime', cfg: { alignedOnly: true, getRegime } },
    { name: '05_Baseline_B_Lim8_72h_LT', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72 } },
    { name: '06_Aligned_Plus_B_Lim8_LT', cfg: { alignedOnly: true, getRegime, horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72 } },
    { name: '07_Aligned_SwingA_Plus_LtB8', custom: 'aligned_combo' },
    { name: '08_Aligned_Combo_TierBE20', custom: 'aligned_combo_be20' },
    { name: '09_B_Lim8_FixedSL20_LT', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72, fixedLtSlFrac: 0.20, slFromFill: true } },
    { name: '10_B_Lim8_TrailBE20_LT', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72, trailMode: 'be20' } },
    { name: '11_B_Lim8_TrailTier25_LT', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72, trailMode: 'tier25' } },
    { name: '12_B_Lim8_Zombie14d_LT', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72, zombieDays: 14, zombieMaxMfe: 10, zombieCutPct: -12 } },
    { name: '13_BEAR_All_Plus_BULL_Lim8_Aligned', custom: 'bear_plus_aligned_bull_b8' },
    { name: '14_Aligned_Plus_MaxLag5pct', cfg: { alignedOnly: true, getRegime, maxChartLagPct: 5 } },
    { name: '15_B_Lim8_Plus_MaxLag5pct', cfg: { horizonFilter: 'LONG_TERM', limitDiscountFrac: 0.08, watchHours: 72, maxChartLagPct: 5 } },
  ];

  const results = [];
  for (const st of strategies) {
    const trades = [];
    for (const sig of primary) {
      const bars = cache.bySig[String(sig.msgId)] || [];
      let t = null;
      if (st.custom === 'aligned_combo' || st.custom === 'aligned_combo_be20') {
        const cfg =
          sig.horizon === 'LONG_TERM'
            ? { alignedOnly: true, getRegime, limitDiscountFrac: 0.08, watchHours: 72, trailMode: st.custom === 'aligned_combo_be20' ? 'be20' : undefined }
            : { alignedOnly: true, getRegime };
        t = simulateVariant(sig, bars, cfg);
      } else if (st.custom === 'bear_plus_aligned_bull_b8') {
        const cfg =
          sig.bias === 'BEARISH'
            ? { onlyDirection: 'BEARISH' }
            : { alignedOnly: true, getRegime, limitDiscountFrac: 0.08, watchHours: 72 };
        t = simulateVariant(sig, bars, cfg);
      } else {
        t = simulateVariant(sig, bars, st.cfg);
      }
      if (t) trades.push(t);
    }
    results.push({ name: st.name, ...summarize(trades) });
  }

  console.table(results);
  fs.writeFileSync(path.join(BT_DIR, 'optimization_results.json'), JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
