import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { config, createService } from '../src/index.js'
import { DAY, HOUR, MINUTE, catalogue } from '../src/catalogue.js'
import { Engine } from '../src/engine.js'

process.env.NODE_ENV = 'test'
const iso = t => new Date(t).toISOString()
const m = Date.UTC(2026, 11, 1, 15)
const now = m + 21000
const cfg = config(['--now', iso(now)], { NODE_ENV: 'test' })
const server = createService(cfg)
const massAuth = { Authorization: 'Bearer local' }
const coinAuth = { 'X-CoinAPI-Key': 'local' }
let base
before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
})
after(() => server.close())

async function get(path, headers, status = 200) {
  const response = await fetch(base + path, { headers, redirect: 'error' })
  assert.equal(response.status, status)
  return response.json()
}

const mass = (start, end, span = 'minute', n = 50000) =>
  `/v2/aggs/ticker/AAPL/range/1/${span}/${start}/${end - 1}?limit=${n}`
const bin = (start, end, span = '1m') =>
  `/api/v3/klines?symbol=BTCUSDT&interval=${span}&startTime=${start}&endTime=${end - 1}&limit=1000`
const coin = (start, end, span = '1MIN') =>
  `/v1/ohlcv/BINANCE_SPOT_BTC_USDT/history?period_id=${span}&time_start=${iso(start)}&time_end=${iso(end)}&limit=1000`

test('11. production, staging, missing and unrecognised environments exit before listening', () => {
  for (const env of ['production','staging',undefined,'Production','prod','']) {
    const child = spawnSync(process.execPath, ['src/index.js'], {
      env: { NODE_ENV: env }, timeout: 3000, encoding: 'utf8'
    })
    assert.equal(child.status, 1)
    assert.match(child.stderr, /Refusing to start/)
    assert.equal(child.stdout, '')
  }
  for (const args of [['--history-days','59'], ['--mode','fault-crossed'], ['--tick-ms','0'],
    ['--tick-ms','901'], ['--epoch','2026-02-30T12:00:00Z'], ['--inject-fault','typo']]) {
    assert.throws(() => config(args, { NODE_ENV: 'development' }))
  }
})

test('health, auth and invalid input', async () => {
  const health = await get('/healthz')
  assert.ok(health.ok && health.synthetic)
  assert.equal(health.historyDays, 90)
  assert.equal(health.mode, 'wave')
  await get(mass(m, m + MINUTE), {}, 401)
  await get(mass(m, m + MINUTE), { Authorization: 'Bearer ' }, 401)
  await get(coin(m, m + MINUTE), {}, 401)
  await get(bin(m, m + MINUTE, '1s'), {}, 400)
  await get(mass(m, m + MINUTE, 'minute', 0), massAuth, 400)
  assert.deepEqual(await get(bin(m, m + MINUTE).replace('BTCUSDT','AAPL')), [])
  assert.deepEqual(await get(coin(m, m + MINUTE).replace('BTC','XYZ'), coinAuth), [])
})

test('9. 90 days of Binance minute pages with no missing or overlapping timestamps', async () => {
  let next = m - 90 * DAY
  let pages = 0
  while (next < m) {
    const rows = await get(bin(next, m))
    assert.equal(rows.length, Math.min(1000, (m - next) / MINUTE))
    for (const row of rows) {
      assert.equal(row[0], next)
      assert.equal(row[6], next + MINUTE - 1)
      assert.equal(row[8], 60)
      next += MINUTE
    }
    pages++
  }
  assert.equal(pages, 130)
  assert.deepEqual(await get(bin(m - 91 * DAY, m - 90 * DAY)), [])
})

test('crypto minutes, hours and days agree across vendors including partial candles', async () => {
  for (const [width, primary, fallback] of [[MINUTE,'1m','1MIN'], [HOUR,'1h','1HRS'], [DAY,'1d','1DAY']]) {
    const open = Math.floor(m / width) * width
    const from = open - 2 * width, end = open + width
    const rows = await get(bin(from, end, primary))
    const bars = await get(coin(from, end, fallback), coinAuth)
    assert.equal(rows.length, 3)
    assert.equal(bars.length, 3)
    for (const [index, row] of rows.entries()) {
      assert.equal(typeof row[1], 'string')
      assert.deepEqual(bars[index], {
        time_period_start: iso(row[0]), time_period_end: iso(row[6] + 1),
        price_open: +row[1], price_high: +row[2], price_low: +row[3], price_close: +row[4],
        volume_traded: +row[5], trades_count: row[8]
      })
    }
    assert.equal(rows[0][8], width / 1000)
    assert.equal(rows[2][8], (now - open) / 1000 + 1)
    assert.ok(rows[2][6] > now)
    assert.equal(+rows[2][4], new Engine(cfg).print(catalogue.get('BTCUSDT'), now).price)
  }
})

test('90 days of daily and hourly buckets actually aggregate minutes', async () => {
  const day = Date.UTC(2026, 11, 1)
  const daily = await get(bin(day - 89 * DAY, day + DAY, '1d'))
  assert.equal(daily.length, 90)
  const hourly = []
  for (let t = m - 90 * DAY; t < m; t += 1000 * HOUR) hourly.push(...await get(bin(t, m, '1h')))
  assert.equal(hourly.length, 2160)
  const hours = hourly.filter(row => row[0] >= day - DAY && row[0] < day)
  const d = daily.at(-2)
  assert.equal(d[1], hours[0][1])
  assert.equal(+d[2], Math.max(...hours.map(row => +row[2])))
  assert.equal(+d[3], Math.min(...hours.map(row => +row[3])))
  assert.equal(d[4], hours.at(-1)[4])
  assert.equal(+d[5], hours.reduce((s, r) => s + Math.round(+r[5] * 1000), 0) / 1000)
  assert.equal(d[8], 86400)
})

test('Massive next URL same origin, key-free, no skipped bars, VWAP and inclusive ends', async () => {
  const start = m - 10 * MINUTE
  const first = await get(mass(start, m, 'minute', 4) + '&apiKey=private', massAuth)
  assert.equal(first.status, 'OK')
  assert.equal(first.resultsCount, 4)
  const next = new URL(first.next_url)
  assert.equal(next.origin, base)
  assert.ok(!next.href.includes('private'))
  const second = await get(next.pathname + next.search, massAuth)
  assert.equal(second.results[0].t, start + 4 * MINUTE)
  const last = await get(second.next_url.slice(base.length), massAuth)
  assert.equal(last.resultsCount, 2)
  assert.equal(last.next_url, undefined)
  const bar = last.results.at(-1)
  assert.equal(bar.t, m - MINUTE)
  const e = new Engine(cfg)
  let volume = 0, value = 0
  for (let t = bar.t; t < m; t += 1000) {
    const p = e.print(catalogue.get('AAPL'), t)
    volume += p.size
    value += p.size * p.price
  }
  assert.equal(bar.v, volume)
  assert.ok(Math.abs(bar.vw - value / volume) < 1e-9)
  const all = await get(mass(m - 90 * DAY, m, 'minute', 99999), massAuth)
  assert.ok(all.resultsCount > 20000 && all.resultsCount <= 50000)
})

test('10. empty Saturday and unknown stocks, daily 04Z stamps and partial hour', async () => {
  const sat = Date.UTC(2026, 10, 28)
  for (const path of [mass(sat, sat + DAY), mass(m - MINUTE, m).replace('AAPL','XYZ')]) {
    assert.equal((await get(path, massAuth)).resultsCount, 0)
  }
  const day = Date.UTC(2026, 11, 1)
  const daily = await get(mass(day - DAY, day + DAY, 'day'), massAuth)
  assert.equal(daily.results[0].t, day - DAY + 4 * HOUR)
  assert.equal(daily.results[0].n, 390 * 60)
  assert.equal(daily.results[1].n, 30 * 60 + 22)
  const hourly = await get(mass(day, day + DAY, 'hour'), massAuth)
  assert.deepEqual(hourly.results.map(r => r.n), [1800,22])
})

test('9. Massive hard page cap and continuation over a 240-day stock window', async t => {
  const long = createService({ ...cfg, historyDays: 240 })
  long.listen(0, '127.0.0.1')
  await once(long, 'listening')
  t.after(() => long.shutdown())
  const origin = 'http://127.0.0.1:' + long.address().port
  const page = await (await fetch(origin + mass(m - 240 * DAY, m, 'minute', 75000), { headers: massAuth })).json()
  assert.equal(page.resultsCount, 50000)
  assert.equal(page.results.length, 50000)
  const next = new URL(page.next_url)
  assert.equal(next.origin, origin)
  assert.equal(next.searchParams.get('limit'), '50000')
  const rest = await (await fetch(origin + next.pathname + next.search, { headers: massAuth })).json()
  assert.ok(rest.results.length > 0 && rest.results.length < 50000)
  assert.ok(rest.results[0].t > page.results.at(-1).t)
  assert.equal(rest.results.at(-1).t, m - MINUTE)
  assert.equal(rest.next_url, undefined)
})

test('tickers outside the catalogue, including FX and crypto prefixes, return an empty page', async () => {
  for (const ticker of ['C:EURUSD', 'C%3AEURUSD', 'C:XAUUSD', 'X:BTCUSD', 'BRK.B']) {
    const path = mass(m - MINUTE, m).replace('AAPL', ticker)
    assert.deepEqual(await get(path, massAuth), {
      status: 'OK', ticker: decodeURIComponent(ticker), resultsCount: 0, results: []
    })
    await get(path, {}, 401)
  }
  await get(mass(m - MINUTE, m).replace('AAPL', '%ZZ'), massAuth, 400)
})
