import { setImmediate as yieldTurn } from 'node:timers/promises'
import { catalogue, byId, DAY, HOUR, MINUTE } from './catalogue.js'
import { floor, hours, timestamp } from './clock.js'

const iso = t => new Date(t).toISOString()

function respond(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

function number(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value)) throw Error('Expected unsigned integer')
  return +value
}

function request(req) {
  if (!req.url.startsWith('/') || req.url.startsWith('//')) throw Error('Bad request target')
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  const query = name => url.searchParams.get(name)
  const limit = max => {
    const n = number(query('limit') ?? max)
    if (!n) throw Error('Empty limit')
    return Math.min(n, max)
  }
  if (path === '/healthz') return { vendor: 'health' }
  const massive = path.match(/^\/v2\/aggs\/ticker\/([^/]+)\/range\/1\/(minute|hour|day)\/(\d+)\/(\d+)$/)
  if (massive) {
    if (!/^Bearer\s+\S+$/i.test(req.headers.authorization ?? '')) return { status: 401 }
    const [, encoded, span, from, to] = massive
    const ticker = decodeURIComponent(encoded)
    if (!/^(?:[A-Z]:)?[A-Z0-9.\-]+$/.test(ticker)) throw Error('Invalid ticker')
    const host = req.headers.host
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\]|synth-md)(?::\d{1,5})?$/i.test(host)) throw Error('Nonlocal host')
    const asset = catalogue.get(ticker)
    return {
      vendor: 'massive', ticker, asset: asset?.stock ? asset : undefined,
      width: { minute: MINUTE, hour: HOUR, day: DAY }[span],
      from: number(from), until: number(to) + 1, limit: limit(50000),
      next: (start, n) => `http://${host}/v2/aggs/ticker/${ticker}/range/1/${span}/${start}/${to}?adjusted=true&sort=asc&limit=${n}`
    }
  }
  if (path === '/api/v3/klines') {
    const asset = catalogue.get(query('symbol'))
    return {
      vendor: 'binance', asset: asset?.stock ? undefined : asset,
      width: { '1m': MINUTE, '1h': HOUR, '1d': DAY }[query('interval')],
      from: number(query('startTime')), until: number(query('endTime')) + 1, limit: limit(1000)
    }
  }
  const coin = path.match(/^\/v1\/ohlcv\/([A-Z0-9_]+)\/history$/)
  if (coin) {
    if (!req.headers['x-coinapi-key']?.trim()) return { status: 401 }
    return {
      vendor: 'coinapi', asset: byId.get(coin[1]),
      width: { '1MIN': MINUTE, '1HRS': HOUR, '1DAY': DAY }[query('period_id')],
      from: timestamp(query('time_start')), until: timestamp(query('time_end')), limit: limit(1000)
    }
  }
  return { status: 404 }
}

function encode({ vendor, asset, width }, bar) {
  const { t, o, h, l, c, volume, value, n } = bar
  const v = volume / asset.units
  if (vendor === 'massive') return { t, o, h, l, c, v, vw: value / volume / 100, n }
  if (vendor === 'binance') {
    return [t, ...[o,h,l,c].map(p => p.toFixed(2)), String(v), t + width - 1, String(value / (100 * asset.units)), n]
  }
  return {
    time_period_start: iso(t), time_period_end: iso(t + width),
    price_open: o, price_high: h, price_low: l, price_close: c, volume_traded: v, trades_count: n
  }
}

async function page(engine, q, now, res) {
  const { asset, width, from, until, limit, vendor } = q
  const results = []
  const body = vendor === 'massive' ? { status: 'OK', ticker: q.ticker, resultsCount: 0, results } : results
  if (!engine.supports(asset)) return body
  const offset = asset.stock && width === DAY ? 4 * HOUR : 0
  const earliest = floor(now - engine.cfg.historyDays * DAY - offset, width) + offset
  const first = Math.max(earliest, Math.ceil((from - offset) / width) * width + offset)
  let work = 0
  for (let t = first; t < until && t <= now; t += width) {
    let start = t, end = Math.min(t + width, now + 1)
    if (asset.stock) {
      const session = hours(t)
      if (!session) continue
      start = Math.max(t, session.open)
      end = Math.min(end, session.end)
    }
    if (start >= end) continue
    if (results.length === limit) {
      body.next_url = q.next(t, limit)
      break
    }
    let bar
    for (let m = start; m < end; m += MINUTE) {
      // Give live subscribers time to run during long day/hour requests.
      if (++work % 256 === 0) {
        await yieldTurn()
        if (res.destroyed) return
      }
      const sample = engine.minute(asset, m, now)
      if (!bar) bar = { ...sample, t }
      else {
        bar.h = Math.max(bar.h, sample.h)
        bar.l = Math.min(bar.l, sample.l)
        bar.c = sample.c
        bar.n += sample.n
        bar.volume += sample.volume
        bar.value += sample.value
      }
    }
    results.push(encode(q, bar))
    if (results.length === limit && vendor !== 'massive') break
  }
  if (vendor === 'massive') body.resultsCount = results.length
  return body
}

export async function history(req, res, engine, snapshotTime) {
  if (req.method !== 'GET') return respond(res, 405, { error: 'GET required' })
  let q
  try {
    q = request(req)
  } catch {
    return respond(res, 400, { error: 'Invalid request' })
  }
  if (q.status) return respond(res, q.status, { error: q.status === 401 ? 'Unauthorized' : 'Not found' })
  const { mode, seed, epoch, historyDays, now, fault } = engine.cfg
  if (q.vendor === 'health') {
    return respond(res, 200, {
      ok: true, synthetic: true, mode, seed, epoch: iso(epoch), historyDays, fault,
      uptimeSec: Math.floor(process.uptime())
    })
  }
  if (![MINUTE, HOUR, DAY].includes(q.width) || q.until < q.from || q.until > 8.64e15) {
    return respond(res, 400, { error: 'Invalid range or interval' })
  }
  const data = await page(engine, q, snapshotTime ?? now(), res)
  if (!res.destroyed) respond(res, 200, data)
}
