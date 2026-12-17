# quantlab.mesthi.com

Quant lab for trading: backtesting harian untuk **Binance Futures USDT-M**, dengan login/register beranimasi GSAP.
Stack: React 19 + Vite + TypeScript, GSAP, lightweight-charts, Vitest.

## Menjalankan

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # unit test engine, indikator, rules, auth
npm run typecheck
npm run build      # output di dist/
```

Routing memakai `BrowserRouter`: hosting statis perlu fallback SPA (semua path → `index.html`).

### Proxy data Binance (disarankan)

Sebagian jaringan memblokir `fapi.binance.com`, sehingga browser menampilkan "Failed to fetch".
Aplikasi mencoba proxy di domain sendiri (`/api/binance/...`) lebih dulu, lalu otomatis jatuh ke Binance langsung.
Aktifkan proxy di nginx dengan `deploy/nginx-binance-proxy.conf` (petunjuk ada di file itu). Saat `npm run dev`, Vite sudah mem-proxy route yang sama.

## Fitur tahap awal

- **Mode Sederhana / Lanjutan**: mode Sederhana (default) untuk orang awam: 3 langkah (koin, strategi, modal & risiko),
  strategi dijelaskan dengan bahasa sehari-hari, hasil berupa kalimat ringkasan + 4 angka yang dijelaskan.
  Mode Lanjutan berisi rule builder, semua indikator, dan pengaturan lengkap.
- **Auth lokal** (`src/lib/auth/localAuth.ts`): akun disimpan di localStorage browser, password di-hash PBKDF2-SHA256.
  Ini bukan autentikasi server; ganti dengan backend sebelum dipakai publik.
- **Dua bahasa (ID/EN)**: tombol ID | EN di halaman login dan workspace; pilihan disimpan di browser.
  Teks ada di `src/i18n/messages.ts` (kamus EN wajib punya kunci yang sama dengan ID; tes memastikan label dan catatan indikator baru ikut diterjemahkan).
- **Data**: kline publik `fapi.binance.com` (tanpa API key). Pair dipilih dari dropdown semua USDT perpetual (populer di atas, bisa difilter);
  memilih pair atau timeframe langsung memuat data. Timeframe 15m–1d, hanya candle yang sudah close.
- **Indikator** (`src/lib/backtest/catalog.ts`, 39 indikator): MA (SMA/EMA/WMA/Hull/DEMA/TEMA/VWMA/VWAP), Supertrend, PSAR,
  Ichimoku, ADX/DMI, Aroon, RSI, Stochastic, Stoch RSI, MACD, CCI, Williams %R, ROC, Momentum, AO, TSI, MFI,
  Bollinger, Keltner, Donchian, ATR, StdDev, Volume, RVOL, OBV, A/D, CMF.
  - **Order flow**: Volume Delta, CVD, Delta %, rolling delta, CVD divergence — dari taker buy volume kline Binance
    (bukan footprint/order book tick).
  - **Likuiditas**: Liquidity Sweep (wick menembus high/low N bar lalu close kembali ke dalam), Fair Value Gap.
  - **Sinyal Ticker**: EMA bias + RSI regular divergence + break of structure, adaptasi satu timeframe dari skill
    "Analisis divergence multitimeframe" milik agent Ticker (aslinya 4H/15M/1M).
- **Multi-timeframe**: setiap indikator bisa dihitung di timeframe lebih besar (4h/12h/1d/1w). Candle besar dibentuk dari data yang dimuat,
  dan sebuah bar hanya membaca candle besar yang **sudah tutup** (`src/lib/backtest/timeframe.ts`), jadi tanpa look-ahead.
  Preset MTF: Weekly Trend + Donchian Breakout, Weekly Momentum + Daily Trend, Weekly + Daily Supertrend.
- **Model Trend Ensemble (Zarattini, Pagani & Barbon 2025)**: 9 model breakout (5–360 hari), stop yang hanya naik,
  ukuran posisi menyesuaikan target volatilitas 25%/tahun, hanya long (`trendEnsemble.ts`, engine bobot `exposureEngine.ts`).
- **Scalping Ticker 4H + 15M + 1M**: metode asli agent Ticker di tiga timeframe (`tickerMtf.ts`); exit adalah tambahan QuantLab.
  Candle 4 jam/15 menit/mingguan diambil langsung dari Binance dengan riwayat pemanasan, lalu diselaraskan tanpa look-ahead.
- **Proksi Fabio Valentini (Trend NY / Reversion London)**: profil volume 32 bin (POC, area nilai 70%, LVN) dari candle 1m,
  konfirmasi delta taker per candle, stop di balik candle pemicu, target POC, risiko 0,25% per trade, tutup di akhir sesi
  (`fabioProxy.ts`, spesifikasi dari agent Methoda). Ini proksi: footprint/order flow asli tidak tersedia dari candle.
- **Kalman Trend**: filter Kalman tren linear lokal pada log harga (`kalman.ts`), output level dan slope.
- **LuxAlgo SuperTrend AI (Clustering)**: konsep LuxAlgo (https://www.tradingview.com/script/wP7WWjLL/), ditulis ulang
  dari rumus (`supertrendAI.ts`). Lisensi konsep LuxAlgo: CC BY-NC-SA 4.0, hanya untuk penggunaan non-komersial.
- **SMC Structure (LuxAlgo-style)**: definisi struktur QuantLab sendiri (swing terkonfirmasi, BOS/CHoCH) ala SMC LuxAlgo (`smcStructure.ts`).
- **Label "Riset"**: preset yang bukti untuk aturan persisnya masih lemah.
- **Rule builder** (`src/lib/backtest/rules.ts`): gabungkan beberapa indikator dengan kondisi `>`, `<`, cross ↑, cross ↓,
  logika AND/OR, untuk entry/exit long dan short. Setup bisa disimpan per user.
- **Engine** (`src/lib/backtest/engine.ts`): sinyal diputuskan di close, dieksekusi di open bar berikutnya (tanpa look-ahead);
  fee, slippage, leverage, stop loss, take profit, likuidasi sederhana.
- **Bandingkan**: semua preset + setup tersimpan diuji pada data yang sama, bisa diurutkan per return, return
  out-of-sample, Sharpe, drawdown, profit factor, win rate.

## Funding, multi-koin, robustness, ulasan AI

- **Funding rate** (`funding.ts`): `/fapi/v1/fundingRate` (paginasi `startTime`, `limit=1000`), diterapkan di ketiga engine
  selama posisi terbuka: long bayar `notional × rate`, short menerima (kebalikannya saat rate negatif). Toggle di panel risiko (default ON).
- **Multi-koin** (`multi.ts`, tab Multi-koin): satu setup di top-N pair berdasarkan volume 24 jam + pilihan manual, maks. 3 unduhan sekaligus,
  cache per sesi. Sebaran hasil, tabel per koin, portofolio bobot sama atau 1/volatilitas.
- **Robustness** (`robustness.ts`): skor deterministik dari jumlah trade, IS vs OOS, % koin profit, deflated Sharpe, bootstrap CI,
  dampak biaya, dan buy & hold dengan volatilitas sama, plus flag. Compare menandai setup yang butuh timeframe lain sebagai N/A.
- **Ulasan AI** (`server/narrator.mjs`, opsional): server kecil di host yang menjalankan `claude -p` tanpa tool. Browser hanya mengirim
  angka; server menyusun ulang prompt dari whitelist. Unit: `deploy/quantlab-narrator.service`; nginx: `location = /api/narrate`.
  Saat `npm run dev`, jalankan `node server/narrator.mjs` (127.0.0.1:8791); Vite mem-proxy `/api/narrate`.

## Batasan yang diketahui

- Likuidasi = margin habis (tanpa maintenance margin / mark price). Funding dihitung per settlement Binance; settlement di bar
  dengan stop/target intrabar tetap dihitung untuk bar itu.
- Multi-koin: filter MTF memakai candle yang di-resample dari data yang dimuat (tanpa warm-up timeframe besar);
  biaya rebalance antar-koin di portofolio diabaikan.
- Stop dan take profit di bar yang sama: diasumsikan stop dulu (konservatif).
- Belum semua indikator TradingView tersedia; tambah di `INDICATORS` pada `catalog.ts` (satu objek per indikator).

## Desain

Token dan aturan UI dari skill ui-ux-pro-max: `design-system/quantlab/MASTER.md` → `src/styles/tokens.css`.
