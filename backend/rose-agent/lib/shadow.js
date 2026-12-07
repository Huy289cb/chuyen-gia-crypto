'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const LEDGER_PATH = path.join(BRAIN_DIR, 'shadow-ledger.json');
const PROCESSED_PATH = path.join(BRAIN_DIR, 'processed-ids.json');

const ROUND_TRIP_FRICTION = 0.0016; // 0.055% * 2 taker + 0.05% slippage
const SHADOW_NOTIONAL_USD = 100.0;
const SIM_SL_FRAC = 0.10; // Simulated -10% stop-loss so losing calls cannot hide indefinitely
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
const DEDUP_WINDOW_MS = 24 * 3_600_000;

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
      },
      signals: [],
    };
  }
  return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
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
  ledger.stats = {
    totalSignals: sigs.length,
    primarySignals: primary.length,
    followUps,
    pending: 0,
    active,
    closed: closedList.length,
    wins,
    losses,
    expired: closedList.filter((s) => s.closeReason === 'EXPIRED_7D').length,
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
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

async function fetchKlines1hSince(symbol, startMs) {
  try {
    const res = await fetch(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=1h&startTime=${startMs}&limit=200`,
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
  ledger.signals.push(sig);
  return sig;
}

async function gradeActiveSignals(ledger, onClosedCallback) {
  const nowMs = Date.now();
  let changed = false;
  const activeSignals = (ledger.signals || []).filter((s) => s.status === 'ACTIVE');
  if (activeSignals.length === 0) return false;

  const symbols = [...new Set(activeSignals.map((s) => s.symbol))];
  const prices = {};
  const klinesBySym = {};
  for (const sym of symbols) {
    try {
      const snap = await fetchSymbolSnapshot(sym);
      if (snap?.price > 0) prices[sym] = snap.price;
    } catch {}
  }

  for (const sig of activeSignals) {
    const curPx = prices[sig.symbol];
    if (!curPx) continue;
    const createdMs = Date.parse(sig.createdAt);
    const ageMs = nowMs - createdMs;
    const dir = sig.bias === 'BULLISH' ? 1 : -1;

    if (!klinesBySym[sig.symbol]) {
      klinesBySym[sig.symbol] = await fetchKlines1hSince(sig.symbol, createdMs);
    }
    const bars = (klinesBySym[sig.symbol] || []).filter((b) => Number(b[0]) >= createdMs - 3_600_000);

    let maePct = sig.maePct ?? 0;
    let mfePct = sig.mfePct ?? 0;
    let hitSlBar = null;
    let hitTargetBar = null;

    const slPrice = dir === 1 ? sig.entryPrice * (1 - SIM_SL_FRAC) : sig.entryPrice * (1 + SIM_SL_FRAC);
    const hasTarget =
      (dir === -1 && sig.targetHigh && sig.targetHigh < sig.entryPrice) ||
      (dir === 1 && sig.targetLow && sig.targetLow > sig.entryPrice);

    for (const bar of bars) {
      const barTime = Number(bar[0]);
      const h = Number(bar[2]);
      const l = Number(bar[3]);
      const adv = dir === 1 ? ((l - sig.entryPrice) / sig.entryPrice) * 100 : ((sig.entryPrice - h) / sig.entryPrice) * 100;
      const fav = dir === 1 ? ((h - sig.entryPrice) / sig.entryPrice) * 100 : ((sig.entryPrice - l) / sig.entryPrice) * 100;
      if (adv < maePct) maePct = Number(adv.toFixed(2));
      if (fav > mfePct) mfePct = Number(fav.toFixed(2));

      // Conservative ordering: check simulated -10% SL BEFORE target on each 1h bar
      const slTouched = dir === 1 ? l <= slPrice : h >= slPrice;
      if (slTouched && !hitSlBar && !hitTargetBar) {
        hitSlBar = { time: barTime, price: slPrice };
        break;
      }
      if (hasTarget && !hitTargetBar && !hitSlBar) {
        const tgtTouched = dir === -1 ? l <= sig.targetHigh : h >= sig.targetLow;
        if (tgtTouched) {
          hitTargetBar = { time: barTime, price: dir === -1 ? sig.targetHigh : sig.targetLow };
          break;
        }
      }
    }

    const liveRawPct = ((curPx - sig.entryPrice) / sig.entryPrice) * dir * 100;
    if (liveRawPct < maePct) maePct = Number(liveRawPct.toFixed(2));
    if (liveRawPct > mfePct) mfePct = Number(liveRawPct.toFixed(2));

    sig.currentPrice = curPx;
    sig.livePnlPct = Number(liveRawPct.toFixed(2));
    sig.maePct = maePct;
    sig.mfePct = mfePct;
    changed = true;

    if (ageMs >= 24 * 3_600_000 && sig.ret24hPct === null) {
      sig.ret24hPct = Number(liveRawPct.toFixed(2));
    }
    if (ageMs >= 72 * 3_600_000 && sig.ret72hPct === null) {
      sig.ret72hPct = Number(liveRawPct.toFixed(2));
    }

    // Immediate live SL check as well
    if (!hitSlBar && liveRawPct <= -SIM_SL_FRAC * 100) {
      hitSlBar = { time: nowMs, price: curPx };
    }

    if (hitSlBar || hitTargetBar || ageMs >= SEVEN_DAYS_MS) {
      const exitPx = hitSlBar ? hitSlBar.price : hitTargetBar ? hitTargetBar.price : curPx;
      const closeReason = hitSlBar ? 'SL_10_HIT' : hitTargetBar ? 'TARGET_HIT' : 'EXPIRED_7D';
      const netFrac = ((exitPx - sig.entryPrice) / sig.entryPrice) * dir - ROUND_TRIP_FRICTION;
      sig.status = 'CLOSED';
      sig.exitPrice = Number(exitPx);
      sig.closedAt = new Date(hitSlBar?.time || hitTargetBar?.time || nowMs).toISOString();
      sig.closeReason = closeReason;
      sig.ret7dPct = Number(liveRawPct.toFixed(2));
      sig.netPnlPct = Number((netFrac * 100).toFixed(2));
      sig.netPnlUsd = Number((SHADOW_NOTIONAL_USD * netFrac).toFixed(2));
      recalcStats(ledger);
      if (typeof onClosedCallback === 'function') {
        onClosedCallback(sig);
      }
    }
  }
  return changed;
}

module.exports = {
  loadLedger,
  saveLedger,
  loadProcessedIds,
  saveProcessedIds,
  buildCrossCheck,
  upsertShadowSignal,
  gradeActiveSignals,
  readTurtleLiveStatus,
};
