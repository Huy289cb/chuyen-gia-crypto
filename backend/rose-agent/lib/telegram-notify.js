'use strict';

function getTelegramTargets() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const rawChats = (process.env.TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_ID || '').trim();
  const chatIds = rawChats
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { token, chatIds };
}

async function sendTelegramMessage(text) {
  const { token, chatIds } = getTelegramTargets();
  if (!token || chatIds.length === 0 || !text || !text.trim()) return false;

  const trimmed = text.length > 3800 ? text.slice(0, 3800) + '\n...(rút gọn)' : text;
  let allOk = true;

  for (const chatId of chatIds) {
    let sent = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: trimmed,
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const data = await res.json();
        if (data?.ok) {
          sent = true;
          break;
        }
      } catch (err) {
        if (attempt === 2) {
          console.error(`[RoseTelegramNotify] Send failed to ${chatId}:`, err.message);
        } else {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    }
    if (!sent) allOk = false;
  }
  return allOk;
}

function formatRoseAnalysisNotice({ msg, parentMsg, extraction, crossCheck, addedShadow }) {
  const biasIcon =
    extraction.bias === 'BULLISH' ? '🟢 TĂNG (BULLISH)' : extraction.bias === 'BEARISH' ? '🔴 GIẢM (BEARISH)' : '🟡 TRUNG TÍNH';

  const alignLabel =
    crossCheck.alignment === 'THUAN_PHA_TURTLE'
      ? '✅ Thuận pha Turtle v2.1.0'
      : crossCheck.alignment === 'NGUOC_PHA_TURTLE'
      ? '⚠️ Ngược pha Turtle v2.1.0'
      : 'ℹ️ Tham khảo / Trung tính';

  const lines = [
    `🌹 [ROSE SHADOW] Phân tích tin #${msg.id}${parentMsg ? ` (Reply #${parentMsg.id})` : ''}`,
    `• Tín hiệu: ${crossCheck.resolvedSymbol || extraction.primarySymbol || 'Toàn thị trường'} · ${biasIcon}`,
    `• Tóm tắt: ${extraction.summaryVi || '(Không có mô tả)'}`,
  ];

  if (extraction.targetLow || extraction.targetHigh) {
    lines.push(`• Vùng mục tiêu vẽ trên chart: ${extraction.targetLow ?? '?'} – ${extraction.targetHigh ?? '?'}`);
  }
  if (crossCheck.snapshot?.price) {
    const fStr = crossCheck.snapshot.fundingPct8h !== null
      ? ` | Funding ${crossCheck.snapshot.fundingPct8h >= 0 ? '+' : ''}${crossCheck.snapshot.fundingPct8h.toFixed(4)}%`
      : '';
    lines.push(`• Giá Binance hiện tại: ${crossCheck.snapshot.price} (24h ${crossCheck.snapshot.change24hPct?.toFixed(2) ?? '?'}%${fStr})`);
  }
  lines.push(`• Đối chiếu hệ thống: ${alignLabel} (BTC mode: ${crossCheck.regime})`);
  if (crossCheck.openPositions?.length) {
    const posStr = crossCheck.openPositions
      .map((p) => `${p.symbol} ${p.side} (${p.unrlPnl >= 0 ? '+' : ''}${p.unrlPnl.toFixed(2)}u)`)
      .join(', ');
    lines.push(`• Bot đang giữ: ${posStr}`);
  }
  if (addedShadow) {
    const lagStr = addedShadow.chartLagPct !== null ? ` · Lệch ảnh ${addedShadow.chartLagPct >= 0 ? '+' : ''}${addedShadow.chartLagPct}%` : '';
    if (addedShadow.isFollowUp) {
      lines.push(`• 📝 Bài lặp lại cùng sóng trong 24h (nhắc lại kèo #${addedShadow.parentSignalMsgId}${lagStr}, không đếm trùng Win Rate)`);
    } else {
      lines.push(`• 📝 Đã ghi sổ Shadow (Entry ${addedShadow.entryPrice}${lagStr} · SL giả lập -10%) & cập nhật Wiki · Gõ /rose xem bảng điểm`);
    }
  } else {
    lines.push('• 📝 Đã lưu Second Brain Wiki (chưa vào sổ hướng do không phải kèo đơn lẻ rõ ràng)');
  }
  return lines.join('\n');
}

module.exports = {
  sendTelegramMessage,
  formatRoseAnalysisNotice,
};
