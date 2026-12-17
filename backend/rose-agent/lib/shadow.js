'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { computeQualityStats } = require('./quality');

const ROOT = path.resolve(__dirname, '..', '..');
const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const LEDGER_PATH = path.join(BRAIN_DIR, 'shadow-ledger.json');
const PROCESSED_PATH = path.join(BRAIN_DIR, 'processed-ids.json');

const ROUND_TRIP_FRICTION = 0.0016; // 0.055% * 2 taker + 0.05% slippage
const SHADOW_NOTIONAL_USD = 100.0;
const SIM_SL_FRAC = 0.10; // Simulated -10% stop-loss for short/swing calls
const LONG_TERM_FALLBACK_SL_FRAC = 0.25;
const LONG_TERM_MIN_SL_FRAC = 0.20;
const LONG_TERM_MAX_SL_FRAC = 0.35;
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
const NINETY_DAYS_MS = 90 * 24 * 3_600_000;
const DEDUP_WINDOW_MS = 24 * 3_600_000;
const LONG_TERM_TIMEFRAMES = new Set(['3D', '1W', 'W', '10D', '1M', 'M']);
const PULLBACK_DISCOUNT_FRAC = 0.08; // Wait for -8% discount entry on LONG_TERM calls
const PULLBACK_CHASE_CANCEL_FRAC = 0.15; // Cancel watching if price runs +15% without pulling back
const PULLBACK_WATCH_MS = 72 * 3_600_000; // 72h observation window
const REENTRY_PULLBACK_FRAC = 0.10; // Watch for -10% pullback below trailing exit price
const REENTRY_RUNAWAY_FRAC = 0.25; // Cancel re-entry if price blasts +25% above trailing exit
const REENTRY_WATCH_MS = 14 * 24 * 3_600_000; // 14d observation window for re-entry
const MAX_REENTRIES_PER_THESIS = 2;
const REENTRY_MIN_UPSIDE_MULT = 1.35; // Require >=35% upside remaining to chart targetLow
// Disabled by default per 2026-12-12 104-trade historical backtest (0/11 wins, -$376.35 post-blowoff dump)
const ENABLE_POST_TRAIL_REENTRY = process.env.ROSE_ENABLE_REENTRY === 'true';

let cachedExchangeSymbols = null;
let lastExchangeFetchMs = 0;

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function loadLedger() {
  if (!fs.existsSync(LEDGER_PATH)) {
    return {
      version: 2,
      source: 'rose',
      createdAt: new Date().toISOString(),
      stats: {
        totalSignals: 0,
        primarySignals: 0,
        followUps: 0,
        active: 0,
        closed: 0,
        wins: 0,
        losses: 0,
        expired: 0,
        netPnlUsd: 0,
        reEntries: {
          tracked: 0,
          watching: 0,
          active: 0,
          closed: 0,
          missed: 0,
          wins: 0,
          losses: 0,
          netPnlUsd: 0,
          floatingUsd: 0,
        },
        selective: {
          qualified: 0,
          filteredOut: 0,
          watching: 0,
          active: 0,
          closed: 0,
          missed: 0,
          wins: 0,
          losses: 0,
          pf: null,
          netPnlUsd: 0,
          floatingUsd: 0,
        },
      },
      signals: [],
      reEntries: [],
    };
  }
  const parsed = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
  if (!Array.isArray(parsed.reEntries)) parsed.reEntries = [];
  return parsed;
}

function getSelectiveEntryView(sig) {
  if (!sig || sig.isFollowUp) return null;
  if (sig.bias === 'BEARISH') {
    return {
      source: 'A',
      status: sig.status,
      livePnlPct: sig.livePnlPct ?? 0,
      netPnlUsd: sig.netPnlUsd ?? 0,
    };
  }
  if (sig.bias === 'BULLISH' && sig.alignment === 'THUAN_PHA_TURTLE' && sig.horizon === 'LONG_TERM' && sig.pullback) {
    return {
      source: 'B',
      status: sig.pullback.status,
      livePnlPct: sig.pullback.livePnlPct ?? 0,
      netPnlUsd: sig.pullback.netPnlUsd ?? 0,
    };
  }
  return null;
}

function recalcStats(ledger) {
  const sigs = ledger.signals || [];
  const primary = sigs.filter((s) => !s.isFollowUp);
  const followUps = sigs.filter((s) => s.isFollowUp).length;
  const active = primary.filter((s) => s.status === 'ACTIVE').length;
  const closedList = primary.filter((s) => s.status === 'CLOSED');
  const wins = closedList.filter((s) => (s.netPnlUsd || 0) > 0).length;
  const losses = closedList.filter((s) => (s.netPnlUsd || 0) <= 0).length;
  const netPnlUsd = closedList.reduce((acc, s) => acc + (s.netPnlUsd || 0), 0);

  const pbList = primary.filter((s) => s.pullback && typeof s.pullback === 'object').map((s) => s.pullback);
  const pbClosed = pbList.filter((p) => p.status === 'CLOSED');
  const pbActive = pbList.filter((p) => p.status === 'ACTIVE');
  const pbWatching = pbList.filter((p) => p.status === 'WATCHING');
  const pbMissed = pbList.filter((p) => p.status === 'MISSED');

  const reList = Array.isArray(ledger.reEntries) ? ledger.reEntries : [];
  const reClosed = reList.filter((r) => r.status === 'CLOSED');
  const reActive = reList.filter((r) => r.status === 'ACTIVE');
  const reWatching = reList.filter((r) => r.status === 'WATCHING');
  const reMissed = reList.filter((r) => r.status === 'MISSED');

  const selViews = primary.map((s) => getSelectiveEntryView(s)).filter(Boolean);
  const selClosed = selViews.filter((v) => v.status === 'CLOSED');
  const selActive = selViews.filter((v) => v.status === 'ACTIVE');
  const selWatching = selViews.filter((v) => v.status === 'WATCHING');
  const selMissed = selViews.filter((v) => v.status === 'MISSED');
  const selWinSum = selClosed.filter((v) => (v.netPnlUsd || 0) > 0).reduce((a, v) => a + (v.netPnlUsd || 0), 0);
  const selLossSum = Math.abs(selClosed.filter((v) => (v.netPnlUsd || 0) <= 0).reduce((a, v) => a + (v.netPnlUsd || 0), 0));
  const selPf = selLossSum > 0 ? Number((selWinSum / selLossSum).toFixed(2)) : selWinSum > 0 ? 999 : null;

  ledger.stats = {
    totalSignals: sigs.length,
    primarySignals: primary.length,
    followUps,
    pending: 0,
    active,
    closed: closedList.length,
    wins,
    losses,
    expired: closedList.filter((s) => s.closeReason === 'EXPIRED_7D' || s.closeReason === 'EXPIRED_90D').length,
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
    pullback: {
      tracked: pbList.length,
      watching: pbWatching.length,
      active: pbActive.length,
      closed: pbClosed.length,
      missed: pbMissed.length,
      wins: pbClosed.filter((p) => (p.netPnlUsd || 0) > 0).length,
      losses: pbClosed.filter((p) => (p.netPnlUsd || 0) <= 0).length,
      netPnlUsd: Number(pbClosed.reduce((a, p) => a + (p.netPnlUsd || 0), 0).toFixed(2)),
      floatingUsd: Number(pbActive.reduce((a, p) => a + (p.livePnlPct || 0), 0).toFixed(2)),
    },
    reEntries: {
      tracked: reList.length,
      watching: reWatching.length,
      active: reActive.length,
      closed: reClosed.length,
      missed: reMissed.length,
      wins: reClosed.filter((r) => (r.netPnlUsd || 0) > 0).length,
      losses: reClosed.filter((r) => (r.netPnlUsd || 0) <= 0).length,
      netPnlUsd: Number(reClosed.reduce((a, r) => a + (r.netPnlUsd || 0), 0).toFixed(2)),
      floatingUsd: Number(reActive.reduce((a, r) => a + (r.livePnlPct || 0), 0).toFixed(2)),
    },
    selective: {
      qualified: selViews.length,
      filteredOut: primary.length - selViews.length,
      watching: selWatching.length,
      active: selActive.length,
      closed: selClosed.length,
      missed: selMissed.length,
      wins: selClosed.filter((v) => (v.netPnlUsd || 0) > 0).length,
      losses: selClosed.filter((v) => (v.netPnlUsd || 0) <= 0).length,
      pf: selPf,
      netPnlUsd: Number(selClosed.reduce((a, v) => a + (v.netPnlUsd || 0), 0).toFixed(2)),
      floatingUsd: Number(selActive.reduce((a, v) => a + (v.livePnlPct || 0), 0).toFixed(2)),
    },
    quality: computeQualityStats(primary),
  };
}

function saveLedger(ledger) {
  if (Array.isArray(ledger.signals)) {
    ledger.signals.sort((a, b) => Number(a.msgId || 0) - Number(b.msgId || 0));
  }
  recalcStats(ledger);
  atomicWriteJson(LEDGER_PATH, ledger);
}

function loadProcessedIds() {
  if (!fs.existsSync(PROCESSED_PATH)) return new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(PROCESSED_PATH, 'utf8'));
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveProcessedIds(idSet) {
  const trimmed = Array.from(idSet).slice(-500);
  atomicWriteJson(PROCESSED_PATH, trimmed);
}

async function getTradableFuturesSymbols() {
  if (cachedExchangeSymbols && Date.now() - lastExchangeFetchMs < 6 * 3_600_000) {
    return cachedExchangeSymbols;
  }
  const res = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Binance exchangeInfo HTTP ${res.status}`);
  const data = await res.json();
  const set = new Set();
  for (const s of data.symbols || []) {
    if (s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.contractType === 'PERPETUAL') {
      set.add(s.symbol);
    }
  }
  cachedExchangeSymbols = set;
  lastExchangeFetchMs = Date.now();
  return set;
}

async function resolveBinanceSymbol(shortOrFull) {
  if (!shortOrFull) return null;
  const clean = String(shortOrFull).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return null;
  const set = await getTradableFuturesSymbols();
  const candidates = clean.endsWith('USDT')
    ? [clean, `1000${clean}`]
    : [`${clean}USDT`, `1000${clean}USDT`, clean];
  for (const c of candidates) {
    if (set.has(c)) return c;
  }
  return null;
}

async function fetchSymbolSnapshot(symbol) {
  const [tkRes, pmRes] = await Promise.allSettled([
    fetch(`https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=${symbol}`, { signal: AbortSignal.timeout(6_000) }),
    fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`, { signal: AbortSignal.timeout(6_000) }),
  ]);
  const out = { symbol, price: null, change24hPct: null, fundingPct8h: null };
  if (tkRes.status === 'fulfilled' && tkRes.value.ok) {
    const tk = await tkRes.value.json();
    out.price = Number(tk.lastPrice);
    out.change24hPct = Number(tk.priceChangePercent);
  }
  if (pmRes.status === 'fulfilled' && pmRes.value.ok) {
    const pm = await pmRes.value.json();
    if (!out.price) out.price = Number(pm.markPrice);
    out.fundingPct8h = Number(pm.lastFundingRate) * 100;
  }
  return out;
}

async function fetchHistoricalPriceAt(symbol, isoTime) {
  const ts = Date.parse(isoTime);
  if (!Number.isFinite(ts)) return null;
  try {
    const res = await fetch(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=1m&startTime=${ts}&limit=1`,
      { signal: AbortSignal.timeout(6_000) }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    if (Array.isArray(rows) && rows[0]) return Number(rows[0][4]);
  } catch {}
  return null;
}

async function fetchKlinesSince(symbol, startMs, isLongTerm = false, overrideInterval = null) {
  const interval = overrideInterval || (isLongTerm ? '4h' : '1h');
  const limit = overrideInterval === '15m' ? 120 : isLongTerm ? 600 : 200;
  try {
    const res = await fetch(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&startTime=${startMs}&limit=${limit}`,
      { signal: AbortSignal.timeout(8_000) }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function readTurtleLiveStatus() {
  const policyId = process.env.PORTFOLIO_LIVE_POLICY || 'PHASE2_HYBRID_MOM50_BTCGRID45_SL12_V1';
  const statusFile = path.join(ROOT, 'data', 'portfolio-live', policyId, 'worker-status.json');
  if (!fs.existsSync(statusFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch {
    return null;
  }
}

async function buildCrossCheck(extraction, msgDateIso) {
  const turtle = readTurtleLiveStatus();
  const regime = turtle?.momentumRegime?.turtleMode || 'unknown';
  const btcPrice = turtle?.momentumRegime?.btcPrice || null;
  const openPositions = Object.values(turtle?.positions || {}).map((p) => ({
    symbol: p.symbol,
    side: p.side,
    unrlPnl: p.unrlPnl,
  }));

  const resolvedSym = await resolveBinanceSymbol(extraction.primarySymbol);
  let snapshot = null;
  let historicalEntryPrice = null;
  if (resolvedSym) {
    try {
      snapshot = await fetchSymbolSnapshot(resolvedSym);
      if (msgDateIso && Date.now() - Date.parse(msgDateIso) > 5 * 60_000) {
        historicalEntryPrice = await fetchHistoricalPriceAt(resolvedSym, msgDateIso);
      }
    } catch {
      snapshot = null;
    }
  }

  let alignment = 'THAM_KHAO';
  if (extraction.bias === 'BEARISH') {
    alignment = regime === 'bear_trend' ? 'THUAN_PHA_TURTLE' : regime === 'bull_trend' ? 'NGUOC_PHA_TURTLE' : 'TRUNG_TINH';
  } else if (extraction.bias === 'BULLISH') {
    alignment = regime === 'bull_trend' ? 'THUAN_PHA_TURTLE' : regime === 'bear_trend' ? 'NGUOC_PHA_TURTLE' : 'TRUNG_TINH';
  }

  return {
    resolvedSymbol: resolvedSym,
    snapshot,
    historicalEntryPrice,
    regime,
    btcPrice,
    openPositions,
    alignment,
  };
}

function roundCleanPrice(val) {
  if (!Number.isFinite(val) || val <= 0) return null;
  return Number(val.toPrecision(6));
}

function findPowerOf10Factor(chartVal, marketVal) {
  if (!Number.isFinite(chartVal) || !Number.isFinite(marketVal) || chartVal <= 0 || marketVal <= 0) {
    return null;
  }
  if (Math.abs(marketVal - chartVal) / chartVal <= 0.40) return 1;
  let bestFactor = null;
  let bestErr = Infinity;
  for (const k of [-3, -2, -1, 1, 2, 3]) {
    const f = 10 ** k;
    const scaled = chartVal * f;
    const relErr = Math.abs(marketVal - scaled) / marketVal;
    if (relErr < bestErr) {
      bestErr = relErr;
      bestFactor = f;
    }
  }
  return bestErr <= 0.12 ? bestFactor : null;
}

/**
 * Reconcile Vision OCR numeric levels against live/historical Binance price:
 * - Forces text-only replies to older posts into `thread_update` so flexes/victory-laps never create fake live entries.
 * - Repairs clear power-of-10 decimal-zero slips (e.g. 0.55568 -> 0.055568, or PEPE vs 1000PEPE).
 * - Drops nonsensical unreconciled entryRef (>45% discrepancy) or wrong-side support/targets.
 */
function reconcileExtractionWithMarket(extraction, crossCheck, context = {}) {
  if (!extraction || typeof extraction !== 'object') return extraction;
  const out = { ...extraction };

  const msg = context.msg || null;
  const parentMsg = context.parentMsg || null;
  if (msg && !msg.hasPhoto && msg.replyToMsgId && out.kind === 'directional_call') {
    const parentMs = parentMsg?.dateIso ? Date.parse(parentMsg.dateIso) : NaN;
    const msgMs = msg.dateIso ? Date.parse(msg.dateIso) : NaN;
    const isStaleParent = Number.isFinite(parentMs) && Number.isFinite(msgMs) && msgMs - parentMs > 6 * 3_600_000;
    const msgText = String(msg.text || '').trim();
    const lacksNewSetupText = !/\b(tp|target|sl|entry|buy|short|long)\b/i.test(msgText);
    if (isStaleParent || lacksNewSetupText) {
      out.kind = 'thread_update';
    }
  }

  const refPx = crossCheck?.historicalEntryPrice || crossCheck?.snapshot?.price;
  if (!refPx || !Number.isFinite(refPx) || refPx <= 0) return out;

  let factor = 1;
  if (typeof out.entryRef === 'number' && Number.isFinite(out.entryRef) && out.entryRef > 0) {
    const f = findPowerOf10Factor(out.entryRef, refPx);
    if (f === null) {
      out.entryRef = null;
    } else if (f !== 1) {
      factor = f;
      out.entryRef = roundCleanPrice(out.entryRef * factor);

      if (typeof out.supportOrInvalidation === 'number' && Number.isFinite(out.supportOrInvalidation) && out.supportOrInvalidation > 0) {
        const scaledSup = roundCleanPrice(out.supportOrInvalidation * factor);
        const rawGap = Math.abs(out.supportOrInvalidation - refPx) / refPx;
        const scaledGap = Math.abs(scaledSup - refPx) / refPx;
        if (scaledGap < rawGap) {
          out.supportOrInvalidation = scaledSup;
        }
      }
      if (typeof out.targetLow === 'number' && Number.isFinite(out.targetLow) && out.targetLow > 0) {
        const sLow = roundCleanPrice(out.targetLow * factor);
        const sHigh = typeof out.targetHigh === 'number' && Number.isFinite(out.targetHigh)
          ? roundCleanPrice(out.targetHigh * factor)
          : null;
        const validScaled =
          factor > 1 ||
          (out.bias === 'BULLISH' && sLow >= refPx * 0.98) ||
          (out.bias === 'BEARISH' && (sHigh ?? sLow) <= refPx * 1.02);
        if (validScaled) {
          out.targetLow = sLow;
          if (sHigh !== null) out.targetHigh = sHigh;
        }
      }
    }
  }

  if (out.bias === 'BULLISH') {
    if (typeof out.supportOrInvalidation === 'number' && out.supportOrInvalidation > refPx * 1.05) {
      out.supportOrInvalidation = null;
    }
    if (typeof out.targetLow === 'number' && out.targetLow < refPx * 0.98) {
      out.targetLow = null;
      out.targetHigh = null;
    }
  } else if (out.bias === 'BEARISH') {
    if (typeof out.supportOrInvalidation === 'number' && out.supportOrInvalidation < refPx * 0.95) {
      out.supportOrInvalidation = null;
    }
    const highRef = typeof out.targetHigh === 'number' ? out.targetHigh : out.targetLow;
    if (typeof highRef === 'number' && highRef > refPx * 1.02) {
      out.targetLow = null;
      out.targetHigh = null;
    }
  }

  return out;
}

function classifySignalHorizon(sig) {
  const tf = String(sig.timeframe || '').trim().toUpperCase();
  const entry = Number(sig.entryPrice || sig.chartEntryRef || 0);
  const dir = sig.bias === 'BEARISH' ? -1 : 1;

  let targetMovePct = 0;
  if (entry > 0) {
    const tLow = Number(sig.targetLow || 0);
    const tHigh = Number(sig.targetHigh || 0);
    if (dir === 1 && tLow > entry) {
      targetMovePct = ((tLow - entry) / entry) * 100;
    } else if (dir === -1 && (tHigh || tLow) > 0 && (tHigh || tLow) < entry) {
      const targetPx = tHigh > 0 && tHigh < entry ? tHigh : tLow;
      targetMovePct = ((entry - targetPx) / entry) * 100;
    }
  }

  let supDistPct = 0;
  const sup = Number(sig.supportOrInvalidation || 0);
  if (entry > 0 && sup > 0) {
    const validSup = dir === 1 ? sup < entry : sup > entry;
    if (validSup) {
      supDistPct = (Math.abs(entry - sup) / entry) * 100;
    }
  }

  if (LONG_TERM_TIMEFRAMES.has(tf) || targetMovePct >= 80 || supDistPct >= 20) {
    return 'LONG_TERM';
  }
  return 'SWING';
}

function computePaperTradeConfig(sig) {
  const classified = classifySignalHorizon(sig);
  const horizon = sig.horizon === 'LONG_TERM' ? 'LONG_TERM' : classified;
  const entry = Number(sig.entryPrice || 0);
  const dir = sig.bias === 'BEARISH' ? -1 : 1;

  if (horizon === 'LONG_TERM') {
    let slFrac = LONG_TERM_FALLBACK_SL_FRAC;
    const sup = Number(sig.supportOrInvalidation || 0);
    if (entry > 0 && sup > 0 && (dir === 1 ? sup < entry : sup > entry)) {
      const rawSupFrac = Math.abs(entry - sup) / entry;
      slFrac = Math.min(LONG_TERM_MAX_SL_FRAC, Math.max(LONG_TERM_MIN_SL_FRAC, rawSupFrac));
    }
    const baseSlPrice = entry > 0 ? roundCleanPrice(entry * (1 - slFrac * dir)) : null;
    return {
      horizon: 'LONG_TERM',
      horizonDays: 90,
      horizonMs: NINETY_DAYS_MS,
      slFrac,
      simSlPct: Number((slFrac * 100).toFixed(1)),
      baseSlPrice,
    };
  }

  const baseSlPrice = entry > 0 ? roundCleanPrice(entry * (1 - SIM_SL_FRAC * dir)) : null;
  return {
    horizon: 'SWING',
    horizonDays: 7,
    horizonMs: SEVEN_DAYS_MS,
    slFrac: SIM_SL_FRAC,
    simSlPct: Number((SIM_SL_FRAC * 100).toFixed(1)),
    baseSlPrice,
  };
}

function initPullbackState(sig, cfg) {
  const refEntry = Number(sig.entryPrice || 0);
  if (cfg.horizon !== 'LONG_TERM' || sig.isFollowUp || refEntry <= 0) return null;
  const dir = sig.bias === 'BEARISH' ? -1 : 1;
  const limitPrice = roundCleanPrice(refEntry * (1 - PULLBACK_DISCOUNT_FRAC * dir));
  const chaseCancelPrice = roundCleanPrice(refEntry * (1 + PULLBACK_CHASE_CANCEL_FRAC * dir));
  const simSlPct =
    cfg.baseSlPrice && limitPrice > 0
      ? Number(((Math.abs(limitPrice - cfg.baseSlPrice) / limitPrice) * 100).toFixed(1))
      : cfg.simSlPct;
  return {
    discountPct: PULLBACK_DISCOUNT_FRAC * 100,
    watchHours: Math.round(PULLBACK_WATCH_MS / 3_600_000),
    limitPrice,
    chaseCancelPrice,
    status: 'WATCHING',
    filledAt: null,
    entryPrice: limitPrice,
    baseSlPrice: cfg.baseSlPrice,
    slPrice: cfg.baseSlPrice,
    simSlPct,
    currentPrice: refEntry,
    livePnlPct: null,
    maePct: 0,
    mfePct: 0,
    trailingLocked: false,
    exitPrice: null,
    closedAt: null,
    closeReason: null,
    netPnlPct: null,
    netPnlUsd: null,
  };
}

function applyPaperTradeConfigToSignal(sig) {
  const cfg = computePaperTradeConfig(sig);
  sig.horizon = cfg.horizon;
  sig.horizonDays = cfg.horizonDays;
  sig.simSlPct = cfg.simSlPct;
  if (!sig.effectiveSlPrice || (cfg.horizon === 'LONG_TERM' && sig.mfePct < 50)) {
    sig.effectiveSlPrice = cfg.baseSlPrice;
  }
  if (cfg.horizon === 'LONG_TERM' && !sig.isFollowUp && !sig.pullback) {
    sig.pullback = initPullbackState(sig, cfg);
  } else if (cfg.horizon === 'LONG_TERM' && sig.pullback && sig.pullback.status === 'WATCHING') {
    sig.pullback.slPrice = cfg.baseSlPrice;
    if (sig.pullback.limitPrice > 0 && cfg.baseSlPrice > 0) {
      sig.pullback.simSlPct = Number(
        ((Math.abs(sig.pullback.limitPrice - cfg.baseSlPrice) / sig.pullback.limitPrice) * 100).toFixed(1)
      );
    }
  }
  return cfg;
}

function upsertShadowSignal(ledger, { msg, extraction, crossCheck }) {
  // Only grade explicit technical chart/directional calls in the Shadow Win-Rate ledger.
  // KOL/news commentary or general market snapshots still get analyzed & logged to Wiki/Telegram.
  if (extraction.kind !== 'directional_call') return null;
  if (!crossCheck.resolvedSymbol) return null;
  if (extraction.bias !== 'BULLISH' && extraction.bias !== 'BEARISH') return null;
  const entryPx = crossCheck.historicalEntryPrice || crossCheck.snapshot?.price || extraction.entryRef;
  if (!entryPx || !Number.isFinite(entryPx) || entryPx <= 0) return null;

  if (ledger.signals.some((s) => s.msgId === msg.id)) return null;

  const createdMs = Date.parse(msg.dateIso);
  // Deduplicate same symbol + bias within 24h so repeated posts on one wave do not inflate Win Rate
  const priorPrimary = (ledger.signals || []).find(
    (s) =>
      !s.isFollowUp &&
      s.symbol === crossCheck.resolvedSymbol &&
      s.bias === extraction.bias &&
      Math.abs(createdMs - Date.parse(s.createdAt)) <= DEDUP_WINDOW_MS
  );

  // Enrich active primary call when follow-up chart supplies missing TF / targets / support (e.g. #16985 + #16986 FHE)
  let enrichedParent = false;
  if (priorPrimary && priorPrimary.status === 'ACTIVE') {
    if (!priorPrimary.timeframe && extraction.timeframe) {
      priorPrimary.timeframe = extraction.timeframe;
      enrichedParent = true;
    }
    if (!priorPrimary.targetLow && extraction.targetLow) {
      priorPrimary.targetLow = extraction.targetLow;
      enrichedParent = true;
    }
    if (!priorPrimary.targetHigh && extraction.targetHigh) {
      priorPrimary.targetHigh = extraction.targetHigh;
      enrichedParent = true;
    }
    if (!priorPrimary.supportOrInvalidation && extraction.supportOrInvalidation) {
      priorPrimary.supportOrInvalidation = extraction.supportOrInvalidation;
      enrichedParent = true;
    }
    if (enrichedParent) {
      applyPaperTradeConfigToSignal(priorPrimary);
    }
  }

  let chartLagPct = null;
  if (extraction.entryRef && Number.isFinite(extraction.entryRef) && extraction.entryRef > 0) {
    chartLagPct = Number((((entryPx - extraction.entryRef) / extraction.entryRef) * 100).toFixed(2));
  }

  const sig = {
    msgId: msg.id,
    createdAt: msg.dateIso,
    symbol: crossCheck.resolvedSymbol,
    bias: extraction.bias,
    kind: extraction.kind,
    timeframe: extraction.timeframe || null,
    chartEntryRef: extraction.entryRef || null,
    entryPrice: Number(entryPx),
    chartLagPct,
    isFollowUp: Boolean(priorPrimary),
    parentSignalMsgId: priorPrimary ? priorPrimary.msgId : null,
    enrichedParent,
    targetLow: extraction.targetLow || null,
    targetHigh: extraction.targetHigh || null,
    supportOrInvalidation: extraction.supportOrInvalidation || null,
    turtleRegime: crossCheck.regime,
    alignment: crossCheck.alignment,
    summaryVi: extraction.summaryVi || '',
    status: priorPrimary ? 'FOLLOW_UP' : 'ACTIVE',
    currentPrice: Number(entryPx),
    livePnlPct: 0,
    maePct: 0,
    mfePct: 0,
    ret24hPct: null,
    ret72hPct: null,
    ret7dPct: null,
    exitPrice: null,
    closedAt: null,
    closeReason: null,
    netPnlPct: null,
    netPnlUsd: null,
  };
  applyPaperTradeConfigToSignal(sig);
  ledger.signals.push(sig);
  return sig;
}

/**
 * Shared deterministic bar-by-bar SL / Target / Trailing simulator used by BOTH
 * Market Immediate (Mode A) and Limit Pullback -8% (Mode B).
 */
function simulatePathFromEntry({
  entryPrice,
  bias,
  horizon,
  baseSlPrice,
  targetLow,
  targetHigh,
  bars,
  curPx,
  createdMs,
  nowMs,
  horizonMs,
  initMaePct = 0,
  initMfePct = 0,
  enableBe20 = false,
}) {
  const ageMs = nowMs - createdMs;
  const dir = bias === 'BULLISH' ? 1 : -1;

  let activeSlPrice = baseSlPrice;
  let trailingActive = false;
  // Recompute excursion chronologically across bars to prevent future MFE from lifting SL on earlier bars.
  const hasBars = Array.isArray(bars) && bars.length > 0;
  let maePct = !hasBars && Number.isFinite(initMaePct) ? initMaePct : 0;
  let mfePct = !hasBars && Number.isFinite(initMfePct) ? initMfePct : 0;
  const deadlineMs = createdMs + horizonMs;
  let hitSlBar = null;
  let hitTargetBar = null;
  let expiredBar = null;

  const hasTarget =
    (dir === -1 && targetHigh && targetHigh < entryPrice) ||
    (dir === 1 && targetLow && targetLow > entryPrice);
  const targetPrice = dir === -1 ? targetHigh : targetLow;

  if (!hasBars && horizon === 'LONG_TERM' && mfePct >= 50) {
    const lockPct = Math.max(15, mfePct - 25);
    activeSlPrice = roundCleanPrice(entryPrice * (1 + (lockPct / 100) * dir));
    trailingActive = true;
  } else if (!hasBars && horizon === 'LONG_TERM' && enableBe20 && mfePct >= 20) {
    activeSlPrice = roundCleanPrice(entryPrice * (1 + 0.02 * dir));
    trailingActive = true;
  } else if (!hasBars && horizon === 'SWING' && mfePct >= 10) {
    activeSlPrice = roundCleanPrice(entryPrice * (1 + 0.02 * dir));
    trailingActive = true;
  }

  for (const bar of bars) {
    const barTime = Number(bar[0]);
    if (barTime < createdMs) continue;
    if (barTime >= deadlineMs) {
      expiredBar = { time: deadlineMs, price: Number(bar[1]) || Number(bar[4]) };
      break;
    }
    const h = Number(bar[2]);
    const l = Number(bar[3]);
    const adv = dir === 1 ? ((l - entryPrice) / entryPrice) * 100 : ((entryPrice - h) / entryPrice) * 100;
    const fav = dir === 1 ? ((h - entryPrice) / entryPrice) * 100 : ((entryPrice - l) / entryPrice) * 100;

    // 1. Conservative ordering: check active SL/trailing stop FIRST on each bar
    const slTouched = activeSlPrice && (dir === 1 ? l <= activeSlPrice : h >= activeSlPrice);
    if (slTouched && !hitSlBar && !hitTargetBar) {
      hitSlBar = { time: barTime, price: activeSlPrice, trailing: trailingActive };
      break;
    }

    // 2. Check target hit
    if (hasTarget && !hitTargetBar && !hitSlBar) {
      const tgtTouched = dir === -1 ? l <= targetPrice : h >= targetPrice;
      if (tgtTouched) {
        hitTargetBar = { time: barTime, price: targetPrice };
        break;
      }
    }

    // 3. Update excursion AFTER bar's SL/TP check (zero lookahead) and lift trailing SL
    if (adv < maePct) maePct = Number(adv.toFixed(2));
    if (fav > mfePct) mfePct = Number(fav.toFixed(2));

    if (horizon === 'LONG_TERM' && mfePct >= 50) {
      const lockPct = Math.max(15, mfePct - 25);
      const cand = roundCleanPrice(entryPrice * (1 + (lockPct / 100) * dir));
      if (cand && (dir === 1 ? cand > activeSlPrice : cand < activeSlPrice)) {
        activeSlPrice = cand;
        trailingActive = true;
      }
    } else if (horizon === 'LONG_TERM' && enableBe20 && mfePct >= 20) {
      const cand = roundCleanPrice(entryPrice * (1 + 0.02 * dir));
      if (cand && (dir === 1 ? cand > activeSlPrice : cand < activeSlPrice)) {
        activeSlPrice = cand;
        trailingActive = true;
      }
    } else if (horizon === 'SWING' && mfePct >= 10) {
      const cand = roundCleanPrice(entryPrice * (1 + 0.02 * dir));
      if (cand && (dir === 1 ? cand > activeSlPrice : cand < activeSlPrice)) {
        activeSlPrice = cand;
        trailingActive = true;
      }
    }
  }

  const liveRawPct = ((curPx - entryPrice) / entryPrice) * dir * 100;
  if (!expiredBar && ageMs < horizonMs) {
    if (liveRawPct < maePct) maePct = Number(liveRawPct.toFixed(2));
    if (liveRawPct > mfePct) mfePct = Number(liveRawPct.toFixed(2));
    if (!hitSlBar && !hitTargetBar && activeSlPrice && (dir === 1 ? curPx <= activeSlPrice : curPx >= activeSlPrice)) {
      hitSlBar = { time: nowMs, price: curPx, trailing: trailingActive };
    }
  }

  const closed = Boolean(hitSlBar || hitTargetBar || expiredBar || ageMs >= horizonMs);
  let closePatch = null;
  if (closed) {
    const exitPx = hitSlBar ? hitSlBar.price : hitTargetBar ? hitTargetBar.price : expiredBar ? expiredBar.price : curPx;
    const closeReason = hitSlBar
      ? hitSlBar.trailing
        ? 'TRAIL_PROFIT'
        : horizon === 'LONG_TERM'
        ? 'SL_STRUCT_HIT'
        : 'SL_10_HIT'
      : hitTargetBar
      ? 'TARGET_HIT'
      : horizon === 'LONG_TERM'
      ? 'EXPIRED_90D'
      : 'EXPIRED_7D';
    const netFrac = ((exitPx - entryPrice) / entryPrice) * dir - ROUND_TRIP_FRICTION;
    closePatch = {
      status: 'CLOSED',
      exitPrice: Number(exitPx),
      closedAt: new Date(hitSlBar?.time || hitTargetBar?.time || expiredBar?.time || nowMs).toISOString(),
      closeReason,
      netPnlPct: Number((netFrac * 100).toFixed(2)),
      netPnlUsd: Number((SHADOW_NOTIONAL_USD * netFrac).toFixed(2)),
    };
  }

  return {
    effectiveSlPrice: activeSlPrice,
    trailingLocked: trailingActive,
    currentPrice: curPx,
    livePnlPct: Number(liveRawPct.toFixed(2)),
    maePct,
    mfePct,
    closed,
    closePatch,
  };
}

function evaluateSignalBars(sig, bars, curPx, nowMs) {
  const createdMs = Date.parse(sig.createdAt);
  const ageMs = nowMs - createdMs;
  const cfg = computePaperTradeConfig(sig);
  const sim = simulatePathFromEntry({
    entryPrice: sig.entryPrice,
    bias: sig.bias,
    horizon: cfg.horizon,
    baseSlPrice: cfg.baseSlPrice,
    targetLow: sig.targetLow,
    targetHigh: sig.targetHigh,
    bars,
    curPx,
    createdMs,
    nowMs,
    horizonMs: cfg.horizonMs,
    initMaePct: sig.maePct,
    initMfePct: sig.mfePct,
    enableBe20: sig.bias === 'BEARISH',
  });

  sig.horizon = cfg.horizon;
  sig.horizonDays = cfg.horizonDays;
  sig.simSlPct = cfg.simSlPct;
  sig.effectiveSlPrice = sim.effectiveSlPrice;
  sig.trailingLocked = sim.trailingLocked;
  sig.currentPrice = sim.currentPrice;
  sig.livePnlPct = sim.livePnlPct;
  sig.maePct = sim.maePct;
  sig.mfePct = sim.mfePct;

  if (ageMs >= 24 * 3_600_000 && sig.ret24hPct === null) {
    sig.ret24hPct = sim.livePnlPct;
  }
  if (ageMs >= 72 * 3_600_000 && sig.ret72hPct === null) {
    sig.ret72hPct = sim.livePnlPct;
  }

  if (sim.closed && sim.closePatch) {
    Object.assign(sig, sim.closePatch);
    sig.ret7dPct = sim.livePnlPct;
    return true;
  }
  return false;
}

function evaluatePullbackBranch(sig, bars, curPx, nowMs) {
  const cfg = computePaperTradeConfig(sig);
  if (cfg.horizon !== 'LONG_TERM' || sig.isFollowUp) return false;
  if (!sig.pullback) {
    sig.pullback = initPullbackState(sig, cfg);
  }
  const pb = sig.pullback;
  if (!pb || pb.status === 'CLOSED' || pb.status === 'MISSED') return false;

  const createdMs = Date.parse(sig.createdAt);
  const watchDeadlineMs = createdMs + PULLBACK_WATCH_MS;
  const dir = sig.bias === 'BULLISH' ? 1 : -1;
  const limitPx = pb.limitPrice;
  const chasePx = pb.chaseCancelPrice;

  if (pb.status === 'WATCHING') {
    let filledIdx = -1;
    for (let i = 0; i < bars.length; i++) {
      const barTime = Number(bars[i][0]);
      if (barTime < createdMs) continue;
      if (barTime > watchDeadlineMs) {
        pb.status = 'MISSED';
        pb.closeReason = 'MISSED_72H';
        pb.closedAt = new Date(watchDeadlineMs).toISOString();
        pb.currentPrice = curPx;
        return true;
      }
      const o = Number(bars[i][1]);
      const h = Number(bars[i][2]);
      const l = Number(bars[i][3]);
      const limitHit = dir === 1 ? l <= limitPx : h >= limitPx;
      const chaseHit = dir === 1 ? h >= chasePx : l <= chasePx;
      if (limitHit && chaseHit) {
        const distLimit = Math.abs(o - limitPx);
        const distChase = Math.abs(o - chasePx);
        if (distChase < distLimit) {
          pb.status = 'MISSED';
          pb.closeReason = 'MISSED_CHASE';
          pb.closedAt = new Date(barTime).toISOString();
          pb.currentPrice = curPx;
          return true;
        }
        filledIdx = i;
        break;
      }
      if (chaseHit) {
        pb.status = 'MISSED';
        pb.closeReason = 'MISSED_CHASE';
        pb.closedAt = new Date(barTime).toISOString();
        pb.currentPrice = curPx;
        return true;
      }
      if (limitHit) {
        filledIdx = i;
        break;
      }
    }

    if (filledIdx < 0) {
      if (nowMs > watchDeadlineMs) {
        pb.status = 'MISSED';
        pb.closeReason = 'MISSED_72H';
        pb.closedAt = new Date(watchDeadlineMs).toISOString();
        pb.currentPrice = curPx;
        return true;
      }
      const liveLimitHit = dir === 1 ? curPx <= limitPx : curPx >= limitPx;
      const liveChaseHit = dir === 1 ? curPx >= chasePx : curPx <= chasePx;
      if (liveChaseHit) {
        pb.status = 'MISSED';
        pb.closeReason = 'MISSED_CHASE';
        pb.closedAt = new Date(nowMs).toISOString();
        pb.currentPrice = curPx;
        return true;
      }
      if (liveLimitHit) {
        pb.status = 'ACTIVE';
        pb.filledAt = new Date(nowMs).toISOString();
      } else {
        pb.currentPrice = curPx;
        return false;
      }
    } else {
      pb.status = 'ACTIVE';
      pb.filledAt = new Date(Number(bars[filledIdx][0])).toISOString();
    }
  }

  if (pb.status === 'ACTIVE' && pb.filledAt) {
    const filledMs = Date.parse(pb.filledAt);
    const postBars = bars.filter((b) => Number(b[0]) > filledMs);
    const sim = simulatePathFromEntry({
      entryPrice: pb.entryPrice,
      bias: sig.bias,
      horizon: 'LONG_TERM',
      baseSlPrice: pb.baseSlPrice ?? cfg.baseSlPrice,
      targetLow: sig.targetLow,
      targetHigh: sig.targetHigh,
      bars: postBars,
      curPx,
      createdMs,
      nowMs,
      horizonMs: cfg.horizonMs,
      initMaePct: pb.maePct,
      initMfePct: pb.mfePct,
      enableBe20: true,
    });
    pb.slPrice = sim.effectiveSlPrice;
    pb.trailingLocked = sim.trailingLocked;
    pb.currentPrice = sim.currentPrice;
    pb.livePnlPct = sim.livePnlPct;
    pb.maePct = sim.maePct;
    pb.mfePct = sim.mfePct;
    if (sim.closed && sim.closePatch) {
      Object.assign(pb, sim.closePatch);
      return true;
    }
  }
  return false;
}

function buildReEntryParentKey(rootMsgId, sourceMode, nextGen) {
  return `${rootMsgId}:${sourceMode}:${nextGen}`;
}

function maybeSpawnReEntry(ledger, params, nowMs = Date.now(), options = {}) {
  if (!ENABLE_POST_TRAIL_REENTRY && !options?.force) return null;
  if (!ledger || !params) return null;
  if (!Array.isArray(ledger.reEntries)) ledger.reEntries = [];

  const {
    sourceMode = 'A',
    rootMsgId,
    rootCreatedAt,
    parentId,
    symbol,
    bias,
    horizon,
    closeReason,
    exitPrice,
    closedAt,
    targetLow = null,
    targetHigh = null,
    supportOrInvalidation = null,
    reEntryGen = 0,
  } = params;

  if (horizon !== 'LONG_TERM' || closeReason !== 'TRAIL_PROFIT') return null;
  const exPx = Number(exitPrice || 0);
  if (!Number.isFinite(exPx) || exPx <= 0 || !symbol || (bias !== 'BULLISH' && bias !== 'BEARISH')) return null;

  const nextGen = Number(reEntryGen || 0) + 1;
  if (nextGen > MAX_REENTRIES_PER_THESIS) return null;

  const parentKey = buildReEntryParentKey(rootMsgId, sourceMode, nextGen);
  if (ledger.reEntries.some((r) => r.parentKey === parentKey)) return null;

  // Prevent stacking concurrent re-entries on the same symbol + bias
  if (ledger.reEntries.some((r) => r.symbol === symbol && r.bias === bias && (r.status === 'WATCHING' || r.status === 'ACTIVE'))) {
    return null;
  }

  const closedMs = Date.parse(closedAt || '') || nowMs;
  const rootMs = Date.parse(rootCreatedAt || '') || closedMs;
  if (closedMs - rootMs >= 60 * 24 * 3_600_000) return null; // Require >=30d left in 90d thesis window

  const dir = bias === 'BULLISH' ? 1 : -1;
  const tLow = Number(targetLow || 0);
  const tHigh = Number(targetHigh || 0);
  if (dir === 1 && tLow > 0) {
    if ((tLow - exPx) / exPx < REENTRY_MIN_UPSIDE_MULT - 1) return null;
  } else if (dir === -1 && (tHigh > 0 || tLow > 0)) {
    const refTgt = tHigh > 0 ? tHigh : tLow;
    if ((exPx - refTgt) / exPx < REENTRY_MIN_UPSIDE_MULT - 1) return null;
  }

  const limitPrice = roundCleanPrice(exPx * (1 - REENTRY_PULLBACK_FRAC * dir));
  const runawayCancelPrice = roundCleanPrice(exPx * (1 + REENTRY_RUNAWAY_FRAC * dir));
  let slFrac = LONG_TERM_FALLBACK_SL_FRAC;
  const sup = Number(supportOrInvalidation || 0);
  if (limitPrice > 0 && sup > 0 && (dir === 1 ? sup < limitPrice : sup > limitPrice)) {
    const rawSupFrac = Math.abs(limitPrice - sup) / limitPrice;
    slFrac = Math.min(LONG_TERM_MAX_SL_FRAC, Math.max(LONG_TERM_MIN_SL_FRAC, rawSupFrac));
  }
  const baseSlPrice = roundCleanPrice(limitPrice * (1 - slFrac * dir));
  const remainingMs = Math.max(30 * 24 * 3_600_000, rootMs + NINETY_DAYS_MS - closedMs);

  const re = {
    id: `RE-${rootMsgId}-${nextGen}`,
    parentKey,
    rootMsgId,
    rootCreatedAt: new Date(rootMs).toISOString(),
    parentId: parentId ?? rootMsgId,
    sourceMode,
    reEntryGen: nextGen,
    symbol,
    bias,
    horizon: 'LONG_TERM',
    targetLow: targetLow ?? null,
    targetHigh: targetHigh ?? null,
    supportOrInvalidation: supportOrInvalidation ?? null,
    trailExitRef: exPx,
    spawnedAt: new Date(closedMs).toISOString(),
    watchDeadlineAt: new Date(closedMs + REENTRY_WATCH_MS).toISOString(),
    limitPrice,
    runawayCancelPrice,
    baseSlPrice,
    effectiveSlPrice: baseSlPrice,
    simSlPct: Number((slFrac * 100).toFixed(1)),
    horizonMs: remainingMs,
    horizonDays: Math.round(remainingMs / (24 * 3_600_000)),
    status: 'WATCHING',
    filledAt: null,
    entryPrice: limitPrice,
    currentPrice: exPx,
    livePnlPct: null,
    maePct: 0,
    mfePct: 0,
    trailingLocked: false,
    exitPrice: null,
    closedAt: null,
    closeReason: null,
    netPnlPct: null,
    netPnlUsd: null,
  };
  ledger.reEntries.push(re);
  return re;
}

function evaluateReEntry(re, bars, curPx, nowMs) {
  if (!re || re.status === 'CLOSED' || re.status === 'MISSED') return { changed: false, event: null };
  const spawnMs = Date.parse(re.spawnedAt);
  const watchDeadlineMs = Date.parse(re.watchDeadlineAt || '') || spawnMs + REENTRY_WATCH_MS;
  const dir = re.bias === 'BULLISH' ? 1 : -1;
  const limitPx = re.limitPrice;
  const runawayPx = re.runawayCancelPrice;
  let event = null;
  let changed = false;

  if (re.status === 'WATCHING') {
    const watchBars = (bars || []).filter((b) => Number(b[0]) > spawnMs);
    let filledIdx = -1;
    for (let i = 0; i < watchBars.length; i++) {
      const barTime = Number(watchBars[i][0]);
      if (barTime > watchDeadlineMs) {
        re.status = 'MISSED';
        re.closeReason = 'MISSED_14D';
        re.closedAt = new Date(watchDeadlineMs).toISOString();
        re.currentPrice = curPx;
        return { changed: true, event: 'MISSED' };
      }
      const o = Number(watchBars[i][1]);
      const h = Number(watchBars[i][2]);
      const l = Number(watchBars[i][3]);
      const limitHit = dir === 1 ? l <= limitPx : h >= limitPx;
      const runawayHit = dir === 1 ? h >= runawayPx : l <= runawayPx;
      if (limitHit && runawayHit) {
        const distLimit = Math.abs(o - limitPx);
        const distRun = Math.abs(o - runawayPx);
        if (distRun < distLimit) {
          re.status = 'MISSED';
          re.closeReason = 'MISSED_RUNAWAY';
          re.closedAt = new Date(barTime).toISOString();
          re.currentPrice = curPx;
          return { changed: true, event: 'MISSED' };
        }
        filledIdx = i;
        break;
      }
      if (runawayHit) {
        re.status = 'MISSED';
        re.closeReason = 'MISSED_RUNAWAY';
        re.closedAt = new Date(barTime).toISOString();
        re.currentPrice = curPx;
        return { changed: true, event: 'MISSED' };
      }
      if (limitHit) {
        filledIdx = i;
        break;
      }
    }

    if (filledIdx < 0) {
      if (nowMs > watchDeadlineMs) {
        re.status = 'MISSED';
        re.closeReason = 'MISSED_14D';
        re.closedAt = new Date(watchDeadlineMs).toISOString();
        re.currentPrice = curPx;
        return { changed: true, event: 'MISSED' };
      }
      // Only check live fill strictly after the exit bar time has passed
      if (nowMs > spawnMs) {
        const liveLimitHit = dir === 1 ? curPx <= limitPx : curPx >= limitPx;
        const liveRunHit = dir === 1 ? curPx >= runawayPx : curPx <= runawayPx;
        if (liveRunHit) {
          re.status = 'MISSED';
          re.closeReason = 'MISSED_RUNAWAY';
          re.closedAt = new Date(nowMs).toISOString();
          re.currentPrice = curPx;
          return { changed: true, event: 'MISSED' };
        }
        if (liveLimitHit) {
          re.status = 'ACTIVE';
          re.filledAt = new Date(nowMs).toISOString();
          changed = true;
          event = 'FILLED';
        } else {
          if (re.currentPrice !== curPx) changed = true;
          re.currentPrice = curPx;
          return { changed, event: null };
        }
      }
    } else {
      re.status = 'ACTIVE';
      re.filledAt = new Date(Number(watchBars[filledIdx][0])).toISOString();
      changed = true;
      event = 'FILLED';
    }
  }

  if (re.status === 'ACTIVE' && re.filledAt) {
    const filledMs = Date.parse(re.filledAt);
    const postBars = (bars || []).filter((b) => Number(b[0]) > filledMs);
    const sim = simulatePathFromEntry({
      entryPrice: re.entryPrice,
      bias: re.bias,
      horizon: 'LONG_TERM',
      baseSlPrice: re.baseSlPrice,
      targetLow: re.targetLow,
      targetHigh: re.targetHigh,
      bars: postBars,
      curPx,
      createdMs: filledMs,
      nowMs,
      horizonMs: re.horizonMs || 60 * 24 * 3_600_000,
    });
    re.effectiveSlPrice = sim.effectiveSlPrice;
    re.trailingLocked = sim.trailingLocked;
    re.currentPrice = sim.currentPrice;
    re.livePnlPct = sim.livePnlPct;
    re.maePct = sim.maePct;
    re.mfePct = sim.mfePct;
    changed = true;
    if (sim.closed && sim.closePatch) {
      Object.assign(re, sim.closePatch);
      return { changed: true, event: 'CLOSED' };
    }
  }
  return { changed, event };
}

async function gradeActiveSignals(ledger, hookOrCallback) {
  const onClosedCallback =
    typeof hookOrCallback === 'function' ? hookOrCallback : hookOrCallback?.onClosed;
  const onReEntryEvent =
    typeof hookOrCallback === 'object' && hookOrCallback ? hookOrCallback.onReEntryEvent : null;

  const nowMs = Date.now();
  let changed = false;
  if (!Array.isArray(ledger.reEntries)) ledger.reEntries = [];

  const trackSignals = (ledger.signals || []).filter(
    (s) =>
      !s.isFollowUp &&
      (s.status === 'ACTIVE' || s.pullback?.status === 'WATCHING' || s.pullback?.status === 'ACTIVE')
  );
  const trackReEntries = ledger.reEntries.filter((r) => r.status === 'WATCHING' || r.status === 'ACTIVE');
  if (trackSignals.length === 0 && trackReEntries.length === 0) return false;

  const symbols = [...new Set([...trackSignals.map((s) => s.symbol), ...trackReEntries.map((r) => r.symbol)])];
  const prices = {};
  const klinesBySym = {};
  for (const sym of symbols) {
    try {
      const snap = await fetchSymbolSnapshot(sym);
      if (snap?.price > 0) prices[sym] = snap.price;
    } catch {}
  }

  for (const sig of trackSignals) {
    const curPx = prices[sig.symbol];
    if (!curPx) continue;
    const createdMs = Date.parse(sig.createdAt);
    const cfg = computePaperTradeConfig(sig);
    const isFresh24h = nowMs - createdMs < 24 * 3_600_000;
    const stepMs = isFresh24h ? 15 * 60_000 : cfg.horizon === 'LONG_TERM' ? 4 * 3_600_000 : 3_600_000;
    const cacheKey = isFresh24h ? `${sig.symbol}_15m` : `${sig.symbol}_${cfg.horizon}`;
    const needEndMs = Math.min(nowMs, createdMs + cfg.horizonMs);
    const cached = klinesBySym[cacheKey];
    const coversWindow =
      Array.isArray(cached) &&
      cached.length > 0 &&
      Number(cached[0][0]) <= createdMs &&
      Number(cached[cached.length - 1][0]) >= needEndMs - stepMs;
    if (!coversWindow) {
      klinesBySym[cacheKey] = await fetchKlinesSince(
        sig.symbol,
        createdMs,
        cfg.horizon === 'LONG_TERM',
        isFresh24h ? '15m' : null
      );
    }
    const bars = (klinesBySym[cacheKey] || []).filter((b) => Number(b[0]) >= createdMs);

    if (sig.status === 'ACTIVE') {
      const closedNow = evaluateSignalBars(sig, bars, curPx, nowMs);
      changed = true;
      if (closedNow) {
        recalcStats(ledger);
        if (typeof onClosedCallback === 'function') {
          onClosedCallback(sig);
        }
        if (cfg.horizon === 'LONG_TERM' && sig.closeReason === 'TRAIL_PROFIT') {
          const spawned = maybeSpawnReEntry(
            ledger,
            {
              sourceMode: 'A',
              rootMsgId: sig.msgId,
              rootCreatedAt: sig.createdAt,
              parentId: sig.msgId,
              symbol: sig.symbol,
              bias: sig.bias,
              horizon: cfg.horizon,
              closeReason: sig.closeReason,
              exitPrice: sig.exitPrice,
              closedAt: sig.closedAt,
              targetLow: sig.targetLow,
              targetHigh: sig.targetHigh,
              supportOrInvalidation: sig.supportOrInvalidation,
              reEntryGen: 0,
            },
            nowMs
          );
          if (spawned && typeof onReEntryEvent === 'function') {
            onReEntryEvent({ type: 'SPAWNED', reEntry: spawned });
          }
        }
      }
    }

    if (cfg.horizon === 'LONG_TERM') {
      const pbChanged = evaluatePullbackBranch(sig, bars, curPx, nowMs);
      if (pbChanged || sig.pullback?.status === 'ACTIVE' || sig.pullback?.status === 'WATCHING') {
        changed = true;
      }
      if (pbChanged && sig.pullback?.status === 'CLOSED' && sig.pullback?.closeReason === 'TRAIL_PROFIT') {
        const spawned = maybeSpawnReEntry(
          ledger,
          {
            sourceMode: 'B',
            rootMsgId: sig.msgId,
            rootCreatedAt: sig.createdAt,
            parentId: `${sig.msgId}-PB`,
            symbol: sig.symbol,
            bias: sig.bias,
            horizon: 'LONG_TERM',
            closeReason: sig.pullback.closeReason,
            exitPrice: sig.pullback.exitPrice,
            closedAt: sig.pullback.closedAt,
            targetLow: sig.targetLow,
            targetHigh: sig.targetHigh,
            supportOrInvalidation: sig.supportOrInvalidation,
            reEntryGen: 0,
          },
          nowMs
        );
        if (spawned && typeof onReEntryEvent === 'function') {
          onReEntryEvent({ type: 'SPAWNED', reEntry: spawned });
        }
      }
    }
  }

  // Re-evaluate all watching/active reEntries (including any newly spawned this tick)
  for (let i = 0; i < ledger.reEntries.length; i++) {
    const re = ledger.reEntries[i];
    if (re.status !== 'WATCHING' && re.status !== 'ACTIVE') continue;
    let curPx = prices[re.symbol];
    if (!curPx) {
      try {
        const snap = await fetchSymbolSnapshot(re.symbol);
        if (snap?.price > 0) {
          curPx = snap.price;
          prices[re.symbol] = curPx;
        }
      } catch {}
    }
    if (!curPx) continue;
    const startMs = Date.parse(re.spawnedAt);
    const reStepMs = 4 * 3_600_000;
    const reHorizonMs = re.horizonMs || 60 * 24 * 3_600_000;
    const cacheKey = `${re.symbol}_LONG_TERM`;
    const needReEndMs = Math.min(nowMs, startMs + reHorizonMs);
    const cachedRe = klinesBySym[cacheKey];
    const coversRe =
      Array.isArray(cachedRe) &&
      cachedRe.length > 0 &&
      Number(cachedRe[0][0]) <= startMs &&
      Number(cachedRe[cachedRe.length - 1][0]) >= needReEndMs - reStepMs;
    if (!coversRe) {
      klinesBySym[cacheKey] = await fetchKlinesSince(re.symbol, startMs - reStepMs, true);
    }
    const reBars = (klinesBySym[cacheKey] || []).filter((b) => Number(b[0]) >= startMs - reStepMs);
    const res = evaluateReEntry(re, reBars, curPx, nowMs);
    if (res.changed) changed = true;
    if (res.event && typeof onReEntryEvent === 'function') {
      onReEntryEvent({ type: res.event, reEntry: re });
    }
    if (res.event === 'CLOSED' && re.closeReason === 'TRAIL_PROFIT') {
      const nextRe = maybeSpawnReEntry(
        ledger,
        {
          sourceMode: 'RE',
          rootMsgId: re.rootMsgId,
          rootCreatedAt: re.rootCreatedAt,
          parentId: re.id,
          symbol: re.symbol,
          bias: re.bias,
          horizon: 'LONG_TERM',
          closeReason: re.closeReason,
          exitPrice: re.exitPrice,
          closedAt: re.closedAt,
          targetLow: re.targetLow,
          targetHigh: re.targetHigh,
          supportOrInvalidation: re.supportOrInvalidation,
          reEntryGen: re.reEntryGen,
        },
        nowMs
      );
      if (nextRe) {
        changed = true;
        if (typeof onReEntryEvent === 'function') {
          onReEntryEvent({ type: 'SPAWNED', reEntry: nextRe });
        }
      }
    }
  }

  if (changed) {
    recalcStats(ledger);
  }
  return changed;
}

module.exports = {
  loadLedger,
  saveLedger,
  loadProcessedIds,
  saveProcessedIds,
  buildCrossCheck,
  reconcileExtractionWithMarket,
  classifySignalHorizon,
  computePaperTradeConfig,
  applyPaperTradeConfigToSignal,
  evaluateSignalBars,
  evaluatePullbackBranch,
  maybeSpawnReEntry,
  evaluateReEntry,
  upsertShadowSignal,
  gradeActiveSignals,
  readTurtleLiveStatus,
  getSelectiveEntryView,
};
