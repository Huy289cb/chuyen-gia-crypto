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
      ? '✅ Thuận pha Turtle v2.1.1'
      : crossCheck.alignment === 'NGUOC_PHA_TURTLE'
      ? '⚠️ Ngược pha Turtle v2.1.1'
      : 'ℹ️ Tham khảo / Trung tính';

  const rawSnippet = (msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const rawSym = (crossCheck.resolvedSymbol || extraction.primarySymbol || '').toUpperCase();
  const isDominanceIndex = rawSym === 'BTCD' || rawSym === 'BTC.D' || rawSym === 'USDTD' || rawSym === 'USDT.D';
  const domNote =
    isDominanceIndex && extraction.bias === 'BEARISH'
      ? ' (🟢 Giảm thị phần = Tốt cho Altcoin)'
      : isDominanceIndex && extraction.bias === 'BULLISH'
      ? ' (⚠️ Tăng thị phần = Hút máu Altcoin)'
      : '';

  const tfTag = extraction.timeframe ? ` [${extraction.timeframe}]` : '';
  const invTag = extraction.axisOrientation === 'inverted' ? ' · 🔄 Trục đảo ngược' : '';
  const lines = [
    `🌹 [ROSE PHÂN TÍCH] Tin mới #${msg.id}${parentMsg ? ` (Reply #${parentMsg.id})` : ''}${msg.hasPhoto ? ' 🖼️' : ''}`,
    ...(rawSnippet ? [`• Nội dung gốc: "${rawSnippet}"`] : []),
    `• Tín hiệu: ${crossCheck.resolvedSymbol || extraction.primarySymbol || 'Toàn thị trường / Bình luận'}${tfTag} · ${biasIcon}${domNote}${invTag}`,
    `• Tóm tắt: ${extraction.summaryVi || '(Không có mô tả)'}`,
  ];

  if (extraction.reasoningVi) {
    lines.push(`• Nhận định: ${extraction.reasoningVi}`);
  }
  if (extraction.targetLow || extraction.targetHigh) {
    const supTag = extraction.supportOrInvalidation ? ` (Vô hiệu/HT: ${extraction.supportOrInvalidation})` : '';
    lines.push(`• Vùng mục tiêu vẽ trên chart: ${extraction.targetLow ?? '?'} – ${extraction.targetHigh ?? '?'}${supTag}`);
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
  } else if (extraction.isMarketRelevant) {
    lines.push('• 📝 Đã lưu Wiki (tin tổng hợp/bình luận, không tính vào kèo đơn lẻ trên /rose)');
  } else {
    lines.push('• 💬 Tin bình luận/bên lề — không ghi vào sổ kèo /rose');
  }
  return lines.join('\n');
}

module.exports = {
  sendTelegramMessage,
  formatRoseAnalysisNotice,
};
