'use strict';

const fs = require('node:fs');

const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

const JEV_MODEL = process.env.ROSE_JEV_MODEL || 'typesafe/jev-1.14';
const VISION_PRIMARY_MODEL = process.env.ROSE_VISION_MODEL || 'google/gemini-3-flash-preview';
const VISION_FALLBACK_MODEL = process.env.ROSE_VISION_FALLBACK_MODEL || 'qwen/qwen3-vl-235b-a22b-instruct';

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

function normalizeShortTicker(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return null;
  return cleaned.replace(/(USDT|USDC|USD|PERP|\.P)$/i, '') || cleaned;
}

function normalizeVisionExtraction(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const out = { ...parsed };
  if (out.primarySymbol) out.primarySymbol = normalizeShortTicker(out.primarySymbol);
  if (Array.isArray(out.symbols)) {
    out.symbols = Array.from(new Set(out.symbols.map(normalizeShortTicker).filter(Boolean)));
  }
  if (typeof out.timeframe === 'string' && out.timeframe.trim()) {
    out.timeframe = out.timeframe.trim().toUpperCase();
  }
  if (typeof out.targetLow === 'number' && typeof out.targetHigh === 'number' && out.targetLow > out.targetHigh) {
    [out.targetLow, out.targetHigh] = [out.targetHigh, out.targetLow];
  }
  return out;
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
      max_tokens: 1100,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`OpenRouter Vision ${model} HTTP ${res.status}: ${txt.slice(0, 180)}`);
  }
  const data = await res.json();
  const textOut = data?.choices?.[0]?.message?.content || '';
  const rawParsed = extractJsonObject(textOut);
  if (!rawParsed) {
    throw new Error(`Invalid JSON from ${model}: ${textOut.slice(0, 150)}`);
  }
  return {
    parsed: normalizeVisionExtraction(rawParsed),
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
    'Bạn là chuyên gia đọc chart TradingView & phân tích kỹ thuật crypto cho hệ thống theo dõi kênh Telegram Rose.',
    'Nhiệm vụ: quan sát THẬT KỸ toàn bộ hình ảnh (cả bài hiện tại và bài gốc nếu là tin reply) kết hợp caption và ngữ cảnh Wiki, sau đó trả về DUY NHẤT 1 JSON object hợp lệ.',
    '',
    'QUY TRÌNH QUÉT CHART BẮT BUỘC (làm tuần tự trước khi kết luận):',
    '1. ĐỌC MÃ COIN, GIÁ & KHUNG THỜI GIAN:',
    '   - Kiểm tra cả góc trên bên trái LẪN thanh công cụ phía dưới ảnh (VD: "ETHUSD 4H", "10D", "1D", "1M", "1h") để lấy chính xác `timeframe` viết hoa chuẩn ("1H", "4H", "1D", "3D", "10D", "1W", "1M").',
    '   - `primarySymbol` phải viết ngắn gọn chuẩn ticker gốc (VD: "BTC", "ETH", "ZEC", "FIGHT", "BLESS", KHÔNG kèm USD/USDT nếu là kèo 1 coin).',
    '   - ĐẾM CHÍNH XÁC TỪNG SỐ 0 SAU DẤU THẬP PHÂN: Với coin giá nhỏ dưới $1 (VD 0.05568, 0.01508, 0.00349), PHẢI đọc và đối chiếu cả dòng `O/H/L/C` góc trên trái, nhãn giá đỏ trên trục Y phải VÀ các vạch số liền kề (VD 0.20000, 0.10000, 0.05568) để tuyệt đối không thiếu hoặc thừa số 0 (không bao giờ đọc nhầm 0.05568 thành 0.55568).',
    '   - KHÔNG BỊA GIÁ/MÃ COIN: Chỉ điền `entryRef`/`targetLow`/`targetHigh` nếu nhìn thấy rõ con số trên ảnh chart/bảng thực tế; KHÔNG điền giá trị vốn hóa (Market Cap như 320M$) vào `entryRef`. Nếu là tin reply chỉ có chữ bâng quơ (không có ảnh kèm theo và không tìm thấy bài gốc) => KHÔNG được suy đoán mã coin hay bịa giá từ Wiki/trí nhớ sẵn có.',
    '2. KIỂM TRA ĐẢO TRỤC Y & THANG LOG:',
    '   - So sánh GIÁ TRỊ SỐ TRÊN CÙNG và SỐ DƯỚI CÙNG trên trục Y của riêng khung nến giá (bỏ qua khung phụ OI/Volume bên dưới):',
    '     + CHỈ ĐƯỢC đặt `axisOrientation = "inverted"` KHI VÀ CHỈ KHI số trên cùng NHỎ HƠN HẲN số dưới cùng (VD: trên cùng=5,350 < dưới cùng=140,000) hoặc caption ghi "Rotate your screen".',
    '     + Nếu số trên cùng LỚN HƠN số dưới cùng (VD: trên=76,000 > dưới=37,850, hay trên=156,000 > dưới=25,650) => BẮT BUỘC đặt `axisOrientation = "normal"`, TUYỆT ĐỐI không được suy đoán là trục đảo ngược!',
    '     + CẢNH BÁO CHO CHART ĐẢO NGƯỢC THẬT (`inverted`): Mọi chuyển động đi LÊN TRÊN màn hình là GIÁ ĐANG GIẢM SÂU VỀ PHÍA 0 (BEARISH — thủng hỗ trợ hướng về các con số nhỏ hơn ở nửa trên ảnh)! Đọc nến từ TRÁI sang PHẢI: nếu cụm nến mới nhất bên phải đang đi LÊN về phía số nhỏ hơn (VD từ 110,000 lên sát 49,571 trên trục) và chọc qua đường trendline => giá thực tế ĐÃ RƠI THỦNG HỖ TRỢ (BEARISH), tuyệt đối KHÔNG gọi là phá kháng cự hay BULLISH.',
    '     + Nếu trục Y theo thang Log (khoảng cách từ 1,400 xuống 400 trông nhỏ nhưng giá trị giảm sâu ~70%), phải đọc đúng giá trị số thực trên trục Y.',
    '3. QUÉT TOÀN BỘ VÙNG VẼ TAY & ĐỊNH VỊ CÂY NẾN HIỆN TẠI (`drawnZones`):',
    '   - Liệt kê TẤT CẢ hộp chữ nhật tô màu (hồng/đỏ/xanh/vàng), đường xu hướng/tam giác, các chấm tròn, và mũi tên vẽ tay ở MỌI CAO ĐỘ từ đỉnh ảnh xuống tận đáy trục Y.',
    '   - TUYỆT ĐỐI KHÔNG dừng lại ở vùng giá gần giá hiện tại nhất! Nếu giá hiện tại đã đâm thủng xuống dưới một hộp hồng phía trên (`broken_resistance`), PHẢI nhìn xuống phía dưới trục Y xem có hộp mục tiêu/hỗ trợ thứ hai nào nằm sâu bên dưới hay không (VD hộp hồng quanh 380–440 USD hoặc 40,700–43,200).',
    '   - ĐƯỜNG VẼ NHIỀU NHỊP (CHỮ U / CHỮ V / NEXT PHASE) & ĐÁY ĐÃ CHẠM XONG HỘP HỖ TRỢ: Luôn kiểm tra chỉ số `O / H / L / C` góc trên bên trái và vị trí CÂY NẾN CUỐI CÙNG (`entryRef`) trên Ảnh 1! Nếu râu nến gần nhất (`Low`) ĐÃ CHỌC CHẠM XONG vào hộp hồng bên dưới rồi rút chân lên (VD `L41,000 C46,750` chạm xong hộp hồng `40k–42.5k`) — đặc biệt khi caption mang thì quá khứ như *"We saw what was coming"* ("chúng ta đã thấy trước cú sập này") — thì cú rơi đó ĐÃ XẢY RA XONG RỒI (`support`, KHÔNG gán hộp đó làm target giảm tương lai và KHÔNG nói "đang rơi về 40k"!). Tương tự với đường vẽ chữ U/V (VD #16970): nhánh bên trái đã chạm đáy xong thì `bias` hiện tại PHẢI theo nhánh mũi tên đi tiếp về bên phải (`BULLISH` hướng lên `58,000–61,500`)!',
    '   - CHART GHÉP 2 KHUNG SO SÁNH FRACTAL (VD: Trái = BTC vs Phải = TSLA 2022; hoặc Trái = ZEC vs Phải = EVAA Wave 5 đã chạy xong):',
    '     + Khung BÊN TRÁI là trọng tâm (`primarySymbol`). Khung BÊN PHẢI chỉ là MẪU FRACTAL THAM KHẢO, tuyệt đối KHÔNG mô tả coin khung phải như một kèo đang breakout cùng lúc.',
    '     + Đọc phần SAU điểm chạm đáy trên fractal bên phải: ở `#16976`, sau khi `TSLA` chạm hộp hồng `100–108`, đồ thị `TSLA` **bật tăng dựng đứng gấp 2.5–3 lần**, còn `BTC` vừa chạm `L41,000` (trong hộp hồng) rút lên `46,750` => ý nghĩa tiếp theo trên chart là **đã hoàn thành cú sập giống TSLA, chuẩn bị pha hồi/tạo đáy (`BULLISH`, không phải `BEARISH`)**!',
    '     + Kiểm tra kỹ vị trí nến hiện tại so với đường trendline chéo: nếu nến vẫn nằm DƯỚI đường trendline giảm (VD ZEC 853 đang dưới trendline ~900–950) => ghi rõ là "đang tiệm cận breakout", KHÔNG nói sai là "đã phá vỡ rồi".',
    '4. QUY TẮC GÁN `targetLow`, `targetHigh`, `supportOrInvalidation`:',
    '   - CHỈ điền `targetLow`/`targetHigh` nếu trên ảnh thực sự có MŨI TÊN VẼ TAY hoặc HỘP MỤC TIÊU CHƯA CHẠM tới vùng đó. Nếu chart chỉ vẽ vòng cung đánh dấu đáy (như 3 đáy PEPE) hoặc chart fractal không vẽ mũi tên mục tiêu => ĐỂ `targetLow = null, targetHigh = null` (KHÔNG tự lấy đỉnh cũ hay hộp đã chạm xong làm target!).',
    '   - Nếu `bias === "BULLISH"`: `targetLow` và `targetHigh` PHẢI nằm PHÍA TRÊN `entryRef` (nơi mũi tên hướng lên chỉ tới, VD `[58000, 61500]`); tuyệt đối KHÔNG đưa vùng đáy hỗ trợ phía dưới (`40,500`) vào `targetLow` — hãy đưa đáy hỗ trợ đó vào `supportOrInvalidation`.',
    '   - Nếu `bias === "BEARISH"` và trên chart có mũi tên hướng xuống hoặc hộp hỗ trợ/mục tiêu CHƯA BỊ CHẠM nằm BÊN DƯỚI `entryRef` (hoặc trong bài gốc được reply): `targetLow` và `targetHigh` là vùng ĐÍCH HƯỚNG TỚI bên dưới (với chart đảo ngược thì vùng số nhỏ hơn ở nửa trên ảnh), KHÔNG lấy hộp kháng cự đã thủng ở phía trên! Đưa vùng đã bị thủng/mức vô hiệu vào `supportOrInvalidation`.',
    '5. PHÂN LOẠI `kind`:',
    '   - `"directional_call"`: Có nhận định xu hướng rõ ràng cho 1 coin giao dịch cụ thể (`BTC`, `ETH`, `ZEC`, `BLESS`, `PEPE`...) dựa trên chart/setup/bảng OI (kể cả caption trống nhưng có mũi tên/vùng vẽ rõ, HOẶC tin reply kèm CHART MỚI đánh dấu nhịp tiếp theo rõ ràng như "Broken-down Nightmare days ahead #ETH" hoặc "Be ready for next phase ?").',
    '   - `"market_snapshot"`: Ảnh bảng giá nhiều coin ("Bloodbath weekend", bảng Volume 24h), HOẶC biểu đồ chỉ số thị phần/tổng vốn hóa (`BTC.D`, `BTCD`, `USDT.D`, `TOTAL`, `TOTAL2`, `OTHERS`) không phải kèo giao dịch 1 coin đơn lẻ.',
    '   - `"thread_update"`: Tin reply cập nhật trạng thái/khoe dự báo đã diễn ra (*"We saw what was coming"*, *"Interesting 😘"*, *"V-shape next"*, *"alright"*, emoji `🤔🤔🤔`, khoe lãi `+70%`, `x7`, `320M$ Mc`) gắn với kịch bản cũ. QUY TẮC CỨNG: Nếu tin nhắn hiện tại KHÔNG có ảnh mới (`hasPhoto=false`) và reply một bài cũ (đặc biệt bài gốc đã đăng nhiều giờ/ngày trước), TUYỆT ĐỐI PHẢI xếp là `"thread_update"`, KHÔNG BAO GIỜ biến chart cũ `[ẢNH 2]` thành một `"directional_call"` mới ở giá hiện tại!',
    '   - `"commentary"`: Tin tức bên lề, meme, bình luận KOL (VD: tweet Elon Musk, quảng cáo chung chung) không phải tín hiệu phân tích kỹ thuật.',
    '',
    'Schema JSON bắt buộc (điền tuần tự đúng các trường):',
    '{',
    '  "axisOrientation": "normal" | "inverted" | "not_applicable",',
    '  "drawnZones": [',
    '    { "role": "target" | "broken_resistance" | "support" | "pattern" | "arrow_tip", "low": number | null, "high": number | null, "note": string }',
    '  ],',
    '  "isMarketRelevant": boolean,',
    '  "kind": "directional_call" | "market_snapshot" | "thread_update" | "commentary",',
    '  "primarySymbol": string | null,',
    '  "symbols": string[],',
    '  "timeframe": string | null,',
    '  "entryRef": number | null,',
    '  "targetLow": number | null,',
    '  "targetHigh": number | null,',
    '  "supportOrInvalidation": number | null,',
    '  "bias": "BULLISH" | "BEARISH" | "NEUTRAL",',
    '  "confidence": number,',
    '  "summaryVi": string, // Tóm tắt ngắn gọn 1-2 câu tiếng Việt những gì nhìn thấy trên chart/tin nhắn',
    '  "reasoningVi": string // Giải thích ngắn lý do rút ra bias (OI tăng khi giảm, mũi tên chỉ vùng giá, trục lật ngược...)',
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
    contentParts.push({ type: 'text', text: '[ẢNH 1 — ẢNH CỦA TIN NHẮN HIỆN TẠI MỚI NHẤT]' });
    contentParts.push({ type: 'image_url', image_url: { url: curImg } });
  }
  const parentImg = parentMsg ? encodeImageDataUrl(parentMsg.mediaFile) : null;
  if (parentImg) {
    contentParts.push({ type: 'text', text: '[ẢNH 2 — ẢNH BÀI GỐC CŨ TRƯỚC ĐÂY (chỉ dùng đối chiếu bối cảnh, ưu tiên vị trí nến hiện tại ở Ảnh 1)]' });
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
