# Phiên Bản Chính Thức v2.1.0 — Turtle15 Dual L/S (`O2+O3_R3.5% @4h`)
=============================================================================

> **Ngày phát hành & Kiểm toán Độc lập**: 28/11/2026 08:30 ICT (Triển khai lõi `v2.1.0` lúc `02:36 ICT`, bổ sung hardening & kiểm toán `08:30 ICT`)  
> **Trạng thái**: Đã triển khai và vận hành trực tiếp trên Binance Futures Mainnet  
> **Dịch vụ PM2 Online**: `crypto-hybrid-live` (ID `6`), `crypto-telegram-bot` (ID `9`), `crypto-api` (ID `0`)  
> **Module Chiến lược Lõi**: `backend/src/portfolio/turtle-dual-strategy.ts`

---

## 1. Nâng Cấp Kiến Trúc Từ `v2.0.0` ➔ `v2.1.0`

Phiên bản `v2.1.0` giữ nguyên khung kiến trúc **Dual Long/Short Breakout `@4h UTC`** của `v2.0.0` nhưng tinh chỉnh tham số nhạy xu hướng hơn và mở rộng ngân sách rủi ro/exposure có kiểm soát:

* **Donchian 15 ngày (`DONCHIAN_LOOKBACK_DAYS = 15`)**: Rút ngắn từ `20d` xuống `15d` (vẫn tách biệt độc lập với trung bình thanh khoản `VOLUME_LOOKBACK_DAYS = 20`) giúp bắt sớm hơn các điểm phá vỡ xu hướng trung hạn mà không tăng nhiễu quá mức.
* **Risk Parity `3.5% Long / 3.0% Short` & Trần Exposure `1.20x`**:
  - Long Risk: `3.5%` Equity/lệnh (tối đa `3` slot khi `BTC > EMA50`).
  - Short Risk: `3.0%` Equity/lệnh (tối đa `2` slot khi `BTC < EMA50 && EMA20 < EMA50`).
  - Slot Cap: `45%` Equity/lệnh (`TURTLE_MAX_SLOT_CAP_PCT = 0.45`).
  - Trần tổng giải ngân: `1.20x` Equity (`TURTLE_MAX_TOTAL_EXPOSURE_PCT = 1.20`, chặn dưới `MAINNET_MAX_TOTAL_EXPOSURE_USD = 2000`).
* **Bảo vệ vị thế & Chống sập giữ nguyên**: `SL = clamp(2.0 × ATR14, 6%–14%)`, Chandelier Trailing `2.5 × ATR14` kích hoạt từ `+5%`, cửa chặn BTC `<= -4.0%` (Long) / `>= +4.0%` (Short), cooldown `24h`, miễn trừ lệnh đã khóa lãi `>= +1%` khi kích hoạt cầu chì ngày `-12%`.

---

## 2. Hardening Vận Hành & An Toàn Mainnet (`28/11/2026`)

Qua kiểm toán độc lập phiên bản đang chạy, hệ thống được vá và chuẩn hóa thêm các điểm sau:

1. **Chống mất tín hiệu BTC giả tạo (`fetchBtcDualSignal`)**: Chuyển từ `Promise.all` sang `Promise.allSettled` (`timeout 8s`), giữ nguyên dữ liệu `klines` BTC để tính `EMA20/EMA50` ngay cả khi endpoint `ticker/24hr` tạm timeout (fallback `rolling24hReturn = todayReturn`).
2. **Bảo vệ `avgPrice` bằng `"0"` khi vào lệnh (`openTurtlePosition`)**: Chỉ nhận `order.avgPrice` khi `Number.isFinite(parsedAvg) && parsedAvg > 0`, ngược lại fallback về `mark` để tránh tính `SL = 0`.
3. **Đồng bộ nến vị thế ngoài Top 30 (`getWatchedSymbols`)**: Luôn đưa các vị thế đang mở (ngoài `BTCUSDT`) vào danh sách làm mới `CandleRamCache` để `atr14Pct` phục vụ Chandelier Trailing luôn chính xác ngay cả khi coin rớt khỏi Top 30.
4. **Giãn nhịp tác vụ nặng khỏi watchdog `35s`**: Dời chu kỳ `loadExchangeFilters()` + `refreshUniverse()` sang offset `(tickCounter + 150) % 1200 === 0` (~7.5 phút lệch pha) để không chồng chéo với `reconcileState()` (`% 300`) và `runEventShieldScan()` (`% 600`).
5. **Khôi phục kỷ luật `.env` & Đóng gói kiểm toán**:
   - Đặt `PORTFOLIO_EXECUTION_OWNER=PHASE2_HYBRID_MOM50_BTCGRID45_SL12_V1` (khóa các bot cũ ngoài danh mục) và siết `BINANCE_LEVERAGE=5`, `MAINNET_MAX_LEVERAGE=5` khớp `SAFE_FUTURES_LEVERAGE = 5`.
   - Loại bỏ phụ thuộc `/tmp` khỏi `backend/scripts/verify-v21-candb-audit.py` và bổ sung kiểm tra chéo `True-O2` + `Wick Chandelier` trên khung 1H.

---

## 3. Kết Quả Kiểm Chứng Định Lượng & Đánh Đổi Trung Thực (`verify-v21-candb-audit.py`)

### 3.1. Hiệu suất 1D Top30 `>= $50M/24h` (`v2.1.0` vs `v2.0.0`)
| Cửa sổ kiểm thử | `v2.0.0` (`D20 R3.0%`) | `v2.1.0` (`D15 R3.5%`) | Ghi chú đánh đổi trung thực |
| :--- | :--- | :--- | :--- |
| **OOS 2024–2026 (`$100` tĩnh)** | `+72.3u` (`PF 1.32`, `NoTop3: -12.5u`) | **`+104.5u`** (`PF 1.39`, `NoTop3: +5.5u`) | Không phụ thuộc hoàn toàn Top 3 outliers |
| **1,500d Comp (từ `$92.37`)** | `$354.5` (`MDD 41.6%`, `min $81.4`, `Brk 2`) | **`$459.7`** (`MDD 47.4%`, `min $71.4`, `Brk 2`) | Lợi nhuận cao hơn nhưng MDD tăng `+5.8%`; ngày sập 2022-11-08 đạt `-16.35%` |
| **1,500d NB + 2× Friction** | `$262.0` | **`$316.6`** | Vẫn giữ dương bền vững dưới ma sát kép |
| **2,430d Comp (2020–2026)** | `$4,430.3` (`MDD 53.1%`) | **`$9,563.8`** (`MDD 51.7%`) | `2021 +758%`, `2023 +219%`, `2026 +51%`; `2022 -19%`, `2024 -7%` |
| **500× Monte Carlo (`1,500d`)** | `100%` dương · Med `$331.7` (`P95 MDD 54.0%`) | **`100%` dương · Med `$443.3`** (`P5 $309.6`, `P95 MDD 59.4%`) | `Brk Max 4` (vs `3` ở `v2.0.0`) |

### 3.2. Kiểm chứng 1H `@4h` & Kiểm tra mù (Adversarial 1H Check)
* **73 ngày hiệu dụng (`2026-09-14 – 2026-11-26`, sau warmup 51d trên `futures_1h_125d.json`)**:
  - Close-only (`O2` lọc ngày trước): **`+21.6u`** (`7` lệnh, `WR 57.1%`, `PF 3.80`, `NoTop2: +1.2u`, `2x: +18.8u`, `CORE40: +12.0u`, `28d: +3.6u`).
  - Mô phỏng bám râu nến intra-hour (`wickTrail`, gần tick `3s` live): **`+25.9u`** (`PF 8.68`, `NoTop2: +7.3u`).
* **315 ngày 1H OOS 2026 (`futures_1h_370d.json`, `10` coin đầu bảng chữ cái)**:
  - Khi chưa bật lọc `O2`: `+28.6u` (`PF 1.76`, `MDD 24.4%`, `2x: +15.0u`).
  - Khi bật **O2 rolling 24h thật** (`>= 1.25x avg20`): **`+18.7u`** (`26` lệnh, `PF 1.47`, `NoTop2: +0.6u`).
  - Khi bật **O2 thật + Wick Chandelier**: **`+27.9u`** (`27` lệnh, `PF 1.94`, `MDD 19.5%`, `NoTop2: +7.5u`, `+2xFric: +17.7u`).
* **27-Combo Neighbor Plateau (`1H`)**: `27/27` tổ hợp dương trên cả `73d` (`+12.6u..+28.4u`) và `315d`.

---

## 4. Danh Sách Tệp Chính Liên Quan

* Core Strategy: `backend/src/portfolio/turtle-dual-strategy.ts`
* Live Worker: `backend/src/portfolio/hybrid-worker.ts`
* Telegram Formatter & Bot Commands: `backend/src/portfolio/hybrid-live-notice.ts`, `backend/src/services/telegram/agy-chat.service.ts`
* Self-Contained Audit Script: `backend/scripts/verify-v21-candb-audit.py`
* Unit Tests: `backend/tests/unit/v2-turtle-dual-ls.test.ts`, `backend/tests/unit/v1-1-defensive-improvements.test.ts`, `backend/tests/unit/hybrid-live-notice.test.ts`, `backend/tests/unit/mainnet-safety.test.ts`
