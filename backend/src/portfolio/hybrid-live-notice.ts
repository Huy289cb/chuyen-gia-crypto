import axios from 'axios';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { isTelegramEnabled, telegramConfig } from '../config/telegram';
import { createLiveTelegramSender } from './live-telegram-transport';
import type { HybridLiveState } from './hybrid-worker';
import { resolveTurtleExecutionMode } from './turtle-dual-strategy';
import { handleHybridAgyCommand } from '../services/telegram/agy-chat.service';
import { downloadTelegramPhoto } from '../services/telegram/telegram-client';

export const OFFICIAL_RELEASE_VERSION = 'v2.2.0';
const isDailyCloseMode = (): boolean => resolveTurtleExecutionMode() === 'daily_close';

const agent = new https.Agent({ family: 4, keepAlive: true });

export interface HybridNoticePosition {
  symbol: string;
  qty: number;
  unrlPnl: number;
  slPrice: number;
}

const coin = (symbol: string): string => (symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol);
const px = (value: number): string => value.toFixed(8).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',');
const usd = (value: number, signed = false): string => {
  const sign = value < 0 ? '-' : signed && value > 0 ? '+' : '';
  return `${sign}${Math.abs(value).toFixed(2).replace('.', ',')} USDT`;
};
const qtyText = (value: number): string => String(Math.abs(value)).replace('.', ',');
const sideLabel = (qty: number): string => (qty >= 0 ? 'MUA (LONG)' : 'BÁN (SHORT)');

/** One snapshot of the book the hybrid worker is already watching. */
export function formatHybridBookNotice(input: {
  positions: HybridNoticePosition[];
  equity: number;
  dayPnl: number;
  dailyLossLimitUsd?: number;
}): string {
  const limitUsd = input.dailyLossLimitUsd && input.dailyLossLimitUsd > 0 ? input.dailyLossLimitUsd : 12;
  const limitStr = Number.isInteger(limitUsd) ? String(limitUsd) : limitUsd.toFixed(2).replace('.', ',');
  const lines = [`📊 DANH MỤC TURTLE DUAL L/S ${OFFICIAL_RELEASE_VERSION}`];
  const positions = [...input.positions].sort((a, b) => a.symbol.localeCompare(b.symbol));
  if (!positions.length) lines.push('Không còn vị thế.');
  for (const position of positions) {
    const state = position.unrlPnl > 0 ? 'đang lãi' : position.unrlPnl < 0 ? 'đang lỗ' : 'đang hòa vốn';
    lines.push(`${position.qty >= 0 ? 'MUA' : 'BÁN'} ${qtyText(position.qty)} ${coin(position.symbol)}: ${state} ${usd(position.unrlPnl, true)}. Dừng lỗ ${px(position.slPrice)}.`);
  }
  lines.push(`Vốn ${usd(input.equity)}. Lãi/lỗ ngày ${usd(input.dayPnl, true)}. Trần lỗ ${limitStr} USDT/ngày.`);
  lines.push('Lãi/lỗ lệnh mở theo giá mark, chưa tính phí.');
  return lines.join('\n');
}

export function formatHybridPositionClosedNotice(input: {
  symbol: string;
  qty: number;
  entryPrice: number;
  exitPrice?: number;
  pnl?: number;
  reason: 'STOP_LOSS' | 'CHANDELIER' | 'REGIME_ALIGN' | 'RISK_REDUCTION' | 'BREAKEVEN' | 'LOCK_PROFIT' | 'MANUAL_OR_VENUE_STOP' | 'EVENT_SHIELD';
}): string {
  const reasonText =
    input.reason === 'LOCK_PROFIT'
      ? '🔒 Chandelier khóa lãi (>= +1%)'
      : input.reason === 'BREAKEVEN'
      ? '🛡️ Chandelier bảo vệ hòa vốn'
      : input.reason === 'CHANDELIER'
      ? '📐 Chandelier Trail 2,5x ATR'
      : input.reason === 'REGIME_ALIGN'
      ? '🧭 Đóng theo đảo pha BTC EMA50'
      : input.reason === 'RISK_REDUCTION'
      ? '🛡️ Dừng lỗ giảm rủi ro (-4.0%)'
      : input.reason === 'EVENT_SHIELD'
      ? '🚨 Event Shield bảo vệ'
      : '🛑 Dừng lỗ ban đầu (2.0x ATR)';

  const lines = [
    `🔔 [ĐÓNG VỊ THẾ ${input.qty >= 0 ? 'LONG' : 'SHORT'}] ${coin(input.symbol)}`,
    `• Lý do đóng: ${reasonText}`,
    `• Chiều & KL: ${sideLabel(input.qty)} ${qtyText(input.qty)} ${coin(input.symbol)}`,
    `• Giá vào lệnh: ${px(input.entryPrice)}`,
  ];
  if (input.exitPrice !== undefined && input.exitPrice > 0) {
    lines.push(`• Giá đóng ước tính: ${px(input.exitPrice)}`);
  }
  if (input.pnl !== undefined) {
    lines.push(`• Lãi/lỗ ròng: ${usd(input.pnl, true)}`);
  }
  lines.push(`• Đã kích hoạt Cooldown 24h và dọn sạch lệnh SL chờ.`);
  return lines.join('\n');
}

export function formatHybridStopNotice(input: { symbol: string; mark: number; slPrice: number; sent: boolean; qty?: number }): string {
  return [
    `⚠ DỪNG LỖ ${coin(input.symbol)}${input.qty !== undefined ? ` (${input.qty >= 0 ? 'LONG' : 'SHORT'})` : ''}`,
    `Giá ${px(input.mark)} đã chạm dừng lỗ (${px(input.slPrice)}).`,
    input.sent ? 'Đã gửi lệnh đóng.' : 'Gửi lệnh đóng thất bại. Worker sẽ thử lại.',
  ].join('\n');
}

export function formatHybridRatchetNotice(input: {
  symbol: string;
  side?: 'LONG' | 'SHORT';
  tier: 'risk_reduction' | 'breakeven' | 'chandelier' | 'lock1' | 'lock2' | 'lock3' | 'lock';
  entryPrice: number;
  newSlPrice: number;
  maxReturnPct: number;
}): string {
  let tierTitle = '📐 CHANDELIER TRAIL (2,5x ATR)';
  if (input.tier === 'risk_reduction') {
    tierTitle = '🛡️ GIẢM RỦI RO (-4,0%)';
  } else if (input.tier === 'breakeven') {
    tierTitle = '🛡️ HÒA VỐN AN TOÀN';
  } else if (input.tier === 'lock1') {
    tierTitle = '🔒 KHÓA LÃI NẤC 1 (+3,5%)';
  } else if (input.tier === 'lock2') {
    tierTitle = '🔒 KHÓA LÃI NẤC 2 (+6,0%)';
  } else if (input.tier === 'lock3' || input.tier === 'lock') {
    tierTitle = '🔒 CHANDELIER KHÓA LÃI (>= +1,0%)';
  }
  const sideTag = input.side ? ` (${input.side})` : '';
  return [
    `🛡️ BẢO VỆ XU HƯỚNG: ${tierTitle} cho ${coin(input.symbol)}${sideTag}`,
    `• Giá vào: ${px(input.entryPrice)}`,
    `• Đỉnh lãi quan sát: +${input.maxReturnPct.toFixed(1)}%`,
    `• Dừng lỗ mới: ${px(input.newSlPrice)} (Đã cập nhật STOP_MARKET sàn Binance)`,
  ].join('\n');
}

export function formatHybridBreakerNotice(
  dayPnl: number,
  sent: boolean,
  limitUsd = 12.0,
  preservedLockedSymbols: string[] = []
): string {
  const lines = [
    '🚨 CẦU CHÌ NGÀY (-12%)',
    `Lãi/lỗ ngày ${usd(dayPnl, true)}, chạm trần ${usd(limitUsd)}.`,
    sent ? 'Đã gửi lệnh đóng các vị thế chưa khóa lãi.' : 'Gửi lệnh đóng thất bại. Worker sẽ thử lại.',
  ];
  if (preservedLockedSymbols.length > 0) {
    lines.push(`🔒 Miễn trừ giữ lại lệnh đang khóa lãi >= +1%: ${preservedLockedSymbols.map(coin).join(', ')}`);
  }
  return lines.join('\n');
}

export function formatHybridRebalanceNotice(input: {
  closed: string[];
  opened: Array<{ symbol: string; side?: 'LONG' | 'SHORT'; qty: number; entryPrice: number; slPrice?: number }>;
  nextRebalanceDate?: string;
  scanBucket?: string;
  regimeLabel?: string;
}): string {
  const lines = [`🔄 QUÉT BREAKOUT ${isDailyCloseMode() ? 'ĐÓNG NẾN NGÀY' : '@4H'} — TURTLE15 DUAL L/S (${OFFICIAL_RELEASE_VERSION})`];
  if (input.regimeLabel) {
    lines.push(`• Chế độ BTC: ${input.regimeLabel}`);
  }
  if (input.closed.length) {
    lines.push(`• Đóng ngược pha chế độ: ${input.closed.map(coin).join(', ')}`);
  }
  if (input.opened.length) {
    for (const p of input.opened) {
      const action = p.side === 'SHORT' || p.qty < 0 ? 'BÁN SHORT' : 'MUA LONG';
      const slInfo = p.slPrice && p.slPrice > 0 ? ` | SL: ${px(p.slPrice)}` : '';
      lines.push(`• Mở mới: ${action} ${qtyText(p.qty)} ${coin(p.symbol)} @ ${px(p.entryPrice)}${slInfo}`);
    }
  } else if (!input.closed.length) {
    lines.push('• Giữ nguyên vị thế hiện tại.');
  }
  if (input.scanBucket) {
    lines.push(
      isDailyCloseMode()
        ? `• Nến ngày đã đóng: ${input.scanBucket} UTC (quét tiếp sau 00:01 UTC ngày mai)`
        : `• Khung quét: ${input.scanBucket} UTC (Chu kỳ 4h kế tiếp)`
    );
  } else if (input.nextRebalanceDate) {
    lines.push(`• Mốc kế tiếp: ${input.nextRebalanceDate}`);
  }
  return lines.join('\n');
}

export function formatHybridTpNotice(input: { symbol: string; qty: number; exitPrice: number; pnl: number }): string {
  return [
    `🎯 CHỐT LỜI ${coin(input.symbol)}`,
    `Đã đóng ${qtyText(input.qty)} ${coin(input.symbol)} @ ${px(input.exitPrice)}.`,
    `Lợi nhuận chốt: +${usd(input.pnl)}.`,
  ].join('\n');
}

export function formatHybridPartialTpNotice(input: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  closedQty: number;
  residualQty: number;
  entryPrice: number;
  markPrice: number;
  returnPct: number;
  realizedPnlUsd: number;
  residualSlPrice: number;
}): string {
  const dirLabel = input.side === 'LONG' ? 'LONG' : 'SHORT';
  return [
    `💰 CHỐT LỜI TỪNG PHẦN 50% (+18%+) — ${coin(input.symbol)} (${dirLabel})`,
    `• Đã chốt: ${qtyText(input.closedQty)} ${coin(input.symbol)} @ ${px(input.markPrice)} (+${input.returnPct.toFixed(1)}%)`,
    `• Tiền lãi ước tính: ${usd(input.realizedPnlUsd, true)}`,
    `• Giữ lại: ${qtyText(input.residualQty)} ${coin(input.symbol)} gồng Chandelier 2.5x ATR (SL khóa lãi >= +1%: ${px(input.residualSlPrice)})`,
  ].join('\n');
}

export function formatHybridCashFlowNotice(input: {
  type: 'DEPOSIT' | 'WITHDRAWAL';
  amount: number;
  tranId: string;
  cumulativeDeposits: number;
  strategyNetPnl: number;
  strategyRoiPct: number;
  accountEquity: number;
}): string {
  const isDeposit = input.type === 'DEPOSIT';
  return [
    `${isDeposit ? '📥 [TỰ ĐỘNG PHÁT HIỆN TIỀN NẠP]' : '📤 [TỰ ĐỘNG PHÁT HIỆN TIỀN RÚT]'} (BINANCE)`,
    `• Số tiền: ${isDeposit ? '+' : '-'}${usd(input.amount)}`,
    `• Mã giao dịch sàn: #${input.tranId}`,
    `• Vốn sàn sau biến động: ${usd(input.accountEquity)}`,
    `• Tổng tiền nạp tích lũy: ${usd(input.cumulativeDeposits)} (Đã phân lập vào vốn cơ sở)`,
    `• Lãi ròng do bot tự đánh: ${usd(input.strategyNetPnl, true)} (${input.strategyRoiPct >= 0 ? '+' : ''}${input.strategyRoiPct.toFixed(2)}%)`,
    '• Hệ thống tự động cân bằng cầu chì ngày và bảo toàn công thức PnL!',
  ].join('\n');
}

export function formatHybridPruneNotice(input: {
  symbol: string;
  entryPrice: number;
  exitPrice: number;
  lossPct: number;
  pnl: number;
  daysHeld: number;
}): string {
  return [
    `✂️ CẮT TỈA COIN CHÌM XUỒNG ${OFFICIAL_RELEASE_VERSION} (TIME-DECAY PRUNING)`,
    `• Đồng coin: ${coin(input.symbol)}`,
    `• Thời gian giữ: ${input.daysHeld} ngày (không vượt nổi +3%)`,
    `• Giá vào: ${px(input.entryPrice)} ➔ Giá thoát: ${px(input.exitPrice)}`,
    `• Cắt lỗ sớm: ${input.lossPct.toFixed(2)}% (Tiết kiệm ~8% so với mức SL -12%)`,
    `• Lãi/lỗ lệnh: ${usd(input.pnl, true)}`,
    `• Slot tiền mặt đã được giải phóng ngay lập tức để đón coin mới bứt phá!`,
  ].join('\n');
}

function formatTimeIct(iso?: string): string {
  if (!iso) return 'vừa xong';
  try {
    const d = new Date(Date.parse(iso) + 7 * 3_600_000);
    return d.toISOString().slice(11, 19) + ' ICT';
  } catch {
    return 'vừa xong';
  }
}

function formatRegimeSummary(regime?: HybridLiveState['momentumRegime']): string | null {
  if (!regime) return null;
  if (regime.turtleMode === 'bull_trend') {
    const btcInfo = regime.btcPrice && regime.btcEma50 ? `BTC ${px(regime.btcPrice)} > EMA50 ${px(regime.btcEma50)}` : `BTC 1d ${regime.btc1dReturnPct.toFixed(2)}%`;
    return `🟢 Bull Trend (Tối đa ${regime.longSlots ?? regime.maxSlots} Long | ${btcInfo}${regime.longBlocked ? ' — ⛔ Long Freeze -4%' : ''})`;
  }
  if (regime.turtleMode === 'bear_trend') {
    const btcInfo = regime.btcPrice && regime.btcEma50 ? `BTC ${px(regime.btcPrice)} < EMA50 ${px(regime.btcEma50)}` : `BTC 1d ${regime.btc1dReturnPct.toFixed(2)}%`;
    return `🔴 Bear Trend (Tối đa ${regime.shortSlots ?? regime.maxSlots} Short | ${btcInfo}${regime.shortBlocked ? ' — ⛔ Short Freeze +4%' : ''})`;
  }
  if (regime.turtleMode === 'neutral_cash') {
    return `🟡 Trung tính — Giữ Tiền Mặt (0 Long / 0 Short | BTC hồi chưa vượt EMA50)`;
  }
  if (regime.turtleMode === 'signal_unavailable' || regime.mode === 'crash_freeze') {
    return `🔴 Đóng băng an toàn (BTC 1d ${regime.btc1dReturnPct.toFixed(2)}%, 0 slot)`;
  }
  const btc14 = regime.btc14dReturnPct !== null ? `${regime.btc14dReturnPct.toFixed(2)}%` : 'N/A';
  if (regime.mode === 'macro_defensive') {
    return `🟡 Phòng thủ Macro (${regime.maxSlots} slot × ${(regime.targetAllocPct * 100).toFixed(0)}%, BTC 14d ${btc14})`;
  }
  return `🟢 Bình thường (${regime.maxSlots} slot × ${(regime.targetAllocPct * 100).toFixed(0)}%, BTC 14d ${btc14})`;
}

/** Formats response for interactive Telegram commands (/status, /report, /lenh, /pnl, /help) */
export function formatHybridCommandResponse(rawCmd: string, state: HybridLiveState | null): string {
  const cmd = rawCmd.trim().replace(/^\//, '').split(/\s+/)[0]?.toLowerCase() || '';

  if (cmd === 'rose') {
    return formatRoseShadowSummary();
  }

  if (!state) {
    return '⏳ Worker đang đồng bộ dữ liệu sàn, vui lòng thử lại sau vài giây.';
  }

  const positions = Object.values(state.positions || {});
  const totalUnrl = positions.reduce((acc, p) => acc + p.unrlPnl, 0);
  const dailyLimit = state.dynamicCompounding?.dailyLossLimitUsd ?? 12;
  const regimeLine = formatRegimeSummary(state.momentumRegime);

  switch (cmd) {
    case 'status':
    case 'trangthai':
    case 'tt': {
      const ageSec = state.lastObservedAt ? Math.round((Date.now() - Date.parse(state.lastObservedAt)) / 1000) : 999;
      const isStale = ageSec > 45;
      const statusText = state.breakerLatched
        ? '🚨 CẦU CHÌ ĐÃ KÍCH HOẠT'
        : isStale
        ? `⚠️ Worker phản hồi chậm (${ageSec}s trước)`
        : isDailyCloseMode()
        ? '✅ Đang giám sát (SL sàn 24/7, quét + dời trail lúc đóng nến ngày 00:01 UTC)'
        : '✅ Đang giám sát (nhịp 3s, quét @4h)';

      const lines = [
        `🟢 WORKER TURTLE DUAL L/S ${OFFICIAL_RELEASE_VERSION} (O2+O3_R3.5%)`,
        `• Trạng thái: ${statusText}`,
        `• Vốn sàn (Equity): ${usd(state.accountEquity)}`,
        `• Khả dụng (Available): ${usd(state.availableBalance)}`,
        `• Lãi/lỗ hôm nay: ${usd(state.currentDayPnl, true)}`,
        `• Lãi/lỗ vị thế mở: ${usd(totalUnrl, true)}`,
        `• Cập nhật: ${formatTimeIct(state.lastObservedAt)}${isStale ? ` (${ageSec}s trước)` : ''}`,
        `• Cầu chì ngày: ${usd(dailyLimit)} ${state.breakerLatched ? '(ĐÃ CHẠM)' : '(An toàn · miễn trừ lệnh khóa >= +1%)'}`,
        `• Vị thế đang giữ: ${positions.length} lệnh (${positions.map((p) => `${p.qty < 0 ? 'SHORT ' : 'LONG '}${coin(p.symbol)}`).join(', ') || 'trống'})`,
      ];
      if (state.lastScanBucket4h) {
        lines.push(
          /^\d{4}-\d{2}-\d{2}$/.test(state.lastScanBucket4h)
            ? `• Phiên quét nến ngày gần nhất: đóng nến ${state.lastScanBucket4h} UTC`
            : `• Phiên quét @4h gần nhất: ${state.lastScanBucket4h} UTC`
        );
      }
      if (regimeLine) {
        lines.push(`• Chế độ thị trường: ${regimeLine}`);
      }
      return lines.join('\n');
    }

    case 'report':
    case 'baocao':
    case 'lenh':
    case 'positions':
    case 'book': {
      const lines = [
        `📊 BÁO CÁO VỊ THẾ TURTLE DUAL L/S ${OFFICIAL_RELEASE_VERSION}`,
        `Vốn: ${usd(state.accountEquity)} | Lãi/lỗ ngày: ${usd(state.currentDayPnl, true)} | Chưa chốt: ${usd(totalUnrl, true)}`,
        `Cập nhật lúc: ${formatTimeIct(state.lastObservedAt)}`,
        ...(regimeLine ? [`Chế độ: ${regimeLine}`] : []),
        '',
        'Các lệnh đang giữ:',
      ];
      if (!positions.length) {
        lines.push('• Không có vị thế mở nào.');
      } else {
        for (const p of positions) {
          const stateStr = p.unrlPnl > 0 ? 'đang lãi' : p.unrlPnl < 0 ? 'đang lỗ' : 'hòa vốn';
          let tierNote = '🛑 SL khởi tạo (2.0x ATR):';
          if (p.ratchetTier === 'chandelier') tierNote = '📐 SL Chandelier (2.5x ATR):';
          else if (p.ratchetTier === 'risk_reduction') tierNote = '🛡️ SL Giảm rủi ro (-4%):';
          else if (p.ratchetTier === 'breakeven') tierNote = '🛡️ SL Hòa vốn Chandelier:';
          else if (p.ratchetTier === 'lock' || p.ratchetTier === 'lock1' || p.ratchetTier === 'lock2' || p.ratchetTier === 'lock3') {
            tierNote = '🔒 SL Khóa lãi (>= +1%):';
          }
          const tpTag = p.partialTpDone ? ' · [Đã chốt 50%]' : '';
          lines.push(`• ${sideLabel(p.qty)} ${qtyText(p.qty)} ${coin(p.symbol)}: ${stateStr} ${usd(p.unrlPnl, true)}${tpTag}`);
          lines.push(`   Giá vào: ${px(p.entryPrice)} | Hiện tại: ${px(p.markPrice)} | ${tierNote} ${px(p.slPrice)}`);
        }
      }
      lines.push('');
      if (isDailyCloseMode()) {
        lines.push(`• Bộ lọc: Donchian 15d + EMA20/EMA50 đồng pha + Vol >= 1.25x (xác nhận bằng nến ngày đã đóng)`);
        lines.push(`• Chốt lời: không chốt từng phần · gồng Chandelier 2.5x ATR theo giá đóng nến ngày`);
      } else {
        lines.push(`• Bộ lọc: Donchian 15d + EMA20/EMA50 đồng pha + Vol >= 1.25x @4h`);
        lines.push(`• Chốt lời: Partial TP 50% tại +18% · phần dư gồng Chandelier 2.5x ATR`);
      }
      lines.push(`• Cửa chặn BTC: Long freeze <= -4.0% · Short freeze >= +4.0% (24h)`);
      lines.push(`• Trần rủi ro: ${usd(dailyLimit)}/ngày (giữ nguyên lệnh đã khóa lãi >= +1%)`);
      return lines.join('\n');
    }

    case 'pnl': {
      const cf = state.cashFlow;
      const lines = [
        '💰 PNL TỔNG KẾT TÀI KHOẢN (PHÂN LẬP MINH BẠCH)',
        `• Vốn sàn thực tế (Equity): ${usd(state.accountEquity)}`,
      ];
      if (cf) {
        lines.push(
          `• Vốn nạp cơ sở (Gốc + Nạp): ${usd(cf.adjustedBaselineEquity)} (${usd(cf.baselineEquity)} gốc + ${usd(cf.cumulativeDeposits)} nạp)`,
          `• Lãi ròng do bot tự đánh (từ ${cf.baselineDate}): ${usd(cf.strategyNetPnl, true)} (${cf.strategyRoiPct >= 0 ? '+' : ''}${cf.strategyRoiPct.toFixed(2)}%)`,
        );
      }
      lines.push(
        `• Lãi/lỗ lệnh đang mở: ${usd(totalUnrl, true)}`,
        `• Lãi/lỗ hôm nay: ${usd(state.currentDayPnl, true)}`,
        `• Mức sụt vốn lớn nhất ngày: ${usd(state.worstDayPnl)}`,
        `• Dư an toàn trần ${usd(dailyLimit)}: ${usd(Math.max(0, dailyLimit + state.currentDayPnl))}`,
      );
      return lines.join('\n');
    }

    case 'cashflow':
    case 'dongtien': {
      const cf = state.cashFlow;
      if (!cf) {
        return '💰 DÒNG TIỀN:\n• Đang khởi động module CashFlow.';
      }
      return [
        '💰 QUẢN LÝ DÒNG TIỀN NGOẠI VI (PHÂN LẬP VỐN)',
        `• Mốc tính chuẩn: ${cf.baselineDate}`,
        `• Vốn xuất phát mốc chuẩn: ${usd(cf.baselineEquity)}`,
        `• Tổng tiền nạp thêm: +${usd(cf.cumulativeDeposits)}`,
        `• Tổng tiền rút ra: -${usd(cf.cumulativeWithdrawals)}`,
        `• Vốn cơ sở điều chỉnh: ${usd(cf.adjustedBaselineEquity)}`,
        `• Lãi/lỗ ròng chiến lược: ${usd(cf.strategyNetPnl, true)} (${cf.strategyRoiPct >= 0 ? '+' : ''}${cf.strategyRoiPct.toFixed(2)}%)`,
        '• Toàn bộ tiền nạp/rút được tự động phân lập, tuyệt đối không tính vào lãi giao dịch!',
      ].join('\n');
    }

    case 'universe':
    case 'vutru': {
      const du = state.dynamicUniverse;
      if (!du) {
        return `🌐 VŨ TRỤ GIAO DỊCH ${OFFICIAL_RELEASE_VERSION}:\n• Đang sử dụng 40 symbols mặc định.`;
      }
      return [
        `🌐 VŨ TRỤ GIAO DỊCH ĐỘNG ${OFFICIAL_RELEASE_VERSION}`,
        `• Số lượng lọc: Top ${du.count} Binance Futures (> $50M/ngày)`,
        `• Cập nhật lần cuối: ${formatTimeIct(du.lastScannedAt)}`,
        `• Top 10 thanh khoản: ${du.topSymbols.map(coin).join(', ')}`,
        '• Kết hợp lọc Vol >= 1.25x TB20 & ATR <= 16% để loại phá đỉnh giả.',
      ].join('\n');
    }

    case 'shield':
    case 'lachang': {
      const es = state.eventShield;
      const scanLine = es?.lastScannedAt ? `• Quét tự động gần nhất: ${formatTimeIct(es.lastScannedAt)}` : null;
      if (!es || es.blacklistCount === 0) {
        return [
          `🛡️ EVENT SHIELD ${OFFICIAL_RELEASE_VERSION} (LÁ CHẮN THIÊN NGA ĐEN)`,
          '• Trạng thái: ✅ Đang trực chiến (Auto Exchange + RSS)',
          ...(scanLine ? [scanLine] : []),
          '• Danh sách Blacklist: 0 coin',
          '• Không phát hiện tin tức Delist hoặc Exploit nguy hiểm.',
        ].join('\n');
      }
      return [
        `🛡️ EVENT SHIELD ${OFFICIAL_RELEASE_VERSION} (LÁ CHẮN THIÊN NGA ĐEN)`,
        ...(scanLine ? [scanLine] : []),
        `• Danh sách Blacklist: ${es.blacklistCount} coin`,
        `• Lệnh đóng khẩn cấp (Critical Close): ${es.criticalCloseCount} coin`,
        `• Các coin bị chặn: ${es.blacklistedSymbols.map(coin).join(', ')}`,
      ].join('\n');
    }

    case 'rose': {
      return formatRoseShadowSummary();
    }

    case 'compounding':
    case 'lai':
    case 'laikep': {
      const dc = state.dynamicCompounding;
      if (!dc) {
        return `📈 LÃI KÉP ĐỘNG — RISK PARITY ${OFFICIAL_RELEASE_VERSION}:\n• Risk 3.5% Long (3 slot) / 3.0% Short (2 slot), trần slot 45%, tổng 1.20x.`;
      }
      return [
        `📈 LÃI KÉP ĐỘNG — DYNAMIC COMPOUNDING ${OFFICIAL_RELEASE_VERSION}`,
        `• Vốn tài khoản hiện hành: ${usd(state.accountEquity)}`,
        `• Phân bổ Momentum / Slot cap: ${usd(dc.momentumAllocUsd)} (${(dc.targetMomentumPct * 100).toFixed(0)}% vốn max/lệnh)`,
        `• Risk Parity: 3.5% Equity/Long (tối đa 3 lệnh) · 3.0% Equity/Short (tối đa 2 lệnh)`,
        `• Phân bổ BTC Grid (dự phòng): ${usd(dc.btcGridTicketUsd)} (${(dc.targetGridTicketPct * 100).toFixed(0)}% vốn · tắt dưới minNotional)`,
        `• Trần rủi ro ngày: ${usd(dc.dailyLossLimitUsd)} (12% day-start equity, sàn 12.0u)`,
        ...(regimeLine ? [`• Chế độ hiện hành: ${regimeLine}`] : []),
        '• Trần đòn bẩy tổng 1.20x (slot cap 45%), tự động cắt giảm size theo biến động ATR.',
      ].join('\n');
    }

    case 'grid':
    case 'luoi': {
      const vg = state.volatilityGrid;
      if (!vg) {
        return `⚡ BIẾN ĐỘNG BTC & CHANDELIER ${OFFICIAL_RELEASE_VERSION}:\n• Sleeve BTC Grid đang tắt ở vốn nhỏ (minNotional $50).`;
      }
      return [
        `⚡ LƯỚI BIẾN ĐỘNG BTC ${OFFICIAL_RELEASE_VERSION} (THEO DÕI ATR-14 BTC)`,
        `• ATR 14 ngày hiện tại: $${vg.atr14.toFixed(0)} (${vg.atr14Pct.toFixed(2)}% giá BTC)`,
        `• Hệ số biến động (Vol Multiplier): ${vg.volMultiplier.toFixed(2)}x (${vg.regime === 'high_volatility' ? 'Biến động mạnh' : vg.regime === 'low_volatility' ? 'Thị trường yên ắng' : 'Biến động bình thường'})`,
        `• Bước lưới co giãn: ${(vg.gridStepPct * 100).toFixed(2)}% mỗi tầng`,
        `• Chốt lời kỳ vọng: +${(vg.gridTpPct * 100).toFixed(2)}%`,
        `• Cửa chặn sập (Crash Gate): -${(vg.crashGatePct * 100).toFixed(2)}%`,
        `• Các tầng đang giữ: ${state.btcGridLevels?.length || 0}/3 tầng (BTC Grid tắt mặc định trên ${OFFICIAL_RELEASE_VERSION} để tập trung 100% vốn cho Turtle Dual L/S)`,
      ].join('\n');
    }

    case 'help':
    case 'trogiup':
    case 'start':
    default: {
      return [
        `🤖 CÁC LỆNH THEO DÕI BOT TURTLE DUAL L/S ${OFFICIAL_RELEASE_VERSION}:`,
        '• /agy <câu hỏi> — Chat với Antigravity AI trực tiếp trên máy chủ',
        '• /agy list · /agy resume <số> — Xem & chọn hội thoại tiếp tục',
        '• /agy models · /agy model <tên|số> · /agy effort <mức> — Đổi model/effort',
        '• /agy new · /agy status · /agy cancel — Quản lý phiên agy',
        '• /status — Trạng thái worker, pha BTC EMA50 & vị thế Long/Short',
        '• /report (hoặc /lenh) — Chi tiết các vị thế đang mở & giá Chandelier SL',
        '• /pnl — Lãi/lỗ hôm nay & lãi/lỗ chưa chốt (Phân lập tiền nạp)',
        '• /cashflow (hoặc /dongtien) — Quản lý dòng tiền nạp/rút & vốn cơ sở',
        '• /compounding (hoặc /lai) — Quy mô phân bổ vốn Risk Parity lãi kép',
        '• /grid (hoặc /luoi) — Thông số biến động ATR-14 của BTC',
        '• /universe — Xem Top coin thanh khoản trong vũ trụ động',
        '• /shield — Trạng thái lá chắn Delist & Exploit',
        '• /rose — Bảng điểm Shadow Agent theo dõi kênh Rose',
        '• /help — Danh sách lệnh hỗ trợ',
      ].join('\n');
    }
  }
}

interface RoseQualitySummary {
  n?: number;
  closed?: number;
  open?: number;
  wins?: number;
  scratches?: number;
  losses?: number;
  pf?: number | null;
  realizedUsd?: number;
  floatingUsd?: number;
  mtmUsd?: number;
  exTop2MtmUsd?: number;
  topSymbol?: string | null;
  topSymbolSharePct?: number | null;
}

interface RoseQualityPortfolio {
  startEquity?: number;
  riskPct?: number;
  maxOpenRiskPct?: number;
  taken?: number;
  skipped?: number;
  mtmEquity?: number;
  returnPct?: number;
  maxDdPct?: number;
}

interface RoseQualityStats {
  rulesFrozenAt?: string;
  scratchPct?: number;
  modeA?: {
    independent?: RoseQualitySummary;
    stackedDropped?: number;
    oos?: RoseQualitySummary;
    majors?: RoseQualitySummary;
    alts?: RoseQualitySummary;
    portfolio?: RoseQualityPortfolio;
  };
  selective?: {
    independent?: RoseQualitySummary;
    oos?: RoseQualitySummary;
    portfolio?: RoseQualityPortfolio;
  };
  gate?: { pass?: boolean; reasons?: string[] };
}

export function formatRoseQualityLines(q: RoseQualityStats | undefined): string[] {
  if (!q || !q.modeA) return [];
  const usd = (v?: number): string => {
    const n = Number(v || 0);
    return `${n >= 0 ? '+' : ''}${n.toFixed(2)}u`;
  };
  const pfStr = (v?: number | null): string => (v === null || v === undefined ? '-' : v >= 999 ? '∞' : v.toFixed(2));
  const row = (label: string, x?: RoseQualitySummary): string =>
    x
      ? `• ${label}: ${x.n ?? 0} kèo (${x.closed ?? 0} chốt: ${x.wins ?? 0}T/${x.scratches ?? 0} hòa/${x.losses ?? 0}B · PF ${pfStr(
          x.pf
        )}) · Chốt ${usd(x.realizedUsd)} · Đang ${usd(x.floatingUsd)} · Tổng ${usd(x.mtmUsd)} · Bỏ top2 ${usd(x.exTop2MtmUsd)}`
      : '';
  const a = q.modeA;
  const ind = a.independent;
  const pf = a.portfolio;
  const frozen = q.rulesFrozenAt ? `${q.rulesFrozenAt.slice(8, 10)}/${q.rulesFrozenAt.slice(5, 7)}` : '?';
  const lines = ['', '🔬 KIỂM ĐỊNH CHẤT LƯỢNG (Cách A, đã bỏ kèo chồng cùng coin)'];
  lines.push(row('Độc lập', ind) + (a.stackedDropped ? ` · bỏ ${a.stackedDropped} kèo chồng` : ''));
  lines.push(row(`Sau ngày chốt luật ${frozen} (ngoài mẫu)`, a.oos));
  lines.push(row('BTC/ETH', a.majors));
  lines.push(row('Altcoin', a.alts));
  if (ind?.topSymbol && ind.topSymbolSharePct !== null && ind.topSymbolSharePct !== undefined) {
    lines.push(`• Tập trung: ${coin(ind.topSymbol)} chiếm ${ind.topSymbolSharePct.toFixed(0)}% tổng lãi dương`);
  }
  if (pf) {
    lines.push(
      `• Giả lập ví ${pf.startEquity ?? 100}u (rủi ro ${pf.riskPct ?? 1}%/kèo theo SL giấy, tối đa ${pf.maxOpenRiskPct ?? 5}% mở): ${pf.taken ?? 0} vào · ${pf.skipped ?? 0} bỏ do đủ rủi ro · Lợi nhuận ${
        (pf.returnPct ?? 0) >= 0 ? '+' : ''
      }${Number(pf.returnPct ?? 0).toFixed(2)}% · DD ${Number(pf.maxDdPct ?? 0).toFixed(2)}%`
    );
  }
  const sel = q.selective;
  if (sel?.independent && (sel.independent.n ?? 0) > 0) {
    lines.push(row('Cách C chọn lọc', sel.independent));
  }
  const gate = q.gate;
  if (gate) {
    lines.push(
      gate.pass
        ? '• ✅ Đạt chuẩn xét dùng (>=30 chốt, >=20 ngoài mẫu, PF>=1.3, bỏ top2 vẫn dương, ví giả lập dương)'
        : `• ⛔ Chưa đạt chuẩn xét dùng: ${(gate.reasons || []).join('; ')}`
    );
  }
  return lines.filter(Boolean);
}

export function formatRoseShadowSummary(
  ledgerPath = path.resolve(__dirname, '../../data/rose-brain/shadow-ledger.json')
): string {
  if (!fs.existsSync(ledgerPath)) {
    return [
      '🌹 BẢNG ĐIỂM ROSE (CHẠY GIẤY 0Đ)',
      '• Trạng thái: ⏳ Chưa có dữ liệu theo dõi.',
    ].join('\n');
  }
  try {
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      stats?: {
        totalSignals?: number;
        primarySignals?: number;
        followUps?: number;
        active?: number;
        closed?: number;
        wins?: number;
        losses?: number;
        netPnlUsd?: number;
        pullback?: {
          tracked?: number;
          watching?: number;
          active?: number;
          closed?: number;
          missed?: number;
          wins?: number;
          losses?: number;
          netPnlUsd?: number;
          floatingUsd?: number;
        };
        reEntries?: {
          tracked?: number;
          watching?: number;
          active?: number;
          closed?: number;
          missed?: number;
          wins?: number;
          losses?: number;
          netPnlUsd?: number;
          floatingUsd?: number;
        };
        quality?: RoseQualityStats;
        selective?: {
          qualified?: number;
          filteredOut?: number;
          watching?: number;
          active?: number;
          closed?: number;
          missed?: number;
          wins?: number;
          losses?: number;
          pf?: number | null;
          netPnlUsd?: number;
          floatingUsd?: number;
        };
      };
      reEntries?: Array<{
        id: string;
        rootMsgId: number;
        reEntryGen?: number;
        symbol: string;
        bias: string;
        limitPrice: number;
        runawayCancelPrice?: number;
        entryPrice: number;
        currentPrice?: number;
        status: string;
        closeReason?: string | null;
        livePnlPct?: number | null;
        netPnlPct?: number | null;
        exitPrice?: number | null;
        trailingLocked?: boolean;
      }>;
      signals?: Array<{
        msgId: number;
        createdAt?: string;
        symbol: string;
        bias: string;
        horizon?: 'SWING' | 'LONG_TERM';
        horizonDays?: number;
        simSlPct?: number;
        trailingLocked?: boolean;
        targetLow?: number | null;
        targetHigh?: number | null;
        entryPrice: number;
        currentPrice?: number;
        chartLagPct?: number | null;
        isFollowUp?: boolean;
        status: string;
        closeReason?: string | null;
        livePnlPct?: number | null;
        maePct?: number | null;
        netPnlPct?: number | null;
        exitPrice?: number | null;
        pullback?: {
          limitPrice?: number;
          status?: string;
          entryPrice?: number;
          livePnlPct?: number | null;
          netPnlPct?: number | null;
          closeReason?: string | null;
          maePct?: number | null;
          trailingLocked?: boolean;
        } | null;
      }>;
    };
    const st = ledger.stats || {};
    const sigs = ledger.signals || [];
    const primarySigs = sigs.filter((s) => !s.isFollowUp);
    const primaryCount = st.primarySignals ?? primarySigs.length;
    const followUps = st.followUps ?? sigs.filter((s) => s.isFollowUp).length;
    const activeList = primarySigs.filter((s) => s.status === 'ACTIVE');
    const active = st.active ?? activeList.length;
    const closed = st.closed ?? primarySigs.filter((s) => s.status === 'CLOSED').length;
    const wins = st.wins || 0;
    const losses = st.losses || 0;
    const netUsd = Number(st.netPnlUsd || 0);
    const floatingUsd = activeList.reduce((acc, s) => acc + Number(s.livePnlPct || 0), 0);
    const longTermList = primarySigs.filter((s) => s.horizon === 'LONG_TERM');
    const longTermCount = longTermList.length;
    const swingCount = primaryCount - longTermCount;
    const wr = closed > 0 ? `${((wins / closed) * 100).toFixed(1)}%` : 'Chưa có';

    const closedList = primarySigs.filter((s) => s.status === 'CLOSED');
    const winSum = closedList.filter((s) => (s.netPnlPct || 0) > 0).reduce((a, b) => a + (b.netPnlPct || 0), 0);
    const lossSum = Math.abs(
      closedList.filter((s) => (s.netPnlPct || 0) <= 0).reduce((a, b) => a + (b.netPnlPct || 0), 0)
    );
    const pf = lossSum > 0 ? (winSum / lossSum).toFixed(2) : winSum > 0 ? 'Chưa có lệnh thua' : 'Chưa có';

    const fmtPx = (v?: number | null): string =>
      v !== undefined && v !== null && Number.isFinite(v) ? px(v) : '?';
    const fmtPct = (v?: number | null): string =>
      v !== undefined && v !== null && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}%` : '?';
    const fmtSignedUsd = (v: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(2)} USDT`;

    const lines = [
      '🌹 BẢNG ĐIỂM ROSE (CHẠY GIẤY 0Đ — KHÔNG DÙNG TIỀN THẬT)',
      `• Kèo chính theo dõi: ${primaryCount} kèo (${active} đang chạy · ${closed} đã chốt | ⚡ ${swingCount} Ngắn hạn · 🏔️ ${longTermCount} Dài hạn)`,
      ...(followUps > 0 ? [`• Bài nhắc lại cùng sóng (24h): ${followUps} bài (không đếm trùng)`] : []),
      `• Kết quả đã chốt: ${wins} thắng / ${losses} thua (Tỉ lệ thắng: ${wr} · Hệ số lời/lỗ: ${pf})`,
      `• Lãi/lỗ đã chốt ($100/kèo, đã trừ phí): ${fmtSignedUsd(netUsd)}${active > 0 ? ` · Đang chạy: ${fmtSignedUsd(floatingUsd)}` : ''}`,
      '• Quy tắc giấy: ⚡ Ngắn hạn (7d · SL -10% · +10% khóa +2%) | 🏔️ Dài hạn (90d · SL đáy -20%~-35% · +50% trailing · Cách B khóa +2% khi +20%)',
      ...(st.quality ? [] : ['• Tiêu chuẩn tin cậy: Cần >= 30 kèo chốt & PF >= 1.30 mới xét dùng.']),
    ];
    lines.push(...formatRoseQualityLines(st.quality));

    if (longTermCount > 0) {
      const ltClosedUsd = longTermList
        .filter((s) => s.status === 'CLOSED')
        .reduce((a, s) => a + (Number(s.netPnlPct || 0)), 0);
      const ltActiveUsd = longTermList
        .filter((s) => s.status === 'ACTIVE')
        .reduce((a, s) => a + Number(s.livePnlPct || 0), 0);
      const pbStats = st.pullback || {};
      const pbTracked = pbStats.tracked ?? longTermList.filter((s) => s.pullback).length;
      if (pbTracked > 0) {
        const pbClosed = pbStats.closed ?? 0;
        const pbActive = pbStats.active ?? 0;
        const pbWatching = pbStats.watching ?? 0;
        const pbMissed = pbStats.missed ?? 0;
        const pbWins = pbStats.wins ?? 0;
        const pbLosses = pbStats.losses ?? 0;
        const pbNet = Number(pbStats.netPnlUsd || 0);
        const pbFloat = Number(pbStats.floatingUsd || 0);
        lines.push('', '⚖️ SO SÁNH CÁC CHIẾN THUẬT ROSE');
        lines.push(
          `• Cách A (Vào ngay mọi kèo 90d): ${longTermCount} kèo · Chốt ${fmtSignedUsd(ltClosedUsd)} · Đang chạy ${fmtSignedUsd(ltActiveUsd)} · Tổng ${fmtSignedUsd(ltClosedUsd + ltActiveUsd)}`
        );
        lines.push(
          `• Cách B (Limit -8%/72h + BE20 +20%➔+2%): ${pbActive + pbClosed} khớp (${pbWins}T/${pbLosses}B) · ${pbWatching} canh · ${pbMissed} lỡ · Chốt ${fmtSignedUsd(pbNet)} · Đang ${fmtSignedUsd(pbFloat)} · Tổng ${fmtSignedUsd(pbNet + pbFloat)}`
        );
      }
    }

    const sel = st.selective;
    if (sel && ((sel.qualified ?? 0) > 0 || (sel.filteredOut ?? 0) > 0)) {
      const selPfStr = sel.pf ? `PF ${sel.pf}` : 'PF -';
      const selNet = Number(sel.netPnlUsd || 0);
      const selFloat = Number(sel.floatingUsd || 0);
      lines.push(
        `• 🏆 Cách C (Chọn lọc: BEARISH + BULLISH 90d Thuận pha Limit -8% + BE20): ${sel.qualified ?? 0} đạt chuẩn (đã lọc bỏ ${sel.filteredOut ?? 0} kèo ngược pha) · Chốt ${sel.wins ?? 0}T/${sel.losses ?? 0}B (${selPfStr}) ${fmtSignedUsd(selNet)}${(sel.active ?? 0) > 0 ? ` · Đang ${fmtSignedUsd(selFloat)}` : ''}`
      );
    }

    const reList = ledger.reEntries || [];
    if (reList.length > 0) {
      const reSt = st.reEntries || {};
      const reWatch = reSt.watching ?? reList.filter((r) => r.status === 'WATCHING').length;
      const reAct = reSt.active ?? reList.filter((r) => r.status === 'ACTIVE').length;
      const reCls = reSt.closed ?? reList.filter((r) => r.status === 'CLOSED').length;
      const reMiss = reSt.missed ?? reList.filter((r) => r.status === 'MISSED').length;
      const reWins = reSt.wins ?? 0;
      const reLosses = reSt.losses ?? 0;
      const reNet = Number(reSt.netPnlUsd || 0);
      const reFloat = Number(reSt.floatingUsd || 0);
      lines.push('', '🔄 SÓNG NỐI SAU TRAILING (RE-ENTRY -10% / 14D)');
      lines.push(
        `• Tổng quan: ${reAct + reCls} khớp (${reWins}T/${reLosses}B) · ${reWatch} đang canh · ${reMiss} hủy · Chốt ${fmtSignedUsd(reNet)} · Đang chạy ${fmtSignedUsd(reFloat)}`
      );
      for (const re of [...reList].slice(-4).reverse()) {
        const name = coin(re.symbol);
        const dirText = re.bias === 'BULLISH' ? 'LONG' : 'SHORT';
        const gen = re.reEntryGen || 1;
        if (re.status === 'WATCHING') {
          lines.push(
            `• 👀 ${name} (Sóng ${gen} · ${dirText}): Đang canh hồi -10% tại ${fmtPx(re.limitPrice)} (Giá hiện tại ${fmtPx(re.currentPrice)} · Hủy > ${fmtPx(re.runawayCancelPrice)})`
          );
        } else if (re.status === 'ACTIVE') {
          lines.push(
            `• 🎯 ${name} (Sóng ${gen} · ${dirText}): Đã khớp ${fmtPx(re.entryPrice)} ➔ Đang ${fmtPct(re.livePnlPct)}${re.trailingLocked ? ' · Trailing khóa lãi' : ''}`
          );
        } else if (re.status === 'CLOSED') {
          lines.push(
            `• ${(re.netPnlPct || 0) > 0 ? '✅' : '🛑'} ${name} (Sóng ${gen}): ${fmtPx(re.entryPrice)} ➔ ${fmtPx(re.exitPrice)} (${re.closeReason} · ${fmtPct(re.netPnlPct)})`
          );
        } else if (re.status === 'MISSED') {
          lines.push(
            `• 💨 ${name} (Sóng ${gen}): Bỏ qua (${re.closeReason === 'MISSED_RUNAWAY' ? 'bay +25% không hồi' : 'hết 14 ngày'})`
          );
        }
      }
    }

    const recentPrimary = [...primarySigs].sort((a, b) => a.msgId - b.msgId).slice(-8).reverse();
    if (recentPrimary.length > 0) {
      lines.push('', '📌 Chi tiết các kèo chính gần nhất:');
      for (const r of recentPrimary) {
        const dirText = r.bias === 'BULLISH' ? 'Hô TĂNG' : r.bias === 'BEARISH' ? 'Hô GIẢM' : 'Trung tính';
        const dateTag = r.createdAt ? `${r.createdAt.slice(8, 10)}/${r.createdAt.slice(5, 7)}` : '';
        const name = coin(r.symbol);
        const hTag = r.horizon === 'LONG_TERM' ? `🏔️ ${r.horizonDays || 90}d` : `⚡ ${r.horizonDays || 7}d`;
        let statusLine = '';
        if (r.status === 'CLOSED') {
          const isWin = (r.netPnlPct || 0) > 0;
          const reasonVi =
            r.closeReason === 'TARGET_HIT'
              ? 'Chạm vùng mục tiêu'
              : r.closeReason === 'TRAIL_PROFIT'
              ? 'Chốt Trailing bảo toàn lãi'
              : r.closeReason === 'SL_STRUCT_HIT'
              ? `Thủng đáy cấu trúc (-${r.simSlPct ?? 25}%)`
              : r.closeReason === 'SL_10_HIT'
              ? 'Dính SL giả lập -10%'
              : r.closeReason === 'EXPIRED_90D'
              ? 'Hết hạn 90 ngày'
              : 'Hết hạn 7 ngày';
          statusLine = `${isWin ? '✅' : '🛑'} ${name} [${hTag}] · ${dirText} (${dateTag}): ${reasonVi} (${fmtPct(r.netPnlPct)})`;
        } else {
          statusLine = `⏳ ${name} [${hTag}] · ${dirText} (${dateTag}): Đang chạy ${fmtPct(r.livePnlPct)}`;
        }
        const pricePart =
          r.status === 'CLOSED'
            ? `Vào ${fmtPx(r.entryPrice)} ➔ Chốt ${fmtPx(r.exitPrice)}`
            : `Vào ${fmtPx(r.entryPrice)} ➔ Hiện tại ${fmtPx(r.currentPrice ?? r.entryPrice)}`;
        const extras: string[] = [];
        if (r.status !== 'CLOSED' && r.simSlPct) {
          extras.push(r.trailingLocked ? 'Trailing đang khóa lãi' : `SL giấy -${r.simSlPct}%`);
        }
        if (r.status !== 'CLOSED' && r.targetLow) {
          const tgtLabel = r.targetHigh ? `${fmtPx(r.targetLow)}–${fmtPx(r.targetHigh)}` : fmtPx(r.targetLow);
          extras.push(`TP ${tgtLabel}`);
        }
        if (r.chartLagPct !== undefined && r.chartLagPct !== null) {
          extras.push(`Lệch ảnh ${fmtPct(r.chartLagPct)}`);
        }
        if (r.maePct !== undefined && r.maePct !== null && r.maePct < 0) {
          extras.push(`Giật ngược xấu nhất ${r.maePct.toFixed(1)}%`);
        }
        lines.push(`• ${statusLine}`);
        lines.push(`   ${pricePart}${extras.length ? ` (${extras.join(' · ')})` : ''}`);

        if (r.pullback && r.pullback.status) {
          const pb = r.pullback;
          const limStr = fmtPx(pb.limitPrice);
          if (pb.status === 'WATCHING') {
            lines.push(`   👀 Cách B (-8%): Đang canh tại ${limStr} (chưa khớp)`);
          } else if (pb.status === 'ACTIVE') {
            lines.push(`   🎯 Cách B (-8%): Đã khớp ${limStr} ➔ Đang ${fmtPct(pb.livePnlPct)}`);
          } else if (pb.status === 'CLOSED') {
            const pbReason =
              pb.closeReason === 'TARGET_HIT'
                ? 'Chạm mục tiêu'
                : pb.closeReason === 'TRAIL_PROFIT'
                ? 'Chốt Trailing'
                : pb.closeReason === 'SL_STRUCT_HIT'
                ? 'Thủng SL đáy'
                : 'Hết hạn 90d';
            lines.push(`   🎯 Cách B (-8%): Đã khớp ${limStr} ➔ ${pbReason} (${fmtPct(pb.netPnlPct)})`);
          } else if (pb.status === 'MISSED') {
            const missWhy = pb.closeReason === 'MISSED_CHASE' ? 'bay +15% trước khi hồi' : 'hết 72h chưa về';
            lines.push(`   💨 Cách B (-8% tại ${limStr}): Lỡ tàu (${missWhy})`);
          }
        }
      }
    }
    return lines.join('\n');
  } catch {
    return '🌹 BẢNG ĐIỂM ROSE: ⚠️ Lỗi đọc dữ liệu shadow-ledger.json.';
  }
}

export async function sendHybridTelegram(text: string): Promise<string[]> {
  if (!isTelegramEnabled() || telegramConfig.notifyLevel === 'off' || !text.trim()) return [];
  const send = createLiveTelegramSender(telegramConfig.botToken);
  const ids: string[] = [];
  for (const chatId of telegramConfig.chatIds) ids.push(await send(chatId, text));
  return ids;
}

export const HYBRID_KNOWN_COMMANDS = new Set([
  'status', 'trangthai', 'tt',
  'report', 'baocao', 'lenh', 'positions', 'book',
  'pnl', 'cashflow', 'dongtien',
  'lai', 'laikep', 'compounding',
  'grid', 'luoi',
  'universe', 'vutru',
  'shield', 'lachang',
  'rose',
  'help', 'trogiup', 'start',
]);

/** Starts background Telegram interactive long-polling listener for commands */
export function startHybridTelegramCommandListener(getState: () => HybridLiveState | null): () => void {
  if (!isTelegramEnabled() || !telegramConfig.botToken) {
    return () => {};
  }

  let active = true;
  let offset = 0;
  const send = createLiveTelegramSender(telegramConfig.botToken);

  console.log('[HybridTelegramListener] Starting interactive Telegram command polling...');

  const loop = async () => {
    while (active) {
      try {
        const response = await axios.get(`https://api.telegram.org/bot${telegramConfig.botToken}/getUpdates`, {
          params: {
            timeout: 15,
            allowed_updates: ['message'],
            ...(offset > 0 ? { offset } : {}),
          },
          timeout: 25_000,
          httpsAgent: agent,
        });

        const updates = (response.data?.result as Array<{
          update_id: number;
          message?: {
            chat?: { id: number | string };
            text?: string;
            caption?: string;
            photo?: Array<{ file_id: string; file_unique_id?: string; width?: number; height?: number; file_size?: number }>;
          };
        }>) || [];

        for (const update of updates) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (!msg) continue;
          const chatId = String(msg.chat?.id || '');
          if (!chatId) continue;

          if (telegramConfig.chatIds.length && !telegramConfig.chatIds.includes(chatId)) {
            continue;
          }

          const rawText = msg.text?.trim() || '';
          const rawCaption = msg.caption?.trim() || '';
          const photos = msg.photo;

          if (photos && photos.length > 0) {
            const bestPhoto = photos[photos.length - 1];
            console.log(`[HybridTelegramListener] Received photo (file_id=${bestPhoto.file_id}) with caption: "${rawCaption}" from ${chatId}`);

            try {
              await send(chatId, '📸 Đã nhận ảnh biểu đồ từ Telegram. Đang tải về và phân tích các nét vẽ...');
            } catch (err) {
              console.warn('[HybridTelegramListener] Failed to send photo acknowledgement:', err);
            }

            const imagePath = await downloadTelegramPhoto(bestPhoto.file_id);
            if (!imagePath) {
              await send(chatId, '❌ Không thể tải ảnh từ Telegram về máy chủ. Vui lòng gửi lại ảnh!');
              continue;
            }

            const questionText = rawCaption.replace(/^\/agy\s*/i, '').trim() ||
              'Phân tích kỹ thuật chi tiết biểu đồ này: nhận diện mã coin, khung thời gian, các đường kẻ vẽ, vùng cản/hỗ trợ, xu hướng và đưa ra nhận định khách quan.';

            void handleHybridAgyCommand(chatId, questionText, send, imagePath);
            continue;
          }

          if (!rawText) continue;

          console.log(`[HybridTelegramListener] Received message: "${rawText}" from ${chatId}`);

          if (rawText.startsWith('/agy')) {
            void handleHybridAgyCommand(chatId, rawText, send);
            continue;
          }

          const cmd = rawText.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase() || '';

          if (HYBRID_KNOWN_COMMANDS.has(cmd)) {
            const reply = formatHybridCommandResponse(rawText, getState());
            try {
              await send(chatId, reply);
              console.log(`[HybridTelegramListener] Replied to ${chatId}`);
            } catch (sendErr) {
              console.error('[HybridTelegramListener] Reply send error:', sendErr);
            }
            continue;
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  };

  void loop();
  return () => {
    console.log('[HybridTelegramListener] Stopping command polling...');
    active = false;
  };
}
