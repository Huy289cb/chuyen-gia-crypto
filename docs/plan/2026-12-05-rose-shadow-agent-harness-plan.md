# Kế Hoạch Kiến Trúc & Triển Khai: Rose Shadow Agent Harness (`Jev + Karpathy Second Brain + OpenRouter Vision`)

> **Ngày lập kế hoạch**: 05/12/2026 08:31 ICT (Cập nhật triển khai Phase 0–4: 05/12/2026 11:15 ICT)  
> **Trạng thái**: **Phase 0–4 ĐÃ TRIỂN KHAI & CHẠY LIVE SHADOW (`crypto-rose-agent` dùng GramJS + `typesafe/jev-1.14` + `gemini-2.5-flash-lite`) · Phase 5–7 là Roadmap dài hạn**  
> **Phạm vi**: Xây dựng tiến trình Agent Harness độc lập (`crypto-rose-agent` trên PM2) nghe tin nhắn kênh `Rose 🌹` (`-1001127985395`) qua Telegram, phân tích đối chiếu với `Turtle15 Dual L/S v2.1.0`, lưu trí nhớ dài hạn dạng Markdown Wiki (Karpathy Second Brain), và chấm điểm hiệu quả trên giấy (Shadow Paper Ledger).

---

## 1. Mục Tiêu & Nguyên Tắc An Toàn Tuyệt Đối

1. **Cách ly 100% khỏi vốn thật (`crypto-hybrid-live`)**:
   - `crypto-rose-agent` chạy trong tiến trình PM2 riêng, **chỉ có quyền đọc** (`read-only`) dữ liệu thị trường Binance và `data/portfolio-live/.../worker-status.json`.
   - **Tuyệt đối không** có quyền đặt lệnh, hủy lệnh, hay sửa đổi logic vào/ra lệnh của `Turtle15 Dual L/S v2.1.0`.
2. **Tối ưu tài nguyên VPS (`956 MiB` RAM tổng, `~359 MiB` available)**:
   - Không chạy Local LLM, không Vector DB (Chroma/Qdrant), không spawn CLI nặng (`agy`) cho mỗi tin nhắn.
   - Harness chạy thuần Python/Node.js gọi HTTPS OpenRouter + đọc/ghi Markdown trên ổ cứng (`26 GB` trống), đặt trần PM2 `max_memory_restart: "120M"` (mục tiêu thực tế `~35–50 MB` RAM).
3. **Kiểm chứng định lượng trung thực (No Hype / No Survivorship Bias)**:
   - Mọi tin nhắn và ảnh gốc từ Rose được lưu bất biến (`raw/`) ngay tại thời điểm nhận, tính PnL giả lập có trừ phí Taker (`0.055%` mỗi chiều), trượt giá mô phỏng, và đối chiếu trạng thái khớp giá thực tế trên Binance.

---

## 2. Kiến Trúc 5 Lớp Của `crypto-rose-agent`

```text
[Telegram Channel/Bot Rose]
        │ (real-time MTProto event)
        ▼
1. Ingest Layer (Telethon Read-Only) ──► lưu bất biến vào data/rose-brain/raw/YYYY-MM-DD/
        │
        ▼
2. System-1 Gate (Jev: typesafe/jev-latest via OpenRouter /api/alpha/decisions)
   ├── noise / quảng cáo / chào hỏi ──► bỏ qua ($0 tiếp theo)
   └── new_signal / update_signal   ──► tiếp tục tầng 3
        │ (fallback JSON prompt qua Gemini Flash Lite nếu alpha endpoint lỗi)
        ▼
3. System-2 Vision & Extractor (OpenRouter: google/gemini-2.5-flash-lite / qwen3-vl)
   └── bóc tách ảnh chart + text thành JSON chuẩn:
       { symbol, side, entries[], sl, tps[], timeframe, confidence, notes }
        │
        ▼
4. Karpathy Second Brain (data/rose-brain/wiki/*.md)
   ├── Đọc trước: wiki/sources/rose.md + wiki/coins/<SYMBOL>.md
   └── Cập nhật sau: thêm nguồn mới, cập nhật wiki/index.md & wiki/log.md
        │
        ▼
5. Shadow Tracker & Telegram Reporter
   ├── Đối chiếu Turtle v2.1.0 (BTC regime, EMA20/50, Donchian 15d, VolRatio, Funding)
   ├── Gửi báo cáo phân tích tức thì về nhóm Telegram quản trị
   └── Theo dõi nến/giá Binance mỗi 1 phút -> chấm điểm PENDING / ACTIVE / TP / SL / EXPIRED
```

---

## 3. Cấu Trúc Thư Mục `Karpathy Second Brain` (`backend/data/rose-brain/`)

```text
backend/data/rose-brain/
├── SCHEMA.md                 # Quy tắc bảo trì Wiki cho Agent Harness
├── shadow-ledger.json        # Sổ cái Shadow (trạng thái từng kèo, PnL giả lập, Win Rate)
├── raw/                      # Tầng 1: Bất biến (không bao giờ chỉnh sửa)
│   └── YYYY-MM-DD/
│       ├── msg_<id>.json     # Metadata + raw text + timestamp nhận
│       └── msg_<id>.jpg      # Ảnh chart gốc (nếu có)
└── wiki/                     # Tầng 2: Do Agent Harness tự biên soạn & liên kết
    ├── index.md              # Mục lục tổng (các coin, thống kê nhanh)
    ├── log.md                # Nhật ký append-only: [YYYY-MM-DD HH:MM] INGEST / CLOSE / LINT
    ├── sources/
    │   └── rose.md           # Hồ sơ tổng hợp phong độ Rose theo pha BTC (Bull/Bear/Neutral)
    └── coins/
        └── <SYMBOL>.md       # Lịch sử nhận định & kết quả từng mã (VD: ETHUSDT.md)
```

---

## 4. Lộ Trình Triển Khai Chi Tiết (5 Giai Đoạn)

### Phase 0 — Chuẩn Bị & Smoke Test API (Không đụng hệ thống chạy thật)
- **Đầu vào cần từ người dùng**:
  1. Nick Telegram phụ (đã join sẵn kênh/group hoặc mở chat với Rose).
  2. `TELEGRAM_API_ID` và `TELEGRAM_API_HASH` (tạo tại `my.telegram.org`).
  3. Username / tên chính xác của nguồn Rose + **1–2 tin nhắn / ảnh mẫu** thực tế.
- **Công việc kỹ thuật**:
  - Viết script smoke test nhỏ (`scripts/smoke-rose-openrouter.py`) gọi thử:
    * OpenRouter `/api/alpha/decisions` (`typesafe/jev-latest`) kiểm tra phân loại `noul`/`choice`/`score`.
    * OpenRouter `/api/v1/chat/completions` (`google/gemini-2.5-flash-lite` và/hoặc `qwen/qwen3-vl-8b-instruct`) đọc thử 1 ảnh chart mẫu ra JSON chuẩn.
  - Chốt model chính + fallback model (nếu endpoint alpha của Jev thay đổi hoặc hạn chế theo account).

### Phase 1 — Khởi Tạo `rose-brain/` & Bộ Quản Lý Wiki (`wiki_manager`)
- Tạo thư mục `backend/data/rose-brain/{raw,wiki/sources,wiki/coins}` cùng `SCHEMA.md`, `wiki/index.md`, `wiki/log.md`, `wiki/sources/rose.md`, và `shadow-ledger.json`.
- Viết module đọc/ghi nguyên tử (`atomic write`) cho JSON ledger và Markdown Wiki, đảm bảo:
  - Không bao giờ sửa file trong `raw/`.
  - Tự tạo/cập nhật `wiki/coins/<SYMBOL>.md` bằng Wikilinks (`[[ETHUSDT]]`, `[[rose]]`).
  - Giới hạn kích thước context đọc vào prompt (`index.md` + `sources/rose.md` + 1 file coin liên quan) để tránh phình token.

### Phase 2 — Bộ Thu Thập `Telethon` Read-Only (`ingest`)
- Cài `telethon` trong virtualenv nhẹ riêng (`backend/.venv-rose` hoặc pip user) để không xung đột dependencies khác.
- Tạo script xác thực tạo `.session` 1 lần (lưu tại `backend/data/rose-brain/.rose.session`, phân quyền `chmod 600`, thêm vào `.gitignore` để tuyệt đối không lọt lên Git).
- Listener chỉ bắt sự kiện `NewMessage` từ đúng `ROSE_SOURCE_CHAT` được cấu hình, hỗ trợ text + ảnh + album, đẩy ngay vào `raw/` và hàng đợi xử lý.

### Phase 3 — Agent Harness Pipeline (`Jev Gate -> Vision Extractor -> Wiki + Cross-Check`)
- **Tầng Lọc Rule + Jev (`System 1`)**:
  - Lọc thô rule-based trước (bỏ tin rỗng/quá ngắn không ảnh).
  - Gọi Jev (`typesafe/jev-latest`) phân loại `is_signal` (`noul`), `action_type` (`new_entry | update_tp_sl | close_call | commentary`), `confidence`.
- **Tầng Bóc Tách (`System 2`)**:
  - Gọi `OpenRouter Vision` kèm `raw` text/ảnh để chuẩn hóa thành JSON kèo (`symbol`, `side`, `entry_min`, `entry_max`, `sl`, `tps`, `validity_hours`).
  - Đối chiếu chuẩn tên cặp hợp đồng trên Binance Futures (`exchangeInfo`, ví dụ tự map `PEPE` ➔ `1000PEPEUSDT` nếu có).
- **Tầng Đối Chiếu `Turtle v2.1.0` & Gửi Telegram**:
  - Đọc `worker-status.json` + gọi API công khai Binance lấy giá hiện tại, `EMA20/EMA50`, `Donchian 15d`, `VolRatio`, `Funding Rate`.
  - Gửi bản tin phân tích gọn chuẩn mobile về nhóm Telegram quản trị (ghi rõ: kèo Rose thuận hay ngược pha `BTC` của `v2.1.0`, funding có bất lợi không, lịch sử gần đây trong `wiki/sources/rose.md`).

### Phase 4 — Shadow Paper Tracker, Lệnh `/rose` & Vận Hành PM2
- **Shadow Tracker (vòng lặp 60s)**:
  - Theo dõi giá Binance Futures (`ticker/price` hoặc `klines 1m`):
    * `PENDING` ➔ `ACTIVE` khi giá chạm vùng Entry (có kiểm tra không nhập quá trễ).
    * `ACTIVE` ➔ `TP1 / TP2 / SL / EXPIRED` (giả định bảo thủ: nếu cùng nến 1m chạm cả SL và TP thì tính chạm SL trước).
    * Tính Net PnL % & giả lập theo size chuẩn `$100` (trừ phí `0.055% × 2 = 0.11%` + ước tính trượt giá).
  - Tự động gọi hàm cập nhật `wiki/sources/rose.md`, `wiki/coins/<SYMBOL>.md`, và `wiki/log.md` mỗi khi kèo đóng.
- **Lệnh Telegram `/rose` (tích hợp nhẹ vào `hybrid-live-notice.ts`)**:
  - Đọc `data/rose-brain/shadow-ledger.json` để trả lời nhanh tổng số kèo, Win Rate, Profit Factor, Net PnL giả lập và các kèo đang mở.
- **Đóng gói PM2 (`ecosystem.config.cjs`)**:
  - Thêm app `crypto-rose-agent` với `max_memory_restart: "120M"`, log riêng tại `logs/rose-agent-out.log` và `logs/rose-agent-error.log`.

---

## 5. Tiêu Chí Đánh Giá Sau 30 Ngày Chạy Shadow

Không được kết nối kết quả của Rose vào tiền thật cho tới khi thỏa **toàn bộ 4 điều kiện**:
1. Tối thiểu **`>= 30` kèo** đã đóng kết quả rõ ràng (`TP/SL`) trong sổ `shadow-ledger.json`.
2. **Profit Factor sau phí & trượt giá `>= 1.30`** và Net PnL giả lập dương thực chất (không phụ thuộc 1–2 kèo outlier).
3. Có giá trị gia tăng rõ rệt hoặc không làm giảm hiệu suất khi đối chiếu cùng `Turtle15 Dual L/S v2.1.0`.
4. Tiến trình `crypto-rose-agent` chạy ổn định trên VPS (`< 80 MB` RAM, không gây OOM hay gián đoạn `crypto-hybrid-live`).

---

## 6. Roadmap Mở Rộng Dài Hạn: Autonomous System Maintainer (Chưa Implement)

Sau khi giai đoạn **Rose Shadow (Phase 0–4)** vận hành ổn định trên VPS (`956 MiB` RAM), kiến trúc Agent Harness (`Jev + Karpathy Second Brain + OpenRouter`) có thể mở rộng dần thành **Agent tự giám sát & bảo trì toàn hệ thống** theo 3 nấc kiểm soát rủi ro tăng dần:

### Phase 5 — Autonomous Ops Observer (Giám Sát & Chẩn Đoán Chủ Động · Read-Only)
- **Mục tiêu**: Mở rộng "tai mắt" của Agent sang theo dõi sức khỏe toàn hệ thống thay vì chỉ đọc kênh Rose.
- **Phạm vi theo dõi**:
  - Trạng thái PM2 (`crypto-hybrid-live`, `crypto-telegram-bot`, `crypto-api`), mức RAM/Swap/Disk của VPS.
  - Độ tươi dữ liệu `worker-status.json` (`lastObservedAt`), tần suất lỗi Binance (`-1003`/`-1007`), lỗi gửi tin Telegram (`telegram_delivery_unconfirmed`), và sai lệch đối soát vị thế.
- **Tích lũy Second Brain (`wiki/ops/`)**:
  - Agent ghi chép các sự cố, nguyên nhân gốc rễ và cách xử lý vào `wiki/ops/incidents.md` và `wiki/ops/system-health.md` để không lặp lại lỗi cũ.
  - Tự động gửi cảnh báo sớm + tóm tắt chẩn đoán về Telegram khi phát hiện bất thường.

### Phase 6 — Safe Auto-Remediation (Tự Phục Hồi Hạ Tầng Theo Whitelist)
- **Mục tiêu**: Tự xử lý nhanh các sự cố vận hành lặp lại mà không cần đánh thức người dùng giữa đêm.
- **Cơ chế an toàn (`Jev` Confidence Gate + Whitelist)**:
  - Chỉ cho phép thực thi **các hành động hạ tầng nằm trong whitelist cứng** (ví dụ: restart `crypto-telegram-bot` khi kẹt polling, xoay vòng/dọn log đầy ổ đĩa, kích retry thông báo Telegram lỗi tạm thời).
  - **Giới hạn bất biến**: Không tự ý đóng/mở vị thế giao dịch thật hoặc thay đổi tham số rủi ro của `crypto-hybrid-live`; mọi thao tác chạm tới worker trade phải có kiểm tra vị thế mở và log audit đầy đủ.

### Phase 7 — Code Maintenance & Research Copilot (Tự Đề Xuất Vá Lỗi & Kiểm Toán)
- **Mục tiêu**: Agent đóng vai kỹ sư bảo trì & nghiên cứu định lượng bán tự động, dựa trên kho tri thức `wiki/` tích lũy nhiều tháng.
- **Quy trình khép kín an toàn**:
  1. Phát hiện lỗi lặp lại trong log hoặc cơ hội cải tiến chiến lược/vận hành.
  2. Tự soạn bản vá/thử nghiệm trên **nhánh tách biệt hoặc thư mục kiểm thử**, chạy đủ `npm run build`, unit tests (`vitest`), và script kiểm toán định lượng Python.
  3. **Human-in-the-loop Gate**: Chỉ gửi báo cáo kèm kết quả test/backtest & tóm tắt thay đổi lên Telegram để **người dùng phê duyệt** trước khi merge hoặc deploy lên bản live.

