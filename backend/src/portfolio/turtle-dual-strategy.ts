/**
 * Production Strategy Engine v2.2.0: Turtle15 Dual L/S, daily-close execution (no partial TP) by default.
 * v2.2.0 (2026-12-17): entries, regime exits and the 2.5x ATR chandelier trail are evaluated once per day on the
 * closed UTC daily candle and the 50% partial TP is disabled (TURTLE_EXECUTION_MODE=intraday4h restores v2.1.1).
 * Research (921 USDT-M symbols incl. 166 delisted, 2020-03..2026-12, base costs): v2.1.1-style intraday execution
 * CAGR 34% / MDD 81.5% / PF 1.09; daily-close + no partial TP CAGR 88% / MDD 60% / PF 1.38.
 *
 * v2.1.1 history: O2+O3_R3.5% @4h + Partial TP 50%@+18%
 * ========================================================================
 * Deep-audit verified (verify-v21-candb-audit.py) across 2,430d (2020-2026: $9,563.8 Comp from $92.37,
 * MDD 51.7%), untouched OOS (2024-2026: +104.5u PF 1.39, NoTop3 +5.5u), 1,500d ($459.7 Comp, 2x NB $316.6),
 * 1h Top30 >= $50M/24h (73d +21.6u PF 3.80 Brk 0), 315d 1H 2026 OOS (+28.6u PF 1.76, NB +28.5u, 2x +15.0u,
 * 3x +8.1u, NoTop2 +3.2u), 27/27 neighbor plateau on BOTH 1D and 1H, and 500x Monte Carlo (100% profitable).
 *
 * Core Rules:
 * - Longs (up to 3 slots): BTC > EMA50, coin closes > prior 15d High,
 *   coin > EMA20 > EMA50 (O3 alignment), 24h volume >= 1.25x avg20 (O2), ATR14 <= 16%.
 * - Shorts (up to 2 slots): BTC < EMA50 & BTC EMA20 < EMA50, coin closes < prior 15d Low,
 *   coin < EMA20 < EMA50 (O3 alignment), 24h volume >= 1.25x avg20 (O2), ATR14 <= 16%.
 * - Sizing: Risk Parity 3.5% Long / 3.0% Short, SL = clamp(2.0 * ATR14, 6%, 14%),
 *   slot notional cap 45%, max portfolio exposure 1.20x.
 * - Exit: Chandelier ATR trailing stop (ext +/- 2.5 * ATR14 once unrealized >= +5%),
 *   immediate regime close on trend flip, 24h cooldown, locked-winner (>= +1%) breaker exemption.
 */

export type TurtleSide = 'LONG' | 'SHORT';
export type DailyKlineBar = [number, string, string, string, string, string?, number?, string?, ...unknown[]];

export const DONCHIAN_LOOKBACK_DAYS = 15;
export const TREND_EMA_FAST = 20;
export const TREND_EMA_SLOW = 50;
export const VOLUME_LOOKBACK_DAYS = 20;
export const VOLUME_CONFIRM_RATIO = 1.25;
export const TURTLE_MAX_ATR_PCT = 0.16;

export const TURTLE_SL_ATR_MULT = 2.0;
export const TURTLE_SL_MIN_PCT = 0.06;
export const TURTLE_SL_MAX_PCT = 0.14;
export const CHANDELIER_ATR_MULT = 2.5;
export const CHANDELIER_ACTIVATION_PCT = 0.05;
export const PARTIAL_TP_TRIGGER_PCT = 0.18;
export const PARTIAL_TP_CLOSE_FRAC = 0.50;
export const PARTIAL_TP_RESIDUAL_LOCK_PCT = 0.012; // >= +1.2% floor guarantees >= +1% lock even after tick rounding

export const TURTLE_LONG_SLOTS = 3;
export const TURTLE_SHORT_SLOTS = 2;
export const TURTLE_LONG_RISK_PCT = 0.035;
export const TURTLE_SHORT_RISK_PCT = 0.030;
export const TURTLE_MAX_SLOT_CAP_PCT = 0.45;
export const TURTLE_MAX_TOTAL_EXPOSURE_PCT = 1.20;

export const BTC_CRASH_LONG_BLOCK_PCT = -0.04;
export const BTC_SQUEEZE_SHORT_BLOCK_PCT = 0.04;
export const TURTLE_FALLING_KNIFE_PCT = -0.15;
export const TURTLE_COOLDOWN_MS = 24 * 3_600_000;
export const TURTLE_CHECK_HOURS = 4;
export const LOCKED_WINNER_MIN_PROFIT_PCT = 0.01;
export const MIN_DAILY_BARS_FOR_TURTLE = 55;

export interface TurtleIndicators {
  price: number;
  hi15: number;
  lo15: number;
  ema20: number;
  ema50: number;
  atr14Pct: number;
  mom15Return: number;
  intradayRet: number;
  rolling24hRet: number;
  avg20QuoteVol: number;
  current24hQuoteVol: number;
  volRatio: number;
}

export interface TurtleDualRegime {
  mode: 'bull_trend' | 'bear_trend' | 'neutral_cash' | 'signal_unavailable';
  btcPrice: number;
  btcEma20: number;
  btcEma50: number;
  btc1dReturn: number;
  longSlots: number;
  shortSlots: number;
  longBlocked: boolean;
  shortBlocked: boolean;
  signalAvailable: boolean;
}

export interface TurtleCandidate {
  symbol: string;
  side: TurtleSide;
  score: number;
  atr14Pct: number;
  slPct: number;
  mom15Return: number;
  volRatio: number;
  price: number;
}

export type ChandelierTier = 'initial' | 'chandelier' | 'breakeven' | 'lock';

function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const text = step.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : text.length - dot - 1;
}

export function floorPriceToTickSize(price: number, tickSize: number): number {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(tickSize) || tickSize <= 0) return price;
  const decimals = stepDecimals(tickSize);
  const floored = Math.floor(price / tickSize + 1e-9) * tickSize;
  return Number(floored.toFixed(decimals));
}

export function ceilPriceToTickSize(price: number, tickSize: number): number {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(tickSize) || tickSize <= 0) return price;
  const decimals = stepDecimals(tickSize);
  const ceiled = Math.ceil(price / tickSize - 1e-9) * tickSize;
  return Number(ceiled.toFixed(decimals));
}

export function computeEmaSeries(values: readonly number[], span: number): number[] {
  if (values.length === 0) return [];
  const k = 2.0 / (span + 1.0);
  const out = new Array<number>(values.length);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1.0 - k);
    out[i] = ema;
  }
  return out;
}

/**
 * Computes Turtle15 indicators cleanly without look-ahead:
 * - Donchian hi15/lo15 uses strictly the prior 15 COMPLETED daily bars.
 * - avg20QuoteVol uses strictly the prior 20 COMPLETED daily bars.
 * - EMA20/EMA50 and 15d return use prior completed closes updated through latest price.
 * - O2 volRatio compares rolling 24h quote volume (or latest completed daily vol) against avg20QuoteVol.
 */
export function computeTurtleIndicators(
  candles: readonly DailyKlineBar[],
  opts?: {
    livePrice?: number;
    rolling24hQuoteVol?: number;
    rolling24hRet?: number;
    nowMs?: number;
  }
): TurtleIndicators | null {
  if (!candles || candles.length < MIN_DAILY_BARS_FOR_TURTLE) return null;

  const nowMs = opts?.nowMs ?? Date.now();
  const todayMidnight = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const lastBar = candles[candles.length - 1];
  const hasFormingToday = lastBar[0] >= todayMidnight;

  // Completed bars strictly prior to today's forming candle (or all bars if at exact roll/pre-roll)
  const completedEnd = hasFormingToday ? candles.length - 1 : candles.length;
  if (completedEnd < Math.max(TREND_EMA_SLOW, DONCHIAN_LOOKBACK_DAYS + 1, VOLUME_LOOKBACK_DAYS)) return null;

  const formingOpen = hasFormingToday ? parseFloat(lastBar[1]) : parseFloat(candles[completedEnd - 1][1]);
  const lastClose = parseFloat(lastBar[4]);
  const price = opts?.livePrice && Number.isFinite(opts.livePrice) && opts.livePrice > 0
    ? opts.livePrice
    : lastClose;
  if (!Number.isFinite(price) || price <= 0) return null;

  // Strictly prior 15 completed daily bars for Donchian Hi/Lo
  const donchStart = Math.max(0, completedEnd - DONCHIAN_LOOKBACK_DAYS);
  let hi15 = -Infinity;
  let lo15 = Infinity;
  for (let i = donchStart; i < completedEnd; i++) {
    const h = parseFloat(candles[i][2]);
    const l = parseFloat(candles[i][3]);
    if (Number.isFinite(h) && h > hi15) hi15 = h;
    if (Number.isFinite(l) && l < lo15) lo15 = l;
  }
  if (!Number.isFinite(hi15) || !Number.isFinite(lo15) || hi15 <= 0 || lo15 <= 0) return null;

  // Strictly prior 20 completed daily bars for Avg20 Quote Volume (decoupled from Donchian15)
  const volStart = Math.max(0, completedEnd - VOLUME_LOOKBACK_DAYS);
  let volSum = 0;
  let volCount = 0;
  for (let i = volStart; i < completedEnd; i++) {
    const rawQv = candles[i][7];
    const qv = rawQv !== undefined ? parseFloat(String(rawQv)) : NaN;
    if (Number.isFinite(qv) && qv > 0) {
      volSum += qv;
      volCount++;
    }
  }

  // EMA20 & EMA50 over completed daily closes, then stepped once to live price
  const completedCloses: number[] = [];
  for (let i = 0; i < completedEnd; i++) {
    const c = parseFloat(candles[i][4]);
    if (Number.isFinite(c) && c > 0) completedCloses.push(c);
  }
  if (completedCloses.length < TREND_EMA_SLOW) return null;
  const ema20Series = computeEmaSeries(completedCloses, TREND_EMA_FAST);
  const ema50Series = computeEmaSeries(completedCloses, TREND_EMA_SLOW);
  const k20 = 2.0 / (TREND_EMA_FAST + 1.0);
  const k50 = 2.0 / (TREND_EMA_SLOW + 1.0);
  const hasLiveRollStep =
    hasFormingToday ||
    (opts?.livePrice !== undefined &&
      Number.isFinite(opts.livePrice) &&
      opts.livePrice > 0 &&
      nowMs >= lastBar[0] + 86_400_000);
  const ema20 = hasLiveRollStep ? price * k20 + ema20Series[ema20Series.length - 1] * (1.0 - k20) : ema20Series[ema20Series.length - 1];
  const ema50 = hasLiveRollStep ? price * k50 + ema50Series[ema50Series.length - 1] * (1.0 - k50) : ema50Series[ema50Series.length - 1];

  // ATR14% over last 14 completed bars
  const atrStart = Math.max(1, completedEnd - 14);
  const trs: number[] = [];
  for (let i = atrStart; i < completedEnd; i++) {
    const h = parseFloat(candles[i][2]);
    const l = parseFloat(candles[i][3]);
    const pc = parseFloat(candles[i - 1][4]);
    if (Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(pc) && pc > 0) {
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)) / pc);
    }
  }
  const atr14Pct = trs.length > 0 ? trs.reduce((a, b) => a + b, 0) / trs.length : 0.05;

  // 15-day momentum vs close 15 completed bars back
  const base15Idx = Math.max(0, completedEnd - DONCHIAN_LOOKBACK_DAYS);
  const base15Close = parseFloat(candles[base15Idx][4]);
  const mom15Return = Number.isFinite(base15Close) && base15Close > 0 ? (price - base15Close) / base15Close : 0;

  const intradayRet = Number.isFinite(formingOpen) && formingOpen > 0 ? (price - formingOpen) / formingOpen : 0;
  const prevClose = parseFloat(candles[completedEnd - 1][4]);
  const dailyStepRet = Number.isFinite(prevClose) && prevClose > 0 ? (price - prevClose) / prevClose : intradayRet;
  const rolling24hRet = opts?.rolling24hRet !== undefined && Number.isFinite(opts.rolling24hRet)
    ? opts.rolling24hRet
    : dailyStepRet;

  const avg20QuoteVol = volCount > 0 ? volSum / volCount : 0;
  const lastCompletedQvRaw = candles[completedEnd - 1][7];
  const lastCompletedQv = lastCompletedQvRaw !== undefined ? parseFloat(String(lastCompletedQvRaw)) : 0;
  const current24hQuoteVol = opts?.rolling24hQuoteVol !== undefined && Number.isFinite(opts.rolling24hQuoteVol) && opts.rolling24hQuoteVol > 0
    ? opts.rolling24hQuoteVol
    : (Number.isFinite(lastCompletedQv) ? lastCompletedQv : 0);
  // If historical bars lacked quoteVolume field (e.g. unit-test fixtures), stay permissive (= 1.25) only when avg20QuoteVol is 0
  const volRatio = avg20QuoteVol > 0 ? current24hQuoteVol / avg20QuoteVol : VOLUME_CONFIRM_RATIO;

  return {
    price,
    hi15,
    lo15,
    ema20,
    ema50,
    atr14Pct,
    mom15Return,
    intradayRet,
    rolling24hRet,
    avg20QuoteVol,
    current24hQuoteVol,
    volRatio,
  };
}

export function resolveTurtleDualRegime(input: {
  btcPrice: number;
  btcEma20: number;
  btcEma50: number;
  btc1dReturn: number;
  btcSqueezeReturn?: number;
  signalAvailable?: boolean;
}): TurtleDualRegime {
  const available = input.signalAvailable !== false && input.btcPrice > 0 && input.btcEma50 > 0;
  if (!available) {
    return {
      mode: 'signal_unavailable',
      btcPrice: input.btcPrice || 0,
      btcEma20: input.btcEma20 || 0,
      btcEma50: input.btcEma50 || 0,
      btc1dReturn: input.btc1dReturn || 0,
      longSlots: 0,
      shortSlots: 0,
      longBlocked: true,
      shortBlocked: true,
      signalAvailable: false,
    };
  }

  const longSlots = input.btcPrice > input.btcEma50 ? TURTLE_LONG_SLOTS : 0;
  const shortSlots = input.btcPrice < input.btcEma50 && input.btcEma20 < input.btcEma50 ? TURTLE_SHORT_SLOTS : 0;
  const longBlocked = input.btc1dReturn <= BTC_CRASH_LONG_BLOCK_PCT;
  const squeezeRet = input.btcSqueezeReturn ?? input.btc1dReturn;
  const shortBlocked = squeezeRet >= BTC_SQUEEZE_SHORT_BLOCK_PCT;

  const mode: TurtleDualRegime['mode'] = longSlots > 0
    ? 'bull_trend'
    : shortSlots > 0
    ? 'bear_trend'
    : 'neutral_cash';

  return {
    mode,
    btcPrice: input.btcPrice,
    btcEma20: input.btcEma20,
    btcEma50: input.btcEma50,
    btc1dReturn: input.btc1dReturn,
    longSlots,
    shortSlots,
    longBlocked,
    shortBlocked,
    signalAvailable: true,
  };
}

export function computeTurtleInitialSlPct(atr14Pct: number): number {
  const atr = Number.isFinite(atr14Pct) && atr14Pct > 0 ? atr14Pct : 0.05;
  return Math.max(TURTLE_SL_MIN_PCT, Math.min(TURTLE_SL_MAX_PCT, TURTLE_SL_ATR_MULT * atr));
}

export function evaluateTurtleBreakoutCandidate(
  symbol: string,
  ind: TurtleIndicators,
  side: TurtleSide
): TurtleCandidate | null {
  if (ind.atr14Pct > TURTLE_MAX_ATR_PCT) return null;
  if (ind.volRatio < VOLUME_CONFIRM_RATIO) return null;

  const slPct = computeTurtleInitialSlPct(ind.atr14Pct);
  const denom = Math.max(0.03, ind.atr14Pct);

  if (side === 'LONG') {
    if (ind.rolling24hRet <= TURTLE_FALLING_KNIFE_PCT || ind.intradayRet <= TURTLE_FALLING_KNIFE_PCT) {
      return null;
    }
    if (ind.price <= ind.hi15) return null;
    if (!(ind.price > ind.ema20 && ind.ema20 > ind.ema50)) return null;
    return {
      symbol,
      side: 'LONG',
      score: ind.mom15Return / denom,
      atr14Pct: ind.atr14Pct,
      slPct,
      mom15Return: ind.mom15Return,
      volRatio: ind.volRatio,
      price: ind.price,
    };
  }

  // SHORT
  if (ind.rolling24hRet >= -TURTLE_FALLING_KNIFE_PCT || ind.intradayRet >= -TURTLE_FALLING_KNIFE_PCT) {
    return null;
  }
  if (ind.price >= ind.lo15) return null;
  if (!(ind.price < ind.ema20 && ind.ema20 < ind.ema50)) return null;
  return {
    symbol,
    side: 'SHORT',
    score: -ind.mom15Return / denom,
    atr14Pct: ind.atr14Pct,
    slPct,
    mom15Return: ind.mom15Return,
    volRatio: ind.volRatio,
    price: ind.price,
  };
}

export function computeRiskParityOrderUsd(input: {
  accountEquity: number;
  side: TurtleSide;
  slPct: number;
  activeNotionalUsd: number;
  minNotional: number;
  maxEffectiveExposureUsd: number;
}): { allocUsd: number; skipReason?: string } {
  if (input.accountEquity <= 0) return { allocUsd: 0, skipReason: 'non_positive_equity' };

  const riskPct = input.side === 'LONG' ? TURTLE_LONG_RISK_PCT : TURTLE_SHORT_RISK_PCT;
  const slDist = Math.max(TURTLE_SL_MIN_PCT, input.slPct);
  const rawRiskNotional = (input.accountEquity * riskPct) / slDist;
  const slotCapUsd = input.accountEquity * TURTLE_MAX_SLOT_CAP_PCT;
  const strategyMaxUsd = input.accountEquity * TURTLE_MAX_TOTAL_EXPOSURE_PCT;
  const effectiveMaxUsd = Math.min(strategyMaxUsd, input.maxEffectiveExposureUsd);
  const headroomUsd = Math.max(0, effectiveMaxUsd - input.activeNotionalUsd);

  const allocUsd = Number(Math.min(rawRiskNotional, slotCapUsd, headroomUsd).toFixed(2));
  if (allocUsd < input.minNotional) {
    return {
      allocUsd: 0,
      skipReason: `alloc $${allocUsd.toFixed(2)} < minNotional $${input.minNotional.toFixed(2)}`,
    };
  }
  return { allocUsd };
}

export interface PartialTakeProfitPlan {
  shouldExecute: boolean;
  reason?: string;
  currentRet: number;
  closeAbsQty: number;
  residualAbsQty: number;
  residualSignedQty: number;
  closeSide: 'BUY' | 'SELL';
  estimatedRealizedPnlUsd: number;
}

/**
 * Evaluates whether an open Turtle position qualifies for a one-time 50% Partial TP at >= +18%.
 * Enforces exchange stepSize, minQty, and minNotional (+2% buffer) on BOTH closed and residual slices
 * so partial closes never fail or leave un-tradable sub-minNotional dust.
 */
export function computePartialTakeProfitPlan(input: {
  side: TurtleSide;
  signedQty: number;
  entryPrice: number;
  markPrice: number;
  partialTpDone?: boolean;
  stepSize: number;
  minQty?: number;
  minNotional?: number;
}): PartialTakeProfitPlan {
  const noop = (reason: string, currentRet = 0): PartialTakeProfitPlan => ({
    shouldExecute: false,
    reason,
    currentRet,
    closeAbsQty: 0,
    residualAbsQty: Math.abs(input.signedQty),
    residualSignedQty: input.signedQty,
    closeSide: input.signedQty >= 0 ? 'SELL' : 'BUY',
    estimatedRealizedPnlUsd: 0,
  });

  if (input.partialTpDone) return noop('already_executed');
  const absQty = Math.abs(input.signedQty);
  if (
    absQty <= 0 ||
    !Number.isFinite(input.entryPrice) ||
    input.entryPrice <= 0 ||
    !Number.isFinite(input.markPrice) ||
    input.markPrice <= 0
  ) {
    return noop('invalid_position');
  }

  const currentRet =
    input.side === 'LONG'
      ? (input.markPrice - input.entryPrice) / input.entryPrice
      : (input.entryPrice - input.markPrice) / input.entryPrice;

  if (!Number.isFinite(currentRet) || currentRet < PARTIAL_TP_TRIGGER_PCT) {
    return noop('below_trigger', Number.isFinite(currentRet) ? currentRet : 0);
  }

  const step = Number.isFinite(input.stepSize) && input.stepSize > 0 ? input.stepSize : 0.001;
  const decimals = stepDecimals(step);
  const closeAbsQty = Number((Math.floor((absQty * PARTIAL_TP_CLOSE_FRAC) / step + 1e-9) * step).toFixed(decimals));
  const residualAbsQty = Number((absQty - closeAbsQty).toFixed(decimals));
  const minQty = Number.isFinite(input.minQty) && (input.minQty ?? 0) > 0 ? (input.minQty as number) : step;
  const minNotional = Number.isFinite(input.minNotional) && (input.minNotional ?? 0) > 0 ? (input.minNotional as number) : 5.0;
  const guardedNotional = minNotional * 1.02;

  if (closeAbsQty < minQty || residualAbsQty < minQty) {
    return noop('below_min_qty', currentRet);
  }
  if (closeAbsQty * input.markPrice < guardedNotional || residualAbsQty * input.markPrice < guardedNotional) {
    return noop('below_min_notional', currentRet);
  }

  const dir = input.side === 'LONG' ? 1 : -1;
  const estimatedRealizedPnlUsd = (input.markPrice - input.entryPrice) * closeAbsQty * dir;
  return {
    shouldExecute: true,
    currentRet,
    closeAbsQty,
    residualAbsQty,
    residualSignedQty: input.side === 'LONG' ? residualAbsQty : -residualAbsQty,
    closeSide: input.side === 'LONG' ? 'SELL' : 'BUY',
    estimatedRealizedPnlUsd,
  };
}

export function computeChandelierStop(input: {
  side: TurtleSide;
  entryPrice: number;
  extremePrice: number;
  currentSl: number;
  maxRet: number;
  atr14Pct: number;
  tickSize?: number;
  partialTpDone?: boolean;
}): { targetSl: number; tier: ChandelierTier; shouldUpdate: boolean } {
  const tickSize = input.tickSize ?? 0;
  if (input.maxRet < CHANDELIER_ACTIVATION_PCT && !input.partialTpDone) {
    return { targetSl: input.currentSl, tier: 'initial', shouldUpdate: false };
  }

  const atr = Number.isFinite(input.atr14Pct) && input.atr14Pct > 0 ? input.atr14Pct : 0.05;
  if (input.side === 'LONG') {
    const rawCandidate = input.extremePrice * Math.max(0.01, 1.0 - CHANDELIER_ATR_MULT * atr);
    const minResidualLock = input.partialTpDone
      ? input.entryPrice * (1.0 + PARTIAL_TP_RESIDUAL_LOCK_PCT)
      : 0;
    const aligned = floorPriceToTickSize(Math.max(rawCandidate, minResidualLock), tickSize);
    const targetSl = aligned > input.currentSl ? aligned : input.currentSl;
    const shouldUpdate = targetSl > input.currentSl * 1.0005;
    const tier: ChandelierTier =
      targetSl >= input.entryPrice * (1.0 + LOCKED_WINNER_MIN_PROFIT_PCT)
        ? 'lock'
        : targetSl >= input.entryPrice
        ? 'breakeven'
        : 'chandelier';
    return { targetSl, tier, shouldUpdate };
  }

  // SHORT: extremePrice is lowest mark seen; stop trails ABOVE extremePrice
  const rawCandidate = input.extremePrice * (1.0 + CHANDELIER_ATR_MULT * atr);
  const maxResidualLock = input.partialTpDone
    ? input.entryPrice * (1.0 - PARTIAL_TP_RESIDUAL_LOCK_PCT)
    : Infinity;
  const aligned = ceilPriceToTickSize(Math.min(rawCandidate, maxResidualLock), tickSize);
  const targetSl = input.currentSl > 0 && aligned < input.currentSl ? aligned : (input.currentSl <= 0 ? aligned : input.currentSl);
  const shouldUpdate = targetSl < input.currentSl * 0.9995;
  const tier: ChandelierTier =
    targetSl <= input.entryPrice * (1.0 - LOCKED_WINNER_MIN_PROFIT_PCT)
      ? 'lock'
      : targetSl <= input.entryPrice
      ? 'breakeven'
      : 'chandelier';
  return { targetSl, tier, shouldUpdate };
}

export function isPositionLockedWinner(side: TurtleSide, entryPrice: number, slPrice: number): boolean {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(slPrice) || slPrice <= 0) {
    return false;
  }
  return side === 'LONG'
    ? slPrice >= entryPrice * (1.0 + LOCKED_WINNER_MIN_PROFIT_PCT)
    : slPrice <= entryPrice * (1.0 - LOCKED_WINNER_MIN_PROFIT_PCT);
}

/**
 * v2.2.0 execution mode (2026-12-17 research): 'daily_close' = entries, regime exits and chandelier trail are all
 * evaluated once per day on the just-closed UTC daily candle, and the 50% partial TP is disabled.
 * 'intraday4h' = legacy v2.1.1 behaviour (4h live-price breakout entries, 3s live trail, partial TP @ +18%).
 * Rollback without a code change: set env TURTLE_EXECUTION_MODE=intraday4h and restart the worker.
 */
export type TurtleExecutionMode = 'daily_close' | 'intraday4h';
/** Wait this long after 00:00 UTC so the previous daily candle is final on Binance before acting on it. */
export const TURTLE_DAILY_CLOSE_SETTLE_MS = 60_000;
const DAY_MS = 86_400_000;

export function resolveTurtleExecutionMode(raw: string | undefined = process.env.TURTLE_EXECUTION_MODE): TurtleExecutionMode {
  return raw === 'intraday4h' ? 'intraday4h' : 'daily_close';
}

export function isPartialTpEnabled(mode: TurtleExecutionMode): boolean {
  return mode === 'intraday4h';
}

/** 'YYYY-MM-DD' of the last fully closed UTC daily candle, or null while inside the settle window after midnight. */
export function getLastClosedDayKeyUtc(nowMs = Date.now()): string | null {
  const midnight = Math.floor(nowMs / DAY_MS) * DAY_MS;
  if (nowMs - midnight < TURTLE_DAILY_CLOSE_SETTLE_MS) return null;
  return new Date(midnight - DAY_MS).toISOString().slice(0, 10);
}

export function isDailyScanKey(key: string | undefined | null): boolean {
  return typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key);
}

/** Daily candles strictly before today's forming bar; null unless the last one is yesterday's (fresh, closed) bar. */
export function getClosedDailyCandles(candles: readonly DailyKlineBar[] | null | undefined, nowMs = Date.now()): DailyKlineBar[] | null {
  if (!candles || candles.length === 0) return null;
  const todayMidnight = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const closed = candles.filter((b) => b[0] < todayMidnight);
  if (closed.length === 0 || closed[closed.length - 1][0] !== todayMidnight - DAY_MS) return null;
  return closed;
}

/**
 * Daily-close Turtle indicators (matches the research engine's daily-close entry): price = yesterday's close,
 * Donchian/avg-volume over the 15/20 bars before it, EMAs stepped with that close, volRatio = that day's quote volume
 * / avg20, knife filters use close-vs-open and close-vs-previous-close of that day.
 */
export function computeTurtleDailyCloseIndicators(candles: readonly DailyKlineBar[] | null | undefined, nowMs = Date.now()): TurtleIndicators | null {
  const closed = getClosedDailyCandles(candles, nowMs);
  if (!closed) return null;
  const last = closed[closed.length - 1];
  const qv = last[7] !== undefined ? parseFloat(String(last[7])) : NaN;
  return computeTurtleIndicators(closed, {
    rolling24hQuoteVol: Number.isFinite(qv) && qv > 0 ? qv : undefined,
    nowMs: last[0] + 1,
  });
}

export function getCurrent4hBucketUtc(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const day = d.toISOString().slice(0, 10);
  const bucketHour = Math.floor(d.getUTCHours() / TURTLE_CHECK_HOURS) * TURTLE_CHECK_HOURS;
  return `${day}T${String(bucketHour).padStart(2, '0')}`;
}
