import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { config, createService, Hub } from '../src/index.js'
import { Engine } from '../src/engine.js'
import { MINUTE } from '../src/catalogue.js'

process.env.NODE_ENV = 'test'
const settings = (...args) => config(['--tick-ms', '100', ...args], { NODE_ENV: 'test' })
const m = Date.UTC(2026, 11, 1, 15)
const btc = 'BINANCE_SPOT_BTC_USDT', eth = 'BINANCE_SPOT_ETH_USDT'
const hello = (...ids) => ({
  type: 'hello', apikey: 'local', heartbeat: true,
  subscribe_filter_symbol_id: ids, subscribe_data_type: ['trade','quote']
})

async function fixture(t) {
  let time = m + MINUTE - 100
  const server = createService({ ...settings(), now: () => time })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const port = server.address().port
  async function client(path) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + path)
    const queue = [], waiters = []
    ws.onmessage = ev => {
      const data = JSON.parse(ev.data)
      if (waiters.length) waiters.shift()(data)
      else queue.push(data)
    }
    await once(ws, 'open')
    return {
      ws, send: msg => ws.send(JSON.stringify(msg)),
      next: () => queue.length ? queue.shift() : new Promise(resolve => waiters.push(resolve))
    }
  }
  return { client, port, advance: () => { time += 100 }, base: 'http://127.0.0.1:' + port }
}

function fake(path, ...args) {
  const hub = new Hub(new Engine(settings(...args)))
  const packets = []
  let pings = 0
  const client = hub.connect(path, { send: data => packets.push(data), ping: () => pings++ })
  return { hub, packets, send: client.receive, pings: () => pings }
}

test('8. CoinAPI loopback aliases, single objects, unique trade ids, REST close, missing key', { timeout: 5000 }, async t => {
  const { client, base, advance } = await fixture(t)
  const bad = await client('/v1/')
  bad.send({ type: 'hello' })
  const [closed] = await once(bad.ws, 'close')
  assert.equal(closed.code, 1008)
  const a = await client('/coinapi/v1/')
  const b = await client('/v1/')
  for (const c of [a,b]) c.send(hello(btc))
  const trade = await a.next(), quote = await a.next()
  assert.deepEqual(await b.next(), trade)
  assert.deepEqual(await b.next(), quote)
  assert.equal(trade.type, 'trade')
  assert.equal(quote.type, 'quote')
  assert.equal(trade.symbol_id, btc)
  assert.equal(quote.sequence, trade.sequence + 1)
  assert.equal(Date.parse(trade.time_exchange), m + MINUTE - 100)
  assert.ok(!Array.isArray(trade) && !Array.isArray(quote))
  assert.ok(quote.bid_price < trade.price && quote.ask_price > trade.price)
  advance()
  const next = await a.next()
  assert.notEqual(next.uuid, trade.uuid)
  const rows = await (await fetch(base + '/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=' + m + '&endTime=' + (m + MINUTE))).json()
  assert.equal(+rows[0][4], trade.price)
  assert.equal(+rows[1][1], next.price)
})

test('CoinAPI repeated hello replaces filters, empty disables, old ticks ignored', () => {
  const { send, packets, hub } = fake('/v1/')
  send(hello(btc, 'UNKNOWN'))
  hub.pulse(m)
  send({ ...hello(eth), subscribe_data_type: ['quote'] })
  hub.pulse(m + 100)
  hub.pulse(m)
  send(hello())
  hub.pulse(m + 200)
  assert.deepEqual(packets.map(p => [p.symbol_id,p.type,p.sequence]), [[btc,'trade',1],[btc,'quote',2],[eth,'quote',3]])
  hub.heartbeat()
  assert.deepEqual(packets.pop(), { type: 'heartbeat' })
})
