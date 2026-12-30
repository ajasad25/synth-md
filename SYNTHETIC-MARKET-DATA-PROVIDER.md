# Synthetic market-data provider for local testing

**Status:** design only. No product code is specified as already written.  
**Audience:** the developer who will implement the service and the small platform seams it needs.  
**Baseline:** `origin/main` `477515bf2d672add722b1d6d3133b74d54a41a7b`. Working checkout HEAD `742607652b3387b9c783c4d4c58778cd6f4343b2` on `fix/algo-trade-diagnose`. Re-read the cited files before coding; line numbers below are from this baseline.  
**Class of the later implementation:** CRITICAL. The service becomes pricing authority for every local chart, quote, and fill that consumes MDS or market-history.

This document replaces a generic “Massive clone WebSocket for the browser” brief. The platform already has a live path and a history path. The synthetic provider must impersonate the vendors those paths already parse.

---

## 1. Goal

Build one local Docker service, `synth-md`, that:

1. Streams logical, continuous crypto and stock prices.
2. Serves at least **60 days** of history. Default **90 days**, matching 1-minute retention.
3. Accepts a **mode** and a **seed** at start. The same mode, seed, and epoch produce the same series on every restart, so a developer can double-check code against a known path.
4. Plugs into the existing MDS and market-history adapters. The SPA, tenant WebSocket, and chart protocol stay unchanged.
5. Refuses to run in production or staging.

Default mode is `wave`: about 30 days up, then about 30 days down, with small capped noise. That is the logical rise and fall inside one 60-day window.

---

## 2. How the platform consumes market data today

The browser never talks to Massive, CoinAPI, or Binance.

```
synth-md  (this service)
    │
    ├─ Massive stocks WebSocket dialect  ──►  MDS (apps/market-data)
    ├─ CoinAPI WebSocket dialect         ──►  MDS
    ├─ Massive REST aggregates           ──►  market-history (apps/market-history)
    ├─ Binance REST klines               ──►  market-history
    └─ CoinAPI REST OHLCV (fallback)     ──►  market-history
                                              │
                                              ▼
                                    tenant API / tenant /ws
                                              │
                                              ▼
                                         platform SPA
```

Live quotes:

- Stocks enter MDS as **Massive**. Catalogue live row is `Q.<TICKER>`. MDS expands that to `Q.<TICKER>` and `T.<TICKER>` (`apps/market-data/src/providers/massive.js` `stockStreamsFor`, lines 128–136). Quote `ev:Q` is the fillable book. Trade `ev:T` is last.
- Crypto enters MDS as **CoinAPI**. Catalogue live row is `BINANCE_SPOT_BTC_USDT` for canonical `BTCUSDT` (`apps/market-data/src/providers/providerSymbols.js` lines 23–63). Trade is last. Quote is BBO.

History, used by charts:

- Stocks → Massive REST, bare ticker `AAPL` (`apps/market-history/src/providers/index.js` lines 8–21 and 140–145).
- Crypto → **Binance** klines when the live mapping is Binance spot (`BINANCE_SPOT_*` or TradingView `BINANCE:<SYMBOL>`). CoinAPI OHLCV is the same-venue fallback (same file, lines 165–183).
- Stored resolutions: `1m`, `1h`, `1d`. Derived on read: `5m`/`15m`/`30m` from `1m`, `4h` from `1h`, `1w`/`1M` from `1d` (`apps/market-history/src/resolution.js` lines 5–9).
- 1-minute retention default is **90 days** (`apps/market-history/src/config.js` `retention1mDays: 90`).
- Preload / hot set: `BTCUSDT ETHUSDT EUR/USD XAU XAG MSFT AAPL TSLA NVDA` (`apps/market-history/src/workers/index.js` line 89).

Local compose currently leaves MDS upstream **off** (`docker-compose.central.local.yml` `MD_UPSTREAM_REALM` default `off`, around line 1166). With upstream off, live vendor sockets are not dialled. Algo local testing then uses admin ingest. This provider is useful only after MDS upstream is turned on and pointed at `synth-md`.

MDS closed provider set is `tradingview`, `coinapi`, `massive`, `goldapi` (`apps/market-data/src/config.js` line 252). Do **not** add a new provider name. Impersonate the existing ones.

---

## 3. What this service is

One Node.js process. One price function. Three listeners.

| Listener | Dialect | Consumer |
|---|---|---|
| `ws://…/stocks` | Massive stocks WebSocket | MDS stocks channel |
| `ws://…/coinapi/v1/` | CoinAPI WebSocket V1 | MDS CoinAPI session |
| `http://…` | Massive aggs, Binance klines, CoinAPI OHLCV, `/healthz` | market-history |

Optional later: `ws://…/forex` for Massive FX (`C.EUR-USD`, inbound `p` is `EUR/USD`). First cut is crypto and stocks only.

All subscribers of one symbol see the same print. There is one simulation, not one per client.

Runtime is unlimited. State is the price function plus the subscriber list. Do not keep an unbounded tick log.

---

## 4. Platform seams required before MDS can dial this service

These are **not** implemented by `synth-md` alone. Without them the service can be correct and still unreachable.

### 4.1 Live stream URLs are hardcoded

- Massive stocks URL is `wss://socket.massive.com/stocks` (`massive.js` line 50). The registry always passes that constant (`apps/market-data/src/providers/index.js` lines 174–181).
- CoinAPI URL is `wss://ws.coinapi.io/v1/` (`coinapi.js` line 42). The registry does not pass a stream URL (`providers/index.js` lines 152–158).
- Both adapters already allow `localhost` and `127.0.0.1` (`massive.js` lines 138–144, `coinapi.js` lines 67–73). A Docker hostname such as `synth-md` is **refused**. Inside the MDS container, `localhost` is MDS itself.

Required platform change, development/test only:

- Env overrides, for example `MD_MASSIVE_STOCKS_URL` and `MD_COINAPI_STREAM_URL`.
- Defaults remain the vendor URLs.
- When `NODE_ENV` is `production` or `staging`, ignore or refuse any override.
- Allowlist the override host only when it is loopback **or** a configured local compose hostname, and only when `NODE_ENV` is not production-like.
- Production-like MDS must keep dialling the real vendors.

### 4.2 History HTTP is https-only outside `NODE_ENV=test`

History base URLs are already overridable:

- `MH_MASSIVE_BASE_URL`
- `MH_BINANCE_BASE_URL`
- `MH_COINAPI_BASE_URL`

(`apps/market-history/src/providers/index.js` lines 46–52.)

Plain `http://` is allowed only when `NODE_ENV=test` (`apps/market-history/src/config.js` lines 216–223, `providers/common.js` lines 177–183, `index.js` line 119). Local MDS compose uses `NODE_ENV=development`. Staging market-history compose defaults `NODE_ENV` to `production` (`docker-compose.market-history.yml` line 33).

Required platform change, development/test only:

- Allow `http://` to the local synth origin when `NODE_ENV` is `development` or `test`.
- Keep https-only in production and staging.
- `next_url` on Massive pages must stay on the **same origin** as the configured base. market-history refuses any other host (`providers/massive.js` lines 52–65).

### 4.3 Calendar is a separate Massive REST client

market-history calendar calls `GET {base}/v1/marketstatus/upcoming` and `GET {base}/v1/marketstatus/now` (`apps/market-history/src/calendar/index.js` lines 7–10). Today `createCalendarSource` defaults to `https://api.massive.com` and `index.js` does not pass `MH_MASSIVE_BASE_URL` into it (lines 41, 128–136, 157).

First cut: leave calendar on the real Massive host, or accept calendar `available:false` locally. Do not block the price provider on calendar. If a later change points calendar at `synth-md`, the service must then implement those two endpoints with the shapes in section 11. Until then, stock session labels may be `UNKNOWN`. Charts still work from bars.

### 4.4 Credentials

MDS and market-history both require:

- `MD_MASSIVE_API_KEY` for Massive live and Massive history.
- `MD_COINAPI_API_KEY` for CoinAPI live and CoinAPI history.
- `MD_COINAPI_MAX_SYMBOLS` whenever MDS dials CoinAPI. No default (`config.js` lines 558–574).

`synth-md` accepts any non-empty key and never logs it. Local placeholders are enough. Binance history is unauthenticated.

### 4.5 What must stay true

- Do not add `synth` to `MD_UPSTREAM_PROVIDER`.
- Do not teach the SPA a new socket.
- Do not put a synthetic flag on vendor frames. MDS would treat unknown shapes as unhandled, and the tenant must not learn the provider name.
- Do not loosen bid/ask rules, freshness, or tenant isolation to make the fake easier to ingest.
- Production and staging must be unable to boot `synth-md` and unable to point MDS or market-history at it.

---

## 5. Process contract

```text
synth-md --mode wave --seed 1 --epoch 2026-01-01T00:00:00.000Z --tick-ms 1000 --history-days 90 --bind 0.0.0.0 --port 8090
```

| Flag / env | Default | Meaning |
|---|---|---|
| `--mode` / `SYNTH_MODE` | `wave` | Path shape. See section 7. |
| `--seed` / `SYNTH_SEED` | `1` | Noise seed. Integer. |
| `--epoch` / `SYNTH_EPOCH` | `2026-01-01T00:00:00.000Z` | Time origin of the path. |
| `--tick-ms` / `SYNTH_TICK_MS` | `1000` | Live emit interval. |
| `--history-days` / `SYNTH_HISTORY_DAYS` | `90` | Minimum served lookback. Must be ≥ 60. |
| `--bind` | `0.0.0.0` inside Docker | Listen address. |
| `--port` | `8090` | HTTP and WS on one port, path-routed. |
| `NODE_ENV` | required | Boot refused when `production` or `staging`. |

`--mode wave --seed 1 --epoch …` twice, from a cold start, must emit identical closed 1-minute bars.

Wall clock selects **where** on the path “now” is. It does not change the path. The closed bar for `2026-12-01T15:00:00.000Z` is the same on Monday and on Friday.

Optional `--now <iso>` freezes the clock for unit tests. Production of this service still means local/dev only.

`GET /healthz` returns JSON:

```json
{
  "ok": true,
  "synthetic": true,
  "mode": "wave",
  "seed": 1,
  "epoch": "2026-01-01T00:00:00.000Z",
  "historyDays": 90,
  "uptimeSec": 12
}
```

Logs may say `synthetic: true`. Wire frames stay vendor-shaped.

---

## 6. Price function

Price is a pure function of `(mode, seed, symbol, time)`. It is not a random walk that advances only while the process is up. A missed tick does not change later prices. Restart does not reset the market.

### 6.1 Catalogue

Every served symbol needs an anchor, a tick size, a half-spread, an asset class, and a max step.

Minimum first-cut universe, matching local preload and the development catalogue fixture `apps/api/src/lib/instrumentUniverse/fixtures/dev-catalogue.json`:

| Canonical | Class | Live id MDS subscribes | History id | Anchor | Tick | Half-spread | Max step / tick |
|---|---|---|---|---|---|---|---|
| `AAPL` | stocks | `Q.AAPL` + `T.AAPL` | `AAPL` | 190 | 0.01 | 0.01 | 8 bps |
| `MSFT` | stocks | `Q.MSFT` + `T.MSFT` | `MSFT` | 420 | 0.01 | 0.02 | 8 bps |
| `NVDA` | stocks | `Q.NVDA` + `T.NVDA` | `NVDA` | 140 | 0.01 | 0.01 | 10 bps |
| `TSLA` | stocks | `Q.TSLA` + `T.TSLA` | `TSLA` | 250 | 0.01 | 0.02 | 12 bps |
| `BTCUSDT` | crypto | `BINANCE_SPOT_BTC_USDT` | `BTCUSDT` | 65000 | 0.01 | 0.50 | 25 bps |
| `ETHUSDT` | crypto | `BINANCE_SPOT_ETH_USDT` | `ETHUSDT` | 3200 | 0.01 | 0.05 | 25 bps |
| `SOLUSDT` | crypto | `BINANCE_SPOT_SOL_USDT` | `SOLUSDT` | 140 | 0.01 | 0.01 | 30 bps |

A symbol with no catalogue row is not served. History for an unknown ticker returns an empty page, not an error, matching Massive’s empty-interval rule.

CoinAPI live ids are a lookup table, never a string rewrite (`providerSymbols.js` lines 7–21). Copy the ids from that file.

### 6.2 Formula

Use integer milliseconds. Minute index `m = floor(t / 60000)`.

```text
days        = (t - epochMs) / 86400000
u           = hash32(`${seed}|${mode}|${symbol}|${m}`) / 2^32     // [0, 1)
noiseBps    = (u - 0.5) * 2 * noiseAmpBps(mode, class)
driftBps    = driftBpsPerDay(mode) * days
waveBps     = waveAmpBps(mode) * sin(2 * PI * days / wavePeriodDays(mode))
raw         = anchor * exp((driftBps + waveBps + noiseBps) / 10000)
```

`hash32` must be stable across Node versions. Use FNV-1a 32-bit over the UTF-8 string. Do not use `Math.random()`.

Then enforce continuity:

1. Compute `raw` at this tick.
2. Let `prev` be the previous emitted price of this symbol. At process start, `prev` is the price at `now - tickMs`, computed the same way, walking forward from the epoch if a clamp is required.
3. Clamp the move so `abs(price - prev) / prev` ≤ `maxStep`.
4. Round to the symbol tick.
5. If rounding made `price === prev` and the mode is not `quiet`, nudge by one tick in the direction of `raw - prev`, still inside the step cap.

Each symbol has its own hash input, so AAPL and MSFT in `up` both rise and do not trace the same line.

### 6.3 Book, trade, volume

From the clamped last price `p`:

```text
bid = round_to_tick(p - halfSpread)
ask = round_to_tick(p + halfSpread)
if ask <= bid: ask = bid + tick
```

MDS `readTwoSided` rejects one-sided, non-finite, crossed (`bid > ask`), and locked (`bid === ask`) books (`apps/market-data/src/providers/frames.js` lines 41–52). Happy-path quotes must satisfy `bid < ask` and both sides `> 0`.

Trade price `p` must sit inside `[bid, ask]`.

Sizes: deterministic from the same hash. Bid size and ask size ≥ 1. Trade size ≥ 1 for stocks; crypto size may be fractional and must be `> 0`.

Volume of a bar is the sum of trade sizes in that bar. Volume only increases inside a bar. `vw` on a Massive history bar is that bar’s volume-weighted trade price. `n` is the trade count.

### 6.4 OHLC

For minute `[m, m+60000)`:

- Sample every `tickMs`.
- `o` = first sample, `h` = max, `l` = min, `c` = last.
- `h >= max(o, c)`, `l <= min(o, c)`, `h >= l`.

1-hour and 1-day bars are aggregations of those minutes, not a second model.

- Crypto 1h / 1d buckets are UTC.
- Stock 1-minute bars exist only during the regular session, 09:30–16:00 America/New_York, Monday–Friday, excluding the holiday list in section 11.
- Stock day bars stamp **04:00Z** (ET midnight), matching the measured Massive stamp in `apps/market-history/src/providers/massive.js` lines 14–15.
- Empty stock windows (night, weekend, holiday) return zero bars and still cover the requested range. Empty is success (`massive.js` lines 22–25).

The last closed history minute and the live last print at that minute’s close are the same number.

### 6.5 Sessions and MDS liveness

MDS tears a direct session down after **75 seconds** without a QUOTE or TRADE once that connection has quoted (`session.js` `idleTimeoutMs: 75000`, `directSession.js` lines 403–405). Heartbeats do not count as quotes.

- Crypto: emit quote + trade for every subscribed symbol every `tickMs`, all day.
- Stocks, regular session: same.
- Stocks, outside session: emit the last session quote and last session trade every 5 seconds, with a **current** timestamp, and do not open new 1-minute bars. That keeps MDS alive. The price stays at the last session print, so the chart does not invent overnight candles.

Stock live `t` is epoch milliseconds (`Number(msg.t)` in `massive.js`). CoinAPI timestamps are ISO strings; MDS uses `Date.parse(time_exchange || time_coinapi)` (`coinapi.js` lines 186–188).

Timestamps on one connection are monotonic.

---

## 7. Modes

One mode per process. Changing `--mode` changes the path. Changing nothing and restarting does not.

| Mode | `driftBpsPerDay` | Wave | Noise | Use |
|---|---|---|---|---|
| `up` | +40 stocks / +80 crypto | amp 15 bps, period 5 d | small | logical rise |
| `down` | −40 / −80 | amp 15 bps, period 5 d | small | logical fall |
| `range` | 0 | amp 80 bps, period 3 d | small | sideways |
| `wave` | 0 | amp 400 bps, period 60 d | small | default. Up then down across 60 days |
| `chop` | 0 | amp 25 bps, period 0.25 d | medium | frequent small reversals |
| `volatile` | 0 | same as `wave` | large, still step-capped | louder path, same shape |
| `quiet` | 0 | amp 5 bps, period 10 d | tiny | almost flat |
| `gap` | same as `range` | same as `range` | small | one scripted stock open gap of +150 bps on the first session after epoch+7d, then normal steps |
| `script` | — | — | — | polyline from config, for an exact assertion |

`wave` is the default. Over 60 days the sine completes one cycle: rise, peak, fall, trough.

Noise amplitudes, in bps per minute, suggested:

| Mode | stocks | crypto |
|---|---|---|
| `quiet` | 1 | 2 |
| `up` `down` `range` `wave` `gap` | 3 | 6 |
| `chop` | 6 | 12 |
| `volatile` | 8 | 20 |

The step cap in section 6.1 still binds after noise.

`script` config example:

```json
{
  "AAPL": [
    { "t": "2026-12-01T14:30:00.000Z", "p": 190.00 },
    { "t": "2026-12-01T15:30:00.000Z", "p": 191.50 },
    { "t": "2026-12-01T16:30:00.000Z", "p": 190.80 }
  ]
}
```

Between points, interpolate linearly in price, then apply the step cap and tick rounding. Outside the polyline, hold the nearest endpoint.

Negative modes, **off unless `--inject-fault` is set**, for adapter tests only:

- `fault-crossed`: emit `bid > ask`. MDS must drop the quote.
- `fault-locked`: emit `bid === ask`. MDS must drop the quote.
- `fault-stale`: stop emitting quotes. MDS must idle-timeout.

Happy-path runs never enable these.

---

## 8. Massive stocks WebSocket dialect

MDS behaviour the fake must satisfy (`massive.js`, `directSession.js`):

1. MDS connects, then sends `{"action":"auth","params":"<key>"}`. The key is never in the URL.
2. MDS then sends subscribe frames immediately, without waiting for `auth_success` (`directSession.js` `sendHandshakeAndSubscribe`, lines 254–269).
3. `{"ev":"status","status":"connected"}` is **not** enough. MDS sets `connectionAuthenticated` only on `auth_success` (lines 118–119, 418–421).
4. After auth, MDS may send incremental `subscribe` / `unsubscribe` with `params` as one comma-joined string (`massive.js` lines 63–75, 339–358).
5. Inbound messages may be a single object or an array of objects (`readFrame` lines 370–376).
6. Heartbeat is `{ "ev": "heartbeat" }` (`classifyOne` line 183).

### 8.1 Server replies

On successful auth, send:

```json
[{ "ev": "status", "status": "auth_success", "message": "authenticated" }]
```

On bad or missing key:

```json
[{ "ev": "status", "status": "auth_failed", "message": "auth failed" }]
```

Do not emit `Q` or `T` before auth succeeds. Queue subscribe params that arrive in the same burst as auth, then honour them after `auth_success`.

On subscribe, start emitting for those tickers only. `Q.AAPL` and `T.AAPL` are separate params. MDS will subscribe both.

On unsubscribe, stop those params.

Unknown ticker: ignore, do not invent a mapping.

### 8.2 Quote

MDS reads `{ev, sym, bp, ap, bs, as, bx, ax, t, q}` (`massive.js` lines 255–288). `sym` is the bare ticker `AAPL`, not `Q.AAPL`.

```json
{
  "ev": "Q",
  "sym": "AAPL",
  "bp": 190.01,
  "ap": 190.03,
  "bs": 100,
  "as": 80,
  "bx": 1,
  "ax": 1,
  "t": 1798560000123,
  "q": 1
}
```

`q` is a per-connection quote sequence, integer, increasing.

### 8.3 Trade

MDS reads `{ev, sym, p, s, t, i, x}` (`massive.js` lines 225–253). Last must be finite and `> 0`.

```json
{
  "ev": "T",
  "sym": "AAPL",
  "p": 190.02,
  "s": 40,
  "t": 1798560000123,
  "i": 1,
  "x": 1
}
```

`i` is a per-connection trade id.

### 8.4 Heartbeat and sockets

Send `{ "ev": "heartbeat" }` every 15 seconds. Answer WebSocket ping with pong. Drop a dead client. One client dying does not stop the clock or other clients.

Do not add `marketState` or `providerTradable`. Those fields are measured absent from Massive frames (`massive.js` lines 17–24).

---

## 9. CoinAPI WebSocket dialect

MDS behaviour (`coinapi.js`, `directSession.js`):

1. URL path `/v1/` is the vendor default. Serve `/coinapi/v1/` and also `/v1/` so either local URL works.
2. MDS sends one hello. Subscriptions are inside hello. A later plan change repeats hello with the new filter (`coinapi.js` lines 122–143, `directSession.js` lines 615–617).
3. CoinAPI `subscribeFrames` returns `[]`. There is no separate subscribe action.
4. Inbound **arrays are unhandled** (`coinapi.js` lines 157–159). Send **one JSON object per WebSocket message**.
5. MDS treats the first QUOTE or TRADE as authentication (`directSession.js` lines 443–444). Still require a non-empty `apikey` on hello and close the socket if it is missing.
6. Heartbeat is `{ "type": "heartbeat" }` (`coinapi.js` line 163). MDS hello sets `"heartbeat": true`.

### 9.1 Hello MDS sends

```json
{
  "type": "hello",
  "apikey": "<key>",
  "heartbeat": true,
  "subscribe_data_type": ["trade", "quote"],
  "subscribe_filter_symbol_id": ["BINANCE_SPOT_BTC_USDT", "BINANCE_SPOT_ETH_USDT"]
}
```

Replace the subscription set with `subscribe_filter_symbol_id`. Empty list means emit nothing.

### 9.2 Trade

MDS reads `symbol_id`, `sequence`, `time_exchange`, `time_coinapi`, `uuid`, `price`, `size`, `taker_side` (`coinapi.js` lines 16–17, 191–211).

```json
{
  "type": "trade",
  "symbol_id": "BINANCE_SPOT_BTC_USDT",
  "sequence": 1,
  "time_exchange": "2026-12-30T10:00:00.123Z",
  "time_coinapi": "2026-12-30T10:00:00.130Z",
  "uuid": "00000000-0000-4000-8000-000000000001",
  "price": 65010.50,
  "size": 0.01,
  "taker_side": "BUY"
}
```

`symbol_id` is the catalogue id, not `BTCUSDT`. `uuid` is unique per trade. `sequence` increases per connection.

### 9.3 Quote

MDS reads `bid_price`, `bid_size`, `ask_price`, `ask_size` (`coinapi.js` lines 215–237). Same two-sided rules as stocks.

```json
{
  "type": "quote",
  "symbol_id": "BINANCE_SPOT_BTC_USDT",
  "sequence": 2,
  "time_exchange": "2026-12-30T10:00:00.123Z",
  "time_coinapi": "2026-12-30T10:00:00.130Z",
  "bid_price": 65010.00,
  "bid_size": 0.40,
  "ask_price": 65011.00,
  "ask_size": 0.35
}
```

Send `{ "type": "heartbeat" }` every 15 seconds. Same ping/pong and client-isolation rules as stocks.

---

## 10. History REST

Serve at least `--history-days` (default 90) of `1m`, plus `1h` and `1d` derived from those minutes. 60 days is the owner minimum; 90 matches retention and the platform’s 1-minute store.

Requests are `[from, to)` in the platform’s internal model. Honour each vendor’s actual query encoding below.

Page sizes the clients already use:

- Massive: `limit=50000` (`providers/massive.js` line 34).
- Binance: `limit=1000` (`providers/binance.js` line 23).
- CoinAPI: default page 1000 (`providers/coinapi.js` line 23).

The currently open bucket is included and is not final. Every older bucket is final.

### 10.1 Massive aggregates (stocks)

Client request (`providers/massive.js` lines 7–8, 103–104):

```http
GET /v2/aggs/ticker/AAPL/range/1/minute/{fromMs}/{toMsInclusive}?adjusted=true&sort=asc&limit=50000
Authorization: Bearer <key>
```

`toMs` on the wire is `to - 1`. Timespan is `minute` | `hour` | `day`. Ticker regex: bare stocks `AAPL`, and also `C:EURUSD` / `X:BTCUSD` if those classes are added later (`TICKER_RE` line 39).

Success body:

```json
{
  "status": "OK",
  "ticker": "AAPL",
  "resultsCount": 2,
  "results": [
    { "t": 1798560000000, "o": 190.00, "h": 190.12, "l": 189.95, "c": 190.08, "v": 1200, "vw": 190.04, "n": 40 }
  ]
}
```

Rules:

- `status: "ERROR"` or `"NOT_AUTHORIZED"` is treated as failure. Do not use those on the happy path.
- Missing `results` or `resultsCount: 0` is a verified empty interval.
- If more rows remain, set `next_url` to an absolute URL on **this same origin**, same path family, without putting the API key in the query.
- `t` is bucket start, epoch ms.
- Stock day `t` is 04:00Z of that ET date.
- Require a Bearer token. Any non-empty local key is accepted. Missing key → HTTP 401.

### 10.2 Binance klines (crypto, primary)

Client request (`providers/binance.js` lines 8, 66–67):

```http
GET /api/v3/klines?symbol=BTCUSDT&interval=1m&startTime={from}&endTime={to-1}&limit=1000
```

`interval` is `1m` | `1h` | `1d`. Symbol regex `^[A-Z0-9]{2,20}$`. No auth.

Response is a JSON array of arrays. Client reads indexes 0–8 (`mapKline` lines 35–52):

```json
[
  [1798560000000, "65000.00", "65010.00", "64990.00", "65005.00", "12.5", 1798560059999, "812562.50", 80]
]
```

| Index | Field |
|---|---|
| 0 | open time ms |
| 1 | open |
| 2 | high |
| 3 | low |
| 4 | close |
| 5 | volume |
| 6 | close time ms |
| 7 | quote volume |
| 8 | trade count |

The open kline has `closeTime > now` and is `final: false`. Return fewer than `limit` rows on the last page. Empty array is valid.

### 10.3 CoinAPI OHLCV (crypto fallback)

Implement this even if Binance is primary. If Binance is down or unconfigured, market-history falls back to CoinAPI when a `BINANCE_SPOT_*` mapping exists.

Client request (`providers/coinapi.js` lines 7–8, 72–74):

```http
GET /v1/ohlcv/BINANCE_SPOT_BTC_USDT/history?period_id=1MIN&time_start={iso}&time_end={iso}&limit=1000
X-CoinAPI-Key: <key>
```

`period_id` is `1MIN` | `1HRS` | `1DAY`. `time_end` is exclusive. Symbol id regex `^[A-Z0-9]+(?:_[A-Z0-9]+){2,5}$`.

Response is a JSON array:

```json
[
  {
    "time_period_start": "2026-12-30T10:00:00.000Z",
    "time_period_end": "2026-12-30T10:01:00.000Z",
    "price_open": 65000.00,
    "price_high": 65010.00,
    "price_low": 64990.00,
    "price_close": 65005.00,
    "volume_traded": 12.5,
    "trades_count": 80
  }
]
```

Missing key → HTTP 401.

The bars must match Binance and the live CoinAPI prints for the same symbol and minute. One generator, three encodings.

---

## 11. Optional Massive calendar stubs

Only if calendar is later pointed at this service. Until then, skip.

`GET /v1/marketstatus/upcoming` with Bearer auth. Body is an array. Each NYSE/NASDAQ row needs `date` `YYYY-MM-DD`, `exchange` `NYSE` or `NASDAQ`, `status` `closed` or `early-close`. Empty array is rejected as `UPSTREAM_EMPTY` (`calendar/index.js` lines 92–118). For a normal local week, return the next US holidays for **both** NYSE and NASDAQ.

`GET /v1/marketstatus/now` body must include `market` string and `exchanges` object (`normaliseNow` lines 122–135).

A fetch made on day D that does not list D does not prove D is open. Calendar stays fail-closed without earlier evidence (`calendar/index.js` lines 26–36).

---

## 12. Suggested layout

Keep the service independent of the monorepo apps. A sibling directory or `tools/synth-md/` is enough.

```text
tools/synth-md/
  package.json
  Dockerfile
  src/index.js          CLI, boot refuse, HTTP+WS
  src/clock.js
  src/hash.js           FNV-1a 32
  src/catalogue.js      anchors and ids
  src/modes.js
  src/engine.js         price, book, bars
  src/massiveWs.js
  src/coinapiWs.js
  src/historyHttp.js
  test/determinism.test.js
  test/massive-frames.test.js
  test/coinapi-frames.test.js
  test/history.test.js
```

Runtime: Node.js. WebSocket: `ws`. No database. History is computed on request, with a small LRU of recent bars if needed.

Docker:

- Image runs as non-root.
- Restart policy `unless-stopped`.
- No public host port in shared environments. Local publish `8090` is acceptable on a developer machine.
- Healthcheck `GET /healthz`.
- Compose snippet, after the platform seams exist:

```yaml
synth-md:
  build: ./tools/synth-md
  environment:
    NODE_ENV: development
    SYNTH_MODE: wave
    SYNTH_SEED: "1"
    SYNTH_HISTORY_DAYS: "90"
  restart: unless-stopped
```

Target local wiring, after the seams in section 4:

```text
MD_UPSTREAM_REALM=on
MD_UPSTREAM_PROVIDER=coinapi,massive
MD_COINAPI_MAX_SYMBOLS=32
MD_MASSIVE_API_KEY=local-massive
MD_COINAPI_API_KEY=local-coinapi
MD_MASSIVE_STOCKS_URL=ws://synth-md:8090/stocks
MD_COINAPI_STREAM_URL=ws://synth-md:8090/coinapi/v1/
MH_MASSIVE_BASE_URL=http://synth-md:8090
MH_BINANCE_BASE_URL=http://synth-md:8090
MH_COINAPI_BASE_URL=http://synth-md:8090
```

Those `MD_*_URL` names do not exist yet. They are the proposed seam. Catalogue rows stay `Q.AAPL` and `BINANCE_SPOT_BTC_USDT`.

---

## 13. Tests the developer must ship with the service

Unit tests, no Docker required:

1. **Determinism.** `wave` + seed `1` + fixed epoch, AAPL and BTCUSDT, 60 days of 1-minute bars, two cold computations, byte-identical OHLC.
2. **Mode change.** `up` and `down` with the same seed produce different closes. `up` ends above its start. `down` ends below its start. `wave` over 60 days rises then falls.
3. **Step cap.** No consecutive live ticks exceed the symbol max step, except the single scripted `gap` open.
4. **Book.** Every happy-path quote has `bid < ask`, both finite and `> 0`.
5. **OHLC.** `h >= max(o,c)`, `l <= min(o,c)`, `h >= l`. Last trade of a closed minute equals `c`.
6. **Continuity.** First live tick after a closed minute equals that minute’s close, within one tick of rounding.
7. **Massive auth.** Subscribe before `auth_success` produces no `Q`/`T`. After auth, subscribed `Q.AAPL` yields `ev:Q` with `sym: "AAPL"`.
8. **CoinAPI framing.** Each message is one object. `symbol_id` is `BINANCE_SPOT_BTC_USDT`.
9. **History pagination.** A 90-day crypto 1-minute window pages at 1000. A Massive page never exceeds 50000. `next_url` stays on the same origin.
10. **Empty stock window.** Saturday 1-minute request returns zero bars and HTTP 200.
11. **Boot refuse.** `NODE_ENV=production` exits non-zero and listens on nothing.
12. **Fault flags.** `fault-crossed` is rejected by the same `bid < ask` rule MDS uses.

Integration, once the platform seams exist:

1. MDS `/readyz` becomes ready for stocks and crypto with upstream on and synth as the only vendor.
2. Tenant chart for AAPL over 1M shows the `wave` rise and fall.
3. Two MDS reconnects do not change the bar for a closed minute.
4. Admin algo ingest is unnecessary while MDS is marking ticks `origin: FEED`.

---

## 14. Acceptance

The work is done only when all of these are true:

1. `--mode wave --seed 1` twice, from a cold start, yields identical 1-minute bars for AAPL and BTCUSDT.
2. A 60-day AAPL series in `wave` rises and then falls, with no jump larger than the step cap.
3. `up` rises. `down` falls. Same seed, same epoch, same result after restart.
4. Bid is always below ask. High is always at least low.
5. The live last print at a minute boundary equals that minute’s close.
6. Two subscribers of AAPL receive the same trade.
7. History covers at least 60 days, default 90, at `1m`, `1h`, and `1d`.
8. MDS and market-history accept the streams through the URL overrides. The SPA is unchanged.
9. The process RSS is stable after 24 hours.
10. The service will not start when `NODE_ENV` is `production` or `staging`.
11. Production MDS and market-history still refuse a non-vendor live URL and a plain `http://` history URL.

---

## 15. Out of scope for the first cut

- A browser-facing WebSocket or a new tenant message type.
- A new `MD_UPSTREAM_PROVIDER` value.
- Geometric Brownian Motion, momentum, mean reversion, or VWAP as a second price model. VWAP on a history bar is that bar’s own volume-weighted close.
- Minute-bar or second-bar events on the Massive socket. Charts read market-history, and market-history builds higher bars from `1m`.
- Forex, metals, TradingView, GoldAPI.
- Thousands of public subscribers, API-key productisation, origin allowlists for the internet.
- Changing algo delay, tape, ledger, or fill rules.
- Pointing staging or production at this service.

---

## 16. Implementation order

1. Engine + catalogue + modes + determinism tests. No sockets yet.
2. History HTTP for Massive, Binance, and CoinAPI fallback. Pagination and empty windows.
3. Massive stocks WS and CoinAPI WS, including auth, subscribe, heartbeat, reconnect.
4. `/healthz`, boot refuse, Dockerfile.
5. Platform seams in section 4, in a separate change, owned by whoever owns MDS and market-history. Production refuse is part of that change.
6. Local compose wiring and the integration checks in section 13.

Do not start step 5 by weakening the vendor allowlist in production. Local reachability is a development-only door.
