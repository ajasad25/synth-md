# synth-md

Standalone synthetic stock and crypto data for development and tests. One Node.js process serves HTTP and WebSocket clients on the same local port. Its only runtime dependency is the `ws` WebSocket package. It has no database, platform checkout, vendor connection or external data source. See [the review plan](TASKS.md) for progress and deferred integration.

## Run locally

Use Node.js 22.15+ with ICU time zone data and the built-in WebSocket client. The local test run used Node 26.5 on macOS arm64. Run commands from this directory, after `npm ci`.

macOS or Linux

```sh
node --test
NODE_ENV=development node src/index.js
```

Windows PowerShell

```powershell
node --test
$env:NODE_ENV = "development"
node src/index.js
```

Open [health](http://127.0.0.1:8090/healthz) or run the following in a second terminal. Stop the service with Ctrl+C.

```sh
node -e "fetch('http://127.0.0.1:8090/healthz').then(r=>r.json()).then(console.log)"
```

For a repeatable snapshot, stop the running service and use the first command below. In PowerShell, set `$env:NODE_ENV = "test"` first and omit the inline environment assignment. Run the second command in another terminal to request the closed minute immediately before the frozen clock.

```sh
NODE_ENV=test node src/index.js --now 2026-12-01T15:00:00Z --mode wave --seed 1
node -e "const t=Date.parse('2026-12-01T15:00:00Z'); fetch('http://127.0.0.1:8090/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime='+(t-60000)+'&endTime='+(t-1)).then(r=>r.json()).then(console.log)"
```

Use only disposable local keys. The service checks presence and never logs credentials. Keep the listener private. Exactly `development` and `test` are accepted for `NODE_ENV`. Missing, production, staging and unknown values fail before listening. Do not override a production or staging process's environment to run this service.

## Settings

These are standalone service options. Flags override the corresponding environment variables. The design specifies the main process flags, optional `--now` and explicit `--inject-fault` gate. The `--script` file argument, fault value syntax and numeric bounds below are local implementation choices.

| Flag | Environment | Default or behavior |
| --- | --- | --- |
| `--mode` | `SYNTH_MODE` | `wave` with a 60-day sine cycle. Also `up`, `down`, `range`, `chop`, `volatile`, `quiet`, `gap`, `script` |
| `--seed` | `SYNTH_SEED` | 1, safe integer. Use `--seed=-1` for negative values |
| `--epoch` | `SYNTH_EPOCH` | 2026-01-01T00:00:00.000Z |
| `--tick-ms` | `SYNTH_TICK_MS` | 1000. Use a divisor of 60000 between 100 and 5000 for a whole number of ticks per minute |
| `--history-days` | `SYNTH_HISTORY_DAYS` | 90, accepted range 60–3650 |
| `--port`, `--bind` | | 8090 on 127.0.0.1. IPv6 loopback is available with `::1`. Reserve `0.0.0.0` for isolated containers |
| `--now` | | Freeze at a UTC timestamp ending in Z. Each subscribed connection receives one snapshot at the frozen tick. Use a moving clock to exercise updates |
| `--script` | | Required with `--mode script`. See [sample points](test/script.json). Only listed symbols are served |
| `--inject-fault` | | Off by default. Use `fault-crossed`, `fault-locked` or `fault-stale` only in negative adapter tests |

Script prices are positive whole-cent values in increasing timestamp order. Interpolation is linear, with nearest endpoint held outside the time range and step limits applied. A large scripted move can take several ticks to reach its target. The gap mode uses a single +150 bps stock open at the first session starting at or after epoch plus seven days. Faults affect streams only. Stale mode sends one initial batch, then only heartbeats so that a client can exercise its idle timeout.

## Wire contracts

Stocks are AAPL, MSFT, NVDA and TSLA. Crypto is BTCUSDT, ETHUSDT and SOLUSDT. The [catalogue](src/catalogue.js) contains the exact live IDs. Unknown symbols, including prefixed tickers such as `C:EURUSD`, have empty history and no live subscription.

| Route | Contract |
| --- | --- |
| WS `/stocks` | Send `{"action":"auth","params":"local"}` then `{"action":"subscribe","params":"Q.AAPL,T.AAPL"}`. Subscribe and unsubscribe incrementally. Auth status and data are arrays. Stock time is epoch milliseconds |
| WS `/coinapi/v1/` or `/v1/` | Send `{"type":"hello","apikey":"local","heartbeat":true,"subscribe_data_type":["trade","quote"],"subscribe_filter_symbol_id":["BINANCE_SPOT_BTC_USDT"]}`. Repeat hello to replace the filter. Each reply is one object with ISO timestamps on trades and quotes |
| GET `/v2/aggs/ticker/AAPL/range/1/minute/{fromMs}/{toMsInclusive}?adjusted=true&sort=asc&limit=50000` | `Authorization: Bearer local`. Minute, hour or day in lowercase. Follow same-origin `next_url` with the header again |
| GET `/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime={fromMs}&endTime={toMsInclusive}&limit=1000` | Public local route. Intervals 1m, 1h, 1d |
| GET `/v1/ohlcv/BINANCE_SPOT_BTC_USDT/history?period_id=1MIN&time_start={iso}&time_end={iso}&limit=1000` | `X-CoinAPI-Key: local`. Periods 1MIN, 1HRS, 1DAY. Exclusive end, UTC ISO times ending in Z |

Use ascending bucket starts. The latest open bucket contains only samples through the request clock. Binance supplies scheduled close time. Derive finality from bucket end, with no extra fields on vendor messages. Continue crypto pages from the next bucket start. Massive continuation hosts are limited to loopback and `synth-md`.

The WebSocket transport uses `ws`, as the design specifies. It accepts JSON text messages up to 1 MiB, so one subscribe frame can name a whole stock universe, and 128 clients. It rejects browser Origin headers and binary frames, supports fragmentation and ping/pong, and drops stalled peers. Heartbeats run every 15 seconds. Review against the actual adapters before integration.

## Replay and time conventions

- The wall clock selects a position on a UTC tick grid. The generator uses FNV-1a minute noise, mode, seed, symbol and epoch. Restart, page order and missed callbacks leave the path unchanged. Each symbol caches at most 512 minute closes. Hour and day candles aggregate minutes, with integer trade units and price-times-size totals.
- The first eligible grid tick at or after the epoch uses rounded raw price. A closed stock market moves this seed to the next session. Post-epoch cold seeks replay from that seed or a later point where all possible prior prices have converged to the same cent. No post-epoch price depends on a pre-epoch close.
- The design leaves pre-epoch initialization unspecified. Earlier history uses a separate forward replay with an expanding lookback until the possible closes agree. The epoch is an initialization boundary, so a move across that reset can exceed the normal step cap. For continuity assertions set the epoch before the entire test window.
- For each ordinary tick after the first in a minute, clamp toward the current raw price within the whole-cent step budget. Nudge a rounded tie by a cent toward raw except in quiet mode or when already exact. The smallest modeled price allows a one-cent step under the catalogue cap. Long-run drift saturates there or at 10 million dollars.
- **Minute boundaries.** The last live print of a minute equals the closed candle's close exactly. The first tick of the next minute moves at most one cent from it, toward the new raw price, and the normal step cap applies from the second tick. This satisfies both the step formula and the one-tick continuity test. The scripted `gap` open and the epoch seed are the only exceptions.
- Crypto trades continuously. Stocks use New York weekdays 09:30–16:00 with DST and recurring US exchange holidays, including selected 13:00 closes. These are local calendar rules, without one-off exchange closures or calendar endpoints. Closed stocks repeat the last print every five seconds with a fresh time and no extra candles. Stock hours use UTC hour boundaries and stock days stamp 04:00Z year-round.

## Local container and verification

The Dockerfile uses a non-root Node 24 image. Compose requires explicit `NODE_ENV`, publishes only to IPv4 loopback and sets a health check through the image. Validate the configuration offline with `NODE_ENV=test docker compose config --quiet`. Once image use is authorized and the base image is available locally, build with `docker compose build --pull=false` (the build runs `npm ci`, which needs registry access), then run `docker compose up --no-build --pull never` with the same development/test environment. Use `docker compose down` to stop and remove the local stack. The supplied image health check assumes port 8090.

Run `node --test` for the deterministic suite. It uses ephemeral loopback ports, a separate BigInt hash and price reference, cold and forward replays, process refusal checks, history pagination, real sockets and a controlled clock. For a separate local endurance run use `NODE_ENV=test node tools/soak.js 86400`. The tool uses an ephemeral listener, two long-lived clients, connection churn and repeated history requests. Inspect the minute-by-minute RSS trend after warm-up. RSS includes the test clients. A short smoke run cannot establish 24-hour stability.

## Decisions for Dino and platform owners

This service makes no platform changes. The owner still needs to choose whether local tests, CI and demos use a platform switch at all, who controls it, its exact name, accepted values, defaults, precedence and scope across live and history traffic. Define the behavior for invalid settings, unavailable data and clock selection before wiring any consumer. Require explicit local opt-in and prevent accidental live traffic in isolated test jobs. The design's upstream realm and provider settings alone do not select synthetic data.

1. Confirm the target repository, ownership, adapter versions, symbol mappings and the exact calendar and boundary conventions. Only the supplied design was used for platform behavior.
2. Decide the development/test-only MDS stream overrides (proposed `MD_MASSIVE_STOCKS_URL` and `MD_COINAPI_STREAM_URL`) and approved local Compose hostname. Keep vendor defaults and production/staging refusals. Preserve freshness, book checks, tenant isolation, fill logic and existing provider names.
3. Confirm how `MH_MASSIVE_BASE_URL`, `MH_BINANCE_BASE_URL` and `MH_COINAPI_BASE_URL` can use exactly the approved local HTTP origin in development/test with same-origin pagination. Keep HTTPS restrictions in production and staging. Decide how to disable or stub the separate calendar client so local tests cannot leak upstream.
4. Confirm isolated local network wiring, upstream enablement, placeholder credentials and CoinAPI symbol budget. Then verify MDS readiness, reconnects, tenant charts, feed-origin algo ingest and rejection of non-vendor overrides in production/staging. No changes to the SPA or tenant protocol are planned.
