> **Phiên bản Chính thức Hiện hành — `v2.1.0` (`28/11/2026`):** Hệ thống giao dịch live Binance Futures đã nâng cấp lên kiến trúc **Turtle15 Dual L/S (`O2+O3_R3.5% @4h`)** kèm bản vá hardening kiểm toán độc lập. Xem đầy đủ chi tiết phát hành tại [Official Production Release v2.1.0](./docs/official-production-release-v2.1.0.md), quy tắc vận hành [AGENTS.md](./AGENTS.md) và nhật ký live [Live Performance Tracking](./docs/live-2week-performance-tracking.md).

# Crypto Trend Analyzer & Turtle15 Dual L/S (`v2.1.0`)

## Chiến lược Live Production v2.1.0 (`O2+O3_R3.5% @4h`)

Vận hành tự động trên **Binance Futures Mainnet** qua 3 tiến trình PM2 (`crypto-hybrid-live`, `crypto-telegram-bot`, `crypto-api` cấu hình tại [`backend/ecosystem.config.cjs`](./backend/ecosystem.config.cjs)):

* **Pha thị trường BTC (`resolveTurtleDualRegime`)**:
  * **Bull Trend (`BTC > EMA50`)**: Tối đa **3 Long**, `0` Short (chặn mở Long mới nếu BTC intraday/24h `<= -4.0%`).
  * **Bear Trend (`BTC < EMA50 && BTC EMA20 < EMA50`)**: Tối đa **2 Short**, `0` Long (chặn mở Short mới nếu BTC intraday/24h bật tăng `>= +4.0%`).
  * **Neutral Cash / API Fail-Safe**: `0` Long / `0` Short, đứng ngoài tiền mặt bảo toàn vốn.
* **Bộ lọc Breakout `O2+O3` khung `@4h UTC` (`00/04/08/12/16/20 UTC`)**:
  * Quét **Top 30 Binance Futures** thanh khoản `>= $50M/24h`, đồng bộ cache nến 100 ngày trước quét kết hợp `lastPrice` live.
  * **Long**: `price > hi15`, `price > ema20 > ema50` (`O3`), `volRatio >= 1.25x` (`O2` trên `AvgVol20`), `ATR14 <= 16%`, funding `<= +0.05%/8h`.
  * **Short**: `price < lo15`, `price < ema20 < ema50` (`O3`), `volRatio >= 1.25x` (`O2` trên `AvgVol20`), `ATR14 <= 16%`, funding `>= -0.05%/8h`.
* **Risk Parity Sizing & Trần An Toàn**:
  * Rủi ro tĩnh **3.5% Equity / Long** và **3.0% Equity / Short**, `SL = clamp(2.0 × ATR14, 6%–14%)`, trần slot `45%`, tổng giải ngân tối đa `1.20x Equity` (bị chặn dưới trần an toàn `.env` `MAINNET_MAX_TOTAL_EXPOSURE_USD=2000` / `MAX_TOTAL_EXPOSURE_USD=2000`, `MAINNET_MAX_LEVERAGE=5`).
* **Bảo vệ vị thế & Chống sập**:
  * **Chandelier Trailing `2.5 × ATR14`** đối xứng kích hoạt từ `+5%` (`SELL STOP_MARKET` dùng `floor`, `BUY STOP_MARKET` dùng `ceil`, cập nhật `ATR14` hoàn chỉnh hàng ngày cho cả vị thế ngoài Top 30).
  * Tự động đóng lệch pha khi BTC đảo chiều `EMA50` (`REGIME_ALIGN`), **Cooldown 24h**, và **Cầu chì ngày `-12%`** (sàn `$12`) miễn trừ giữ lại các lệnh đã khóa lãi `>= +1%`.
* **Module lõi & Telegram Bot**:
  * Core: [`turtle-dual-strategy.ts`](./backend/src/portfolio/turtle-dual-strategy.ts), [`hybrid-worker.ts`](./backend/src/portfolio/hybrid-worker.ts), [`hybrid-live-notice.ts`](./backend/src/portfolio/hybrid-live-notice.ts)
  * Tests (`v2.1.0`): [`v2-turtle-dual-ls.test.ts`](./backend/tests/unit/v2-turtle-dual-ls.test.ts), [`verify-v21-candb-audit.py`](./backend/scripts/verify-v21-candb-audit.py).
  * Bot Telegram: `/status`, `/lenh` (`/report`), `/pnl`, `/cashflow`, `/compounding`, `/universe`, `/shield`, `/grid`, `/agy`.

---

### Lịch sử Ghi chú & Tài liệu Legacy (Trước `v1.0.0` / `v2.0.0`)

> **Phạm vi phát triển hiện hành — 12/10/2026:** Cải thiện toàn hệ thống Futures, bỏ ICT/SMC và rule giao dịch cũ. Chỉ giữ vốn100USDT, lỗ tối đa10USDT/ngày cố định, không cap số lệnh, chấp nhận ngày âm và kỳ vọng mean khoảng1USDT/ngày lịch. Người dùng chấp nhận mạo hiểm; [followup mới](docs/research/2026-10-12-futures-aggressive-followup.md) ưu tiên EMA-anchor averaging và wick recovery, đã kiểm public wallet/filters/arithmetic. [Policy](docs/runtime-risk-policy.md), [lộ trình/tiến độ](docs/plan/2026-10-12-futures-system-research-roadmap.md). Feasibility còn PARTIAL, chưa strategy backtest100/đổi runtime/đặt lệnh hoặc xác nhận trọn mục tiêu. Các cap/cooldown/SL/target/guard dưới đây là lịch sử/runtime chưa migration.

## Crypto Trend Analyzer (v2.9.0 - Legacy Web App)

> **Kế hoạch nâng cấp ngày 02/10/2026:** người dùng cho phép nghiên cứu SL rộng hơn, trần rủi ro mỗi lệnh trên 3% và bỏ circuit drawdown 15%. Xem [kế hoạch chi tiết](docs/plan/2026-10-02-roi-upgrade-plan.md) và [chính sách cập nhật](docs/runtime-risk-policy.md). Phương án 5%/drawdown tắt đang là đề xuất nghiên cứu, chưa đổi cấu hình live; các giá trị bên dưới tiếp tục mô tả baseline đã ghi nhận.

> **Cấu hình BTC vận hành đã chốt (08/09/2026):** cooldown **1h**, giới hạn ngày **10%**, tối đa mỗi lệnh **3% số dư**, thay trần1USDT. Xem [chính sách chính thức](docs/runtime-risk-policy.md); giữ nguyên khi bảo trì/triển khai trừ khi người dùng yêu cầu đổi.

> **Mục tiêu và quy tắc agent (27/09/2026): ROI+ sau mọi chi phí VÀ tăng cơ hội vào lệnh có chất lượng/số lệnh khớp độc lập.** Mọi lượt agent phải đọc [AGENTS.md](AGENTS.md), [quy trình hiện hành](docs/plan/2026-09-27-roi-opportunity-reset.md) và [bàn giao](docs/plan/roi-opportunity-progress.md). Không tiếp tục quét RR/model khi chưa kiểm tra khả thi và parity live/replay. Giữ cấu hình hiện tại, gồm SL distance floor **0,8% giá entry**; trần **3% tài khoản/lệnh** là đại lượng khác.

MVP web app phân tích xu hướng BTC/ETH sử dụng **Kim Nghia (SMC + Volume + Fibonacci)** với AI và **Paper Trading**.

**Note:** ICT Smart Money method is temporarily disabled (code preserved for future multi-method support). System currently runs KimNghia method only.

## Tính năng nổi bật

**Lưu ý về tài liệu legacy:** phần mô tả tính năng bên dưới tổng hợp nhiều phiên bản; các con số RR, timeframe, exposure, cooldown và chuỗi model có thể là lịch sử, không phải nguồn cấu hình runtime. Khi vận hành hoặc tối ưu, dùng chính sách/quy trình/bàn giao ở đầu README và xác minh runtime thực; không chép các giá trị như exposure 2.000 USD hoặc model Scout từ mô tả cũ vào cấu hình hiện tại.

### ICT Smart Money Analysis (Temporarily Disabled)
**Note:** ICT method is temporarily disabled. Code is preserved for future multi-method support.
- **Market Structure**: Phát hiện BOS (Break of Structure) và CHOCH (Change of Character)
- **Liquidity Model**: Xác định buy-side/sell-side liquidity
- **Order Blocks**: Mark institutional reference levels
- **Fair Value Gaps**: Phát hiện imbalance zones
- **Narrative Building**: Xây dựng câu chuyện thị trường dựa trên Smart Money Concepts (Tiếng Việt)

### Kim Nghia (SMC + Volume + Fibonacci) Analysis
- **SMC Concepts**: Smart Money Concepts với Order Blocks, FVG, Liquidity sweeps
- **Volume Analysis**: Volume Profile để xác nhận breakout/impulse
- **Fibonacci Levels**: Golden Pocket (0.5-0.618) và Extension (1.272-1.618)
- **Scoring System**: HTF Alignment (30%), Liquidity & Structure (30%), Confluence (20%), Volume (20%)
- **No Timeframe Predictions**: Sử dụng price_prediction thay vì timeframe predictions (không cần multi-timeframe alignment)

### Multi-Timeframe Analysis
Phân tích đa khung thời gian với priority: **1d > 4h > 1h > 15m**

### Paper Trading System
- **Multi-Method Support**: ICT Smart Money (temporarily disabled) và Kim Nghia (SMC + Volume + Fibonacci) - code preserved for future multi-method support
- **ICT Auto-Entry** (Temporarily Disabled): Chỉ trade trong London/NY killzone sessions, multi-timeframe alignment (4h, 1d)
- **Kim Nghia Auto-Entry**: Trade trong all timeframes, không cần multi-timeframe alignment, confidence threshold 82%, R:R >= 2.5
- **Risk Management**:
  - ICT: 1% risk per trade, SL distance minimum 0.75% (disabled)
  - Kim Nghia BTC hiện hành: tối đa 3% tổng rủi ro/lệnh, ngân sách ngày10%; xem chính sách chính thức ở trên
- **Partial Take Profits**: Chốt từng phần (50% @ 1:1 R:R, 50% @ 2:1 R:R) theo ICT
- **Trailing Stop**: Move SL to breakeven sau hit TP1, trail để bảo vệ lợi nhuận
- **Volume Limit**: Tối đa 2k USD tổng volume positions per account (open positions + pending orders). Tối đa 2k USD cho từng position và pending order riêng lẻ. Khi volume đạt giới hạn, các pending order mới chỉ được phép nếu entry align với SL/TP của các position đang chạy (±0.5% tolerance)
- **Order Validation**: Validation SL/TP placement đảm bảo logic hợp lý (LONG: SL<entry<TP, SHORT: SL>entry>TP)
- **Real-time PnL**: Cập nhật PnL mỗi 10 giây với 1-minute candle data, auto-close khi hit SL/TP
- **Cooldown System**: 1h theo cấu hình người dùng chốt; các tầng chuỗi thua không kéo dài hơn 1h
- **Performance Tracking**: Equity curve, win rate, profit factor, max drawdown, average R multiple
- **Price Updates**: Cập nhật giá và PnL mỗi 10 giây với 1-minute candle OHLC data từ Binance API
- **Prediction Timeline**: Hiển thị lịch sử dự báo theo thời gian với filter
- **Performance Charts**: Equity curve, trade stats, trade history trong 1 component
- **Advanced Metrics**: Accuracy by timeframe, accuracy by bias, average hold time
- **Data Freshness Indicators**: Hiển thị trạng thái freshness của giá và phân tích

### Binance Futures Testnet Integration
- **Real Order Placement**: Orders placed on Binance Futures Testnet (not paper trading)
- **WebSocket Synchronization**: Real-time order and position updates via User Data Stream
- **Startup Reconciliation**: Automatic state sync on backend startup
- **Hedge Mode Detection**: Automatic detection of ONE_WAY vs HEDGE mode
- **Idempotency Protection**: Duplicate order prevention with newClientOrderId
- **Binance-First Approach**: Cancel Binance orders before local DB updates
- **SL/TP Management**: Real SL/TP orders on Binance with reduceOnly
- **Error Handling**: No silent fallback, explicit errors on failures
- See `docs/binance-testnet-integration.md` for details
- See `docs/binance-testnet-testing-plan.md` for testing procedures
- Giá BTC/ETH cập nhật real-time từ **Binance API** (primary), CoinGecko (fallback)
- Phân tích tự động mỗi 15 phút (KimNghia: 0,15,30,45), ICT: disabled
- Cache 20 phút để đảm bảo performance
- Lưu trữ OHLCV candles trong SQLite database

### AI Position Management (New)
- **BTC-Only Mode**: AI position management currently focuses on BTC only (ETH temporarily paused)
- **Position Actions**: AI can recommend hold, close_early, close_partial, move_sl, or reverse for open positions
- **Order Actions**: AI can recommend hold, cancel, or modify for pending orders
- **Confidence Thresholds**: Actions only execute if AI confidence >= 70% (ICT) or 82% (Kim Nghia)
- **Enhanced Context**: AI receives 30 most recent 15m candles, open positions with PnL/time-in-position, pending orders with price distance
- See `docs/ai-position-management.md` for detailed documentation

### AI Position Management
- **BTC-Only Mode**: AI position management currently focuses on BTC only (ETH temporarily paused)
- **Position Actions**: AI can recommend hold, close_early, close_partial, move_sl, or reverse for open positions
- **Order Actions**: AI can recommend hold, cancel, or modify for pending orders
- **Confidence Thresholds**: Actions only execute if AI confidence >= 70% (ICT) or 82% (Kim Nghia)
- **Enhanced Context**: AI receives 30 most recent 15m candles, open positions with PnL/time-in-position, pending orders with price distance
- **Testnet Integration**: AI decisions are executed on Binance Testnet positions and orders
- See `docs/ai-position-management.md` for detailed documentation

### Price Data & AI Models
- Price consistency: 100% Binance API để tránh chênh lệch giữa các sàn
- Không còn lỗi 429 rate limit (Binance: 1200 req/min vs CoinGecko: ~10-50 req/min)
- **1-minute Candle Data**: Sử dụng nến 1 phút (OHLC) để detect chính xác SL/TP (v2.2.0)
- **LLM dispatch (V3 trading)** — xem `docs/llm-dispatch-providers.md`:
  - Groq Scout → Cerebras gpt-oss-120b → OpenRouter Scout → Groq fallbacks (70B, Qwen, 8B)
  - Telegram `/ai` và levels adapter: Groq only

### Testing (New - v2.2.0)
- **Vitest Framework**: Unit và integration tests với Vitest
- **Test Coverage**: 53 tests covering new features and affected functionality
  - Fibonacci utility tests (12 tests)
  - Alternative scenario validation tests (15 tests)
  - AnalyzerFactory tests (13 tests)
  - Price scheduler integration tests (13 tests)
- **Run Tests**: `npm run test` (watch mode), `npm run test:run` (single run), `npm run test:coverage` (with coverage)
- **Test Structure**: `backend/tests/unit/`, `backend/tests/integration/`, `backend/tests/fixtures/`

### Giao diện tương tác
- Narrative hiển thị rõ ràng (Tiếng Việt)
- Key levels (Liquidity, OB, FVG, BOS, CHOCH) interactive display
- Confidence gauge với bias indicator
- Candlestick charts chuyên nghiệp với lightweight-charts
- Dự báo multi-timeframe overlay trên biểu đồ
- Timeframe selector (15m, 1h, 4h, 1d)
- **Prediction Timeline**: Timeline lịch sử dự báo với pagination (5 items per page), filter theo timeframe và bias, hiển thị raw AI request/response
- **Performance Charts**: Equity curve, trade stats (win/loss ratio, profit per trade), trade history table
- **Advanced Metrics**: Accuracy by timeframe (bar chart), accuracy by bias (pie chart), average hold time
- **Data Freshness Indicators**: Hiển thị trạng thái freshness với color-coded indicators (green/yellow/red)

### Database & Persistence
- SQLite database lưu trữ lịch sử phân tích
- Theo dõi độ chính xác của dự báo
- Lưu trữ OHLCV candles (15m timeframe)
- Data retention: giữ 30 ngày dữ liệu 15m candles
- Historical prediction context: AI học từ độ chính xác dự báo trước đây (4h, 1d timeframes)
- Paper trading: lưu vị thế, lịch sử giao dịch, equity curve

## Cấu trúc thư mục

```
crypto-analyzer/
├── backend/              # Node.js + Express + Groq API
│   ├── src/
│   │   ├── index.js                # Entry point
│   │   ├── analyzers/
│   │   │   └── analyzerFactory.js  # Multi-method analysis engine (ICT disabled, Kim Nghia active)
│   │   ├── price-fetcher.js        # Binance API integration
│   │   ├── groq-client.js          # Groq API wrapper with JSON cleaning
│   │   ├── scheduler.js            # Multi-method scheduler (KimNghia 10m, ICT disabled)
│   │   ├── utils/
│   │   │   ├── dateHelpers.js      # Date formatting utilities
│   │   │   ├── asyncHelpers.js     # Async utilities
│   │   │   └── fibonacci.js       # Fibonacci calculation utilities
│   │   ├── cache.js               # In-memory cache
│   │   ├── routes.js              # Main API endpoints
│   │   ├── routes/                # API route modules
│   │   │   ├── positions.js       # Position management API
│   │   │   ├── accounts.js        # Account management API
│   │   │   ├── performance.js     # Performance metrics API
│   │   │   └── testnet.js         # Testnet trading API
│   │   ├── schedulers/            # Scheduler modules
│   │   │   └── priceUpdateScheduler.js # 10s price updates with 1-minute candle data
│   │   ├── services/              # Business logic
│   │   │   ├── autoEntryLogic.js  # Auto-entry decision engine (multi-method support)
│   │   │   ├── paperTradingEngine.js # Position management
│   │   │   ├── binanceClient.js  # Binance REST API wrapper (no SDK)
│   │   │   ├── binance/          # Binance REST API modules
│   │   │   │   ├── signer.js     # HMAC SHA256 signature
│   │   │   │   ├── config.js     # Configuration
│   │   │   │   ├── endpoints.js  # API endpoints
│   │   │   │   ├── client.js     # HTTP client
│   │   │   │   ├── market.js     # Market data
│   │   │   │   ├── account.js    # Account functions
│   │   │   │   ├── trading.js    # Trading functions
│   │   │   │   └── stream.js     # User data stream
│   │   │   └── testnetEngine.js   # Testnet trading engine
│   │   ├── config/                # Configuration
│   │   │   ├── methods.js         # Method configurations (ICT, Kim Nghia)
│   │   │   └── cors.js            # CORS middleware
│   │   └── db/                    # Database layer
│   │       ├── database.js        # SQLite operations
│   │       ├── init.js            # DB initialization
│   │       ├── migrations.js      # Paper trading migrations
│   │       └── testnetDatabase.js  # Testnet database operations
│   ├── data/               # SQLite database storage
│   ├── scripts/
│   │   └── ensure-data-dir.js
│   └── .env                 # GROQ_API_KEY + paper trading config
├── frontend/             # Next.js 15 + TypeScript + Tailwind
│   ├── app/              # App Router (Next.js 15)
│   │   ├── layout.tsx           # Root layout với ThemeProvider
│   │   ├── page.tsx             # Main dashboard
│   │   ├── globals.css          # CSS variables (light/dark theme)
│   │   ├── layout/
│   │   │   ├── Header.tsx       # Sticky header + theme toggle
│   │   │   └── Footer.tsx       # Risk disclaimer
│   │   ├── sections/
│   │   │   ├── HeroSection.tsx      # BTC/ETH cards
│   │   │   ├── TradingDashboard.tsx # Account stats
│   │   │   ├── PositionsSection.tsx # Open positions
│   │   │   ├── HistorySection.tsx   # Trade history
│   │   │   ├── PredictionsSection.tsx # Prediction timeline
│   │   │   └── PerformanceSection.tsx # Metrics grid
│   │   ├── components/
│   │   │   ├── ThemeProvider.tsx    # Dark/Light mode context
│   │   │   ├── ui/
│   │   │   │   ├── Card.tsx
│   │   │   │   ├── Badge.tsx
│   │   │   │   └── Button.tsx
│   │   │   └── crypto/
│   │   │       └── CryptoCard.tsx   # Crypto card w/ sparkline
│   │   ├── hooks/
│   │   │   ├── useTrends.ts         # Analysis data fetching
│   │   │   └── usePaperTrading.ts   # Trading data fetching
│   │   └── types/
│   │       └── index.ts             # TypeScript definitions
│   ├── lib/
│   │   └── utils.ts                 # Utility functions (cn, formatPrice)
│   ├── public/
│   ├── next.config.js
│   ├── tailwind.config.ts
│   └── tsconfig.json
├── docs/                 # Documentation
│   ├── architecture.md   # System architecture
│   ├── api-spec.md       # API specification
│   ├── api-paper-trading.md # Paper trading API
│   ├── binance-testnet-integration.md # Binance Testnet integration docs
│   ├── app-behaviors.md  # ICT methodology
│   ├── paper-trading.md  # Paper trading system docs
│   ├── risk-management.md # ICT risk management
│   └── setup.md          # Setup guide
├── rules/                # Analysis rules
│   └── analysis.rules.md # ICT Smart Money rules
└── README.md
```

## Yêu cầu

- Node.js >= 18
- Groq API Key (free tier: 20 requests/min)
- Binance API Key (optional, for real trading on Demo/Mainnet)

## Chạy local

### 1. Backend
```bash
cd backend
npm install

# Tạo .env file với GROQ_API_KEY
echo "GROQ_API_KEY=gsk_your_key_here" > .env

# (Optional) Thêm Binance API keys cho trading
echo "BINANCE_ENABLED=true" >> .env
echo "BINANCE_BASE_URL=https://demo-fapi.binance.com" >> .env
echo "BINANCE_API_KEY=your_binance_api_key" >> .env
echo "BINANCE_API_SECRET=your_binance_secret_key" >> .env

# Khởi tạo database (tự động chạy khi start, có thể chạy thủ công)
npm run db:init

npm run dev
```

Backend chạy tại http://localhost:3000

### 2. Frontend
```bash
cd frontend
npm install

# Dev server
npm run dev

# Production build
npm run build
```

Frontend chạy tại http://localhost:3000 (Next.js App Router)

#### Frontend Features
- **Framework**: Next.js 15 + TypeScript + Tailwind CSS
- **Theming**: Dark/Light mode toggle (default: Light), lưu localStorage
- **Components**: Modular architecture (sections, UI components, hooks)
- **Responsive**: Mobile-first design với glassmorphism effects
- **Type Safety**: Full TypeScript coverage

## ICT Methodology (Temporarily Disabled)

**Note:** ICT method is temporarily disabled. Code is preserved for future multi-method support.

Hệ thống sử dụng **Inner Circle Trader (ICT)** Smart Money Concepts:

### 1. Market Structure
- **Bullish**: Higher Highs (HH), Higher Lows (HL)
- **Bearish**: Lower Highs (LH), Lower Lows (LL)
- **BOS**: Break of Structure → Continuation
- **CHOCH**: Change of Character → Reversal

### 2. Liquidity
- Buy-side: Above recent highs
- Sell-side: Below recent lows
- Price tends to sweep liquidity before reversing

### 3. Order Blocks
- Last opposing candle before strong move
- Institutional reference levels

### 4. Fair Value Gaps (FVG)
- Imbalance zones from fast price moves
- Price often returns to fill gaps

### 5. Multi-Timeframe Predictions
- **15m**: Short-term entry points
- **1h**: Intraday trend direction
- **4h**: Swing trade targets
- **1d**: Higher timeframe bias
- Mỗi timeframe có direction, target price, và confidence score

### Price Fetching
- **Primary Source**: Binance API (real-time, no rate limit)
- **Fallback**: CoinGecko API (rate-limited, only if Binance fails)
- **Price Consistency**: 100% Binance (no exchange discrepancies)
- **OHLC Data**: 15m candles from Binance for ICT analysis
- **Update Frequency**: 1m (paper trading with 1-minute candle data), 15m (analysis)

## API Response Example

```json
{
  "btc": {
    "bias": "bullish",
    "action": "buy",
    "confidence": 0.75,
    "narrative": "Giá đã quét thanh khoản sell-side và đảo chiều. CHOCH tăng trên khung 4h. Bias HTF tăng. Kỳ vọng di chuyển về phía thanh khoản buy-side trên $68k.",
    "timeframes": {
      "15m": "tăng ngắn hạn",
      "1h": "xác nhận BOS tăng",
      "4h": "cấu trúc tăng đang hình thành",
      "1d": "đã thiết lập đáy cao hơn"
    },
    "key_levels": {
      "liquidity": "Buy-side trên $68,000; Sell-side đã quét tại $66,500",
      "order_blocks": "Bullish OB tại $66,800",
      "fvg": "FVG 4h tại $67,200-$67,500",
      "bos": "BOS tại $67,000",
      "choch": "CHOCH tại $66,800"
    },
    "predictions": {
      "15m": { "direction": "up", "target": 67200, "confidence": 0.7 },
      "1h": { "direction": "up", "target": 67500, "confidence": 0.75 },
      "4h": { "direction": "up", "target": 68000, "confidence": 0.8 },
      "1d": { "direction": "up", "target": 69000, "confidence": 0.7 }
    },
    "risk": "Biến động cao. Vô hiệu hóa: Break rõ ràng dưới $66,500."
  }
}
```

## Decision Logic

### BUY Signal
- Bullish HTF bias (4h/1d)
- Price at discount hoặc gần support
- Liquidity taken below (swept)
- Bullish BOS/CHOCH confirmed

### SELL Signal
- Bearish HTF bias (4h/1d)
- Price at premium hoặc gần resistance
- Liquidity taken above (swept)
- Bearish BOS/CHOCH confirmed

### HOLD Signal
- Conflicting signals across timeframes
- No clear liquidity target
- Sideways consolidation

## Disclaimer

**This is NOT financial advice.** 

- Crypto markets are extremely volatile
- ICT Smart Money analysis requires proper chart analysis
- Never invest more than you can afford to lose
- Past performance does not guarantee future results
- AI analysis may contain errors - always verify independently

## Tài liệu

- [Official Production Release v2.0.0](./docs/official-production-release-v2.0.0.md)
- [Official Production Release v1.0.0](./docs/official-production-release-v1.0.0.md)
- [Live Performance Tracking](./docs/live-2week-performance-tracking.md)
- [Active Runtime Rules (AGENTS.md)](./AGENTS.md)
- [Architecture](./docs/architecture.md)
- [API Spec](./docs/api-spec.md)
- [Windsurf Skills](./.windsurf/skills)
- [Windsurf Global Rules](./.windsurfrules)
- [Setup Guide](./docs/setup.md)
- [Binance Testnet Integration](./docs/binance-testnet-integration.md)
- [Changelog](./CHANGELOG.md)

## License

MIT
