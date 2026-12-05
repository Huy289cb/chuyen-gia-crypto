'use strict';

const fs = require('node:fs');

const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

const JEV_MODEL = process.env.ROSE_JEV_MODEL || 'typesafe/jev-1.14';
const VISION_PRIMARY_MODEL = process.env.ROSE_VISION_MODEL || 'google/gemini-2.5-flash-lite';
const VISION_FALLBACK_MODEL = process.env.ROSE_VISION_FALLBACK_MODEL || 'qwen/qwen3-vl-8b-instruct';

function getApiKey() {
  const key = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!key) throw new Error('OPENROUTER_API_KEY is not configured');
  return key;
}

/**
 * System-1 Gate via OpenRouter Decisions API (Jev).
 * Never drops replies or messages with photos without inspection.
 */
async function classifyWithJev({ text, hasPhoto, isReply, parentText }) {
  const apiKey = getApiKey();
  const payload = {
    model: JEV_MODEL,
    state: {
      message_text: (text || '').slice(0, 1000),
      has_chart_image: Boolean(hasPhoto),
      is_reply_to_previous_post: Boolean(isReply),
      replied_parent_text: (parentText || '').slice(0, 500),
    },
    questions: {
      is_market_relevant: {
        type: 'noul',
        instructions: 'Is this Telegram post (or reply to an earlier chart post) relevant to crypto market direction, coin setups, OI/volume analysis, or tracking an earlier prediction?',
        criteria: {
          true: 'Contains a chart image, coin ticker/hashtag, market bias, OI/volume screenshot, or is a reply updating an earlier prediction.',
          false: 'Pure off-topic spam, referral promo, or standalone non-market greeting with no image and no reply context.',
        },
      },
      msg_kind: {
        type: 'choice',
        instructions: 'Classify the post category for a crypto trading channel.',
        criteria: {
          chart_bias: 'Chart screenshot or text pointing out directional bias, targets, or support/resistance for specific coin(s).',
          market_snapshot: 'Exchange market table, volume/OI list, or macro market sentiment alert.',
          thread_update: 'Reply referencing an earlier forecast or chart call.',
          noise: 'Non-actionable promo or irrelevant chatter.',
        },
      },
    },
  };

  try {
    const res = await fetch(OPENROUTER_DECISIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        error: `Jev HTTP ${res.status}: ${errText.slice(0, 160)}`,
        isRelevant: Boolean(hasPhoto || isReply),
        kind: isReply ? 'thread_update' : 'chart_bias',
      };
    }

    const data = await res.json();
    const noulScore = Number(data?.answers?.is_market_relevant?.noul ?? 0.5);
    const choiceMap = data?.answers?.msg_kind?.choices || data?.answers?.msg_kind?.choice || null;
    let bestKind = isReply ? 'thread_update' : 'chart_bias';
    if (typeof data?.answers?.msg_kind?.answer === 'string') {
      bestKind = data.answers.msg_kind.answer;
    } else if (choiceMap && typeof choiceMap === 'object') {
      const sorted = Object.entries(choiceMap).sort((a, b) => Number(b[1]) - Number(a[1]));
      if (sorted.length > 0) bestKind = sorted[0][0];
    }

    // Hard safety rule: replies and images are NEVER silently dropped by System-1
    const isRelevant = Boolean(hasPhoto || isReply || noulScore >= 0.35);
    return {
      ok: true,
      model: data?.model || JEV_MODEL,
      noulScore,
      kind: bestKind,
      isRelevant,
      costUsd: Number(data?.usage?.cost || 0),
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      isRelevant: Boolean(hasPhoto || isReply),
      kind: isReply ? 'thread_update' : 'chart_bias',
    };
  }
}

function encodeImageDataUrl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const b64 = fs.readFileSync(filePath).toString('base64');
  return `data:image/jpeg;base64,${b64}`;
}

function extractJsonObject(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callVisionModel(model, contentParts) {
  const apiKey = getApiKey();
  const res = await fetch(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://download-money-moi.vercel.app',
      'X-Title': process.env.OPENROUTER_APP_TITLE || 'chuyen-gia-crypto-rose-agent',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: contentParts }],
      temperature: 0.1,
      max_tokens: 700,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`OpenRouter Vision ${model} HTTP ${res.status}: ${txt.slice(0, 180)}`);
  }
  const data = await res.json();
  const textOut = data?.choices?.[0]?.message?.content || '';
  const parsed = extractJsonObject(textOut);
  if (!parsed) {
    throw new Error(`Invalid JSON from ${model}: ${textOut.slice(0, 150)}`);
  }
  return {
    parsed,
    model: data?.model || model,
    costUsd: Number(data?.usage?.cost || 0),
  };
}

/**
 * System-2 Extractor using OpenRouter Vision.
 * Reads chart screenshots (and parent thread chart if reply) + Wiki memory.
 */
async function extractRoseWithVision({ msg, parentMsg, wikiContext, jevResult }) {
  const promptText = [
    'Bạn là chuyên gia phân tích kỹ thuật crypto & đọc dữ liệu kênh Telegram Rose.',
    'Nhiệm vụ: đọc kỹ tin nhắn mới (và bài gốc + ảnh gốc nếu đây là tin reply), đối chiếu với trí nhớ Wiki bên dưới, và trả về DUY NHẤT 1 JSON object hợp lệ.',
    '',
    'Lưu ý quan trọng về kênh Rose:',
    '- Rose thường đăng ảnh chart TradingView có vẽ tay mũi tên/vùng giá (hồng/xanh/đỏ) hoặc ảnh bảng Volume/Open Interest kèm caption cực ngắn.',
    '- Nếu là tin reply (kể cả chỉ có emoji như 🤔🤔🤔), phải kết hợp với bài gốc để hiểu Rose đang nhắc lại kịch bản nào.',
    '- Không bịa giá nếu ảnh không có; chỉ điền số nhìn thấy rõ trên trục giá/mũi tên/bảng.',
    '- Chú ý: nếu ảnh bị lật ngược ("Rotate your screen"), hãy đọc đúng xu hướng giá thực trên trục số.',
    '',
    'Schema JSON bắt buộc:',
    '{',
    '  "isMarketRelevant": boolean,',
    '  "kind": "directional_call" | "market_snapshot" | "thread_update" | "commentary",',
    '  "primarySymbol": string | null, // Ticker ngắn gọn viết hoa, VD: "BTC", "ETH", "ZEC", "SOL" (hoặc null nếu toàn thị trường)',
    '  "symbols": string[], // Danh sách các ticker được nhắc hoặc nổi bật trong ảnh/bảng',
    '  "bias": "BULLISH" | "BEARISH" | "NEUTRAL",',
    '  "timeframe": string | null, // VD: "1D", "1h", "1M"',
    '  "entryRef": number | null, // Giá hiện tại thấy trên chart/bảng của primarySymbol',
    '  "targetLow": number | null, // Vùng mục tiêu thấp nhất vẽ bằng mũi tên/hộp (nếu có)',
    '  "targetHigh": number | null, // Vùng mục tiêu cao nhất vẽ bằng mũi tên/hộp (nếu có)',
    '  "supportOrInvalidation": number | null, // Vùng hỗ trợ/kháng cự đáng chú ý (nếu có)',
    '  "confidence": number, // 0.0 đến 1.0',
    '  "summaryVi": string, // Tóm tắt ngắn gọn 1-2 câu tiếng Việt những gì nhìn thấy trên chart/tin nhắn',
    '  "reasoningVi": string // Giải thích ngắn lý do rút ra bias (OI tăng khi giảm, mũi tên chỉ vùng giá, đi ngược thị trường...)',
    '}',
    '',
    `Phân loại sơ bộ từ Jev (System 1): kind=${jevResult?.kind || 'unknown'}, score=${jevResult?.noulScore ?? 'N/A'}`,
    '',
    '=== NGỮ CẢNH WIKI HIỆN CÓ ===',
    wikiContext || '(Chưa có dữ liệu cũ)',
    '',
    '=== TIN NHẮN HIỆN TẠI ===',
    `ID: #${msg.id} | Thời gian UTC: ${msg.dateIso}`,
    `Caption/Text: ${msg.text || '(Không có chữ)'}`,
  ];

  if (parentMsg) {
    promptText.push(
      '',
      '=== BÀI GỐC ĐƯỢC REPLY ===',
      `Parent ID: #${parentMsg.id} | Thời gian UTC: ${parentMsg.dateIso}`,
      `Parent Text: ${parentMsg.text || '(Không có chữ)'}`
    );
  }

  const contentParts = [{ type: 'text', text: promptText.join('\n') }];
  const curImg = encodeImageDataUrl(msg.mediaFile);
  if (curImg) {
    contentParts.push({ type: 'image_url', image_url: { url: curImg } });
  }
  const parentImg = parentMsg ? encodeImageDataUrl(parentMsg.mediaFile) : null;
  if (parentImg) {
    contentParts.push({ type: 'image_url', image_url: { url: parentImg } });
  }

  try {
    return await callVisionModel(VISION_PRIMARY_MODEL, contentParts);
  } catch (primaryErr) {
    console.warn(`[OpenRouter] Primary Vision failed (${primaryErr.message}), falling back to ${VISION_FALLBACK_MODEL}`);
    return await callVisionModel(VISION_FALLBACK_MODEL, contentParts);
  }
}

module.exports = {
  classifyWithJev,
  extractRoseWithVision,
};
