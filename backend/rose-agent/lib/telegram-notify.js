'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TELEGRAM_CAPTION_LIMIT = 1024;
const SEND_ATTEMPTS = 4;

function describeFetchError(err) {
  const cause = err?.cause;
  const code = cause?.code || cause?.name || '';
  const detail = cause?.message && cause.message !== err?.message ? cause.message : '';
  return [err?.message || String(err), code, detail].filter(Boolean).join(' | ');
}

function getTelegramTargets() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const rawChats = (process.env.TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_ID || '').trim();
  const chatIds = rawChats
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { token, chatIds };
}

async function sendTelegramMessage(text, opts = {}) {
  const attempts = Math.max(1, Number(opts.attempts) || SEND_ATTEMPTS);
  const { token, chatIds } = getTelegramTargets();
  if (!token || chatIds.length === 0 || !text || !text.trim()) return false;

  const trimmed = text.length > 3800 ? text.slice(0, 3800) + '\n...(rút gọn)' : text;
  let allOk = true;

  for (const chatId of chatIds) {
    let sent = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: trimmed,
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const data = await res.json();
        if (data?.ok) {
          sent = true;
          break;
        }
        console.warn(`[RoseTelegramNotify] Non-ok response for ${chatId}:`, JSON.stringify(data).slice(0, 160));
      } catch (err) {
        if (attempt === attempts) {
          console.error(`[RoseTelegramNotify] Send failed to ${chatId} after ${attempts} attempt(s):`, describeFetchError(err));
        } else {
          await new Promise((r) => setTimeout(r, attempt * 4000));
        }
      }
    }
    if (!sent) allOk = false;
  }
  return allOk;
}

async function sendTelegramPhoto(photoPath, caption = '', opts = {}) {
  const attempts = Math.max(1, Number(opts.attempts) || SEND_ATTEMPTS);
  const { token, chatIds } = getTelegramTargets();
  if (!token || chatIds.length === 0 || !photoPath || !fs.existsSync(photoPath)) return false;

  let buf;
  try {
    buf = fs.readFileSync(photoPath);
  } catch (err) {
    console.error(`[RoseTelegramNotify] Failed reading photo ${photoPath}:`, err.message);
    return false;
  }

  const safeCaption = caption && caption.length > TELEGRAM_CAPTION_LIMIT
    ? `${caption.slice(0, TELEGRAM_CAPTION_LIMIT - 16)}\n...(xem tiếp)`
    : caption || '';
  const filename = path.basename(photoPath) || 'rose.jpg';
  let allOk = true;

  for (const chatId of chatIds) {
    let sent = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const form = new FormData();
        form.append('chat_id', chatId);
        if (safeCaption) form.append('caption', safeCaption);
        form.append('photo', new Blob([buf], { type: 'image/jpeg' }), filename);
        const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(20_000),
        });
        const data = await res.json();
        if (data?.ok) {
          sent = true;
          break;
        }
        console.warn(`[RoseTelegramNotify] sendPhoto non-ok for ${chatId}:`, JSON.stringify(data).slice(0, 160));
      } catch (err) {
        if (attempt === attempts) {
          console.error(`[RoseTelegramNotify] sendPhoto failed to ${chatId} after ${attempts} attempt(s):`, describeFetchError(err));
        } else {
          await new Promise((r) => setTimeout(r, attempt * 4000));
        }
      }
    }
    if (!sent) allOk = false;
  }
  return allOk;
}

function formatRoseOriginalPost({ msg, parentMsg }) {
  const hasOwnPhoto = Boolean(msg?.mediaFile && fs.existsSync(msg.mediaFile));
  const hasParentPhoto = Boolean(!hasOwnPhoto && parentMsg?.mediaFile && fs.existsSync(parentMsg.mediaFile));
  const photoFile = hasOwnPhoto ? msg.mediaFile : hasParentPhoto ? parentMsg.mediaFile : null;

  const headerParts = [`🌹 [TIN GỐC ROSE] #${msg.id}`];
  if (parentMsg?.id) headerParts.push(`(Reply #${parentMsg.id})`);
  if (hasParentPhoto) headerParts.push('🖼️ Ảnh bài gốc');
  const header = headerParts.join(' ');

  const rawBody = String(msg?.text || '').trim();
  const lines = [header];
  if (rawBody) {
    lines.push(rawBody);
  } else if (photoFile) {
    lines.push('(Chỉ có hình ảnh, không kèm chữ)');
  }

  if (parentMsg?.id) {
    const parentBody = String(parentMsg.text || '').trim();
    if (parentBody) {
      const clipped = parentBody.length > 360 ? `${parentBody.slice(0, 360)}...` : parentBody;
      lines.push('', `↩️ Bài gốc #${parentMsg.id}:`, clipped);
    }
  }

  const fullText = lines.join('\n');
  const captionFits = fullText.length <= TELEGRAM_CAPTION_LIMIT;
  return {
    photoFile,
    hasOwnPhoto,
    hasParentPhoto,
    header,
    fullText,
    captionFits,
  };
}

async function sendRoseOriginalPost({ msg, parentMsg }, deps = {}) {
  const sendPhotoFn = deps.sendPhotoFn || sendTelegramPhoto;
  const sendMessageFn = deps.sendMessageFn || sendTelegramMessage;
  const formatted = formatRoseOriginalPost({ msg, parentMsg });

  if (!formatted.photoFile) {
    if (!String(msg?.text || '').trim()) return false;
    return sendMessageFn(formatted.fullText);
  }

  if (formatted.captionFits) {
    const ok = await sendPhotoFn(formatted.photoFile, formatted.fullText);
    if (!ok && formatted.fullText) {
      return sendMessageFn(formatted.fullText);
    }
    return ok;
  }

  // Long message (>1024 Telegram photo caption limit): send photo + header first, then full original text
  const photoOk = await sendPhotoFn(formatted.photoFile, `${formatted.header}\n(Toàn bộ nội dung gốc ở tin nhắn ngay bên dưới)`);
  const textOk = await sendMessageFn(formatted.fullText);
  return photoOk && textOk;
}

function formatRoseAnalysisNotice({ msg, parentMsg, extraction, crossCheck, addedShadow, skipRawSnippet = false }) {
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
    ...(!skipRawSnippet && rawSnippet ? [`• Nội dung gốc: "${rawSnippet}"`] : []),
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
      const enrichStr = addedShadow.enrichedParent ? ' · đã cập nhật TP/SL cho kèo gốc' : '';
      lines.push(`• 📝 Bài lặp lại cùng sóng trong 24h (nhắc lại kèo #${addedShadow.parentSignalMsgId}${lagStr}${enrichStr}, không đếm trùng Win Rate)`);
    } else {
      const modeTag =
        addedShadow.horizon === 'LONG_TERM'
          ? `🏔️ Giấy Dài hạn ${addedShadow.horizonDays || 90}d · SL đáy -${addedShadow.simSlPct || 25}%`
          : `⚡ Giấy Ngắn hạn ${addedShadow.horizonDays || 7}d · SL -${addedShadow.simSlPct || 10}%`;
      const pbTag = addedShadow.pullback?.limitPrice
        ? ` | 👀 Cách B Limit -8% tại ${addedShadow.pullback.limitPrice} (BE20 +20%➔+2%)`
        : '';
      const selQualified =
        addedShadow.bias === 'BEARISH' ||
        (addedShadow.bias === 'BULLISH' &&
          addedShadow.alignment === 'THUAN_PHA_TURTLE' &&
          addedShadow.horizon === 'LONG_TERM');
      const selTag = selQualified
        ? '🏆 ĐẠT CHUẨN Cách C (Chọn lọc)'
        : '🚫 Cách C LỌC BỎ (Ngược pha BTC / ngắn hạn)';
      lines.push(`• ${selTag}`);
      lines.push(`• 📝 Đã ghi sổ Shadow (Entry ${addedShadow.entryPrice}${lagStr} · ${modeTag}${pbTag}) & cập nhật Wiki · Gõ /rose xem bảng điểm`);
    }
  } else if (extraction.isMarketRelevant) {
    lines.push('• 📝 Đã lưu Wiki (tin tổng hợp/bình luận, không tính vào kèo đơn lẻ trên /rose)');
  } else {
    lines.push('• 💬 Tin bình luận/bên lề — không ghi vào sổ kèo /rose');
  }
  return lines.join('\n');
}

function formatReEntryPrice(v) {
  if (v === undefined || v === null || !Number.isFinite(Number(v))) return '?';
  const n = Number(v);
  if (n >= 100) return n.toFixed(1);
  if (n >= 1) return n.toFixed(3);
  if (n >= 0.01) return n.toFixed(5);
  return n.toFixed(6);
}

function formatRoseReEntryNotice({ type, reEntry }) {
  if (!reEntry) return '';
  const sym = String(reEntry.symbol || '').replace(/USDT$/, '');
  const dirText = reEntry.bias === 'BULLISH' ? 'LONG' : 'SHORT';
  const gen = reEntry.reEntryGen || 1;
  if (type === 'SPAWNED') {
    const tgtText = reEntry.targetLow
      ? `TP ${formatReEntryPrice(reEntry.targetLow)}${reEntry.targetHigh ? `–${formatReEntryPrice(reEntry.targetHigh)}` : ''}`
      : 'TP mở';
    return [
      `🔄 [ROSE SÓNG NỐI #${gen}] ${sym} (${dirText})`,
      `• Vừa chốt Trailing tại ${formatReEntryPrice(reEntry.trailExitRef)} (kèo gốc #${reEntry.rootMsgId})`,
      `• Tự động đặt canh hồi -10% tại ${formatReEntryPrice(reEntry.limitPrice)} trong 14 ngày (hủy nếu bay +25% vượt ${formatReEntryPrice(reEntry.runawayCancelPrice)})`,
      `• SL cấu trúc nếu khớp: -${reEntry.simSlPct}% (${formatReEntryPrice(reEntry.baseSlPrice)}) · ${tgtText}`,
    ].join('\n');
  }
  if (type === 'FILLED') {
    return [
      `🎯 [KHỚP SÓNG NỐI #${gen}] ${sym} (${dirText})`,
      `• Đã khớp Limit hồi -10% tại ${formatReEntryPrice(reEntry.entryPrice)}`,
      `• SL giấy -${reEntry.simSlPct}% (${formatReEntryPrice(reEntry.effectiveSlPrice)}) · Trailing bật ở +50%`,
    ].join('\n');
  }
  if (type === 'CLOSED') {
    const pnl = Number(reEntry.netPnlPct || 0);
    const icon = pnl > 0 ? '✅' : '🛑';
    return [
      `${icon} [CHỐT SÓNG NỐI #${gen}] ${sym} (${dirText})`,
      `• Vào ${formatReEntryPrice(reEntry.entryPrice)} ➔ Chốt ${formatReEntryPrice(reEntry.exitPrice)} (${reEntry.closeReason})`,
      `• Kết quả giấy ($100): ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}%`,
    ].join('\n');
  }
  if (type === 'MISSED') {
    const why = reEntry.closeReason === 'MISSED_RUNAWAY' ? 'Giá bay +25% không hồi' : 'Hết 14 ngày không về Limit';
    return [
      `💨 [HỦY CANH SÓNG NỐI #${gen}] ${sym} (${dirText})`,
      `• Lý do: ${why} (Limit ${formatReEntryPrice(reEntry.limitPrice)})`,
    ].join('\n');
  }
  return '';
}

module.exports = {
  sendTelegramMessage,
  sendTelegramPhoto,
  formatRoseOriginalPost,
  sendRoseOriginalPost,
  formatRoseAnalysisNotice,
  formatRoseReEntryNotice,
};
