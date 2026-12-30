import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { config, createService, Hub } from '../src/index.js'
import { Engine } from '../src/engine.js'
import { MINUTE } from '../src/catalogue.js'

process.env.NODE_ENV = 'test'
const settings = (...args) => config(['--tick-ms', '100', ...args], { NODE_ENV: 'test' })
const m = Date.UTC(2026, 11, 1, 15)
const auth = { action: 'auth', params: 'local' }
const sub = { action: 'subscribe', params: 'Q.AAPL,T.AAPL,T.UNKNOWN' }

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

test('Massive loopback burst, two clients, matching REST close, reconnect and isolation', { timeout: 5000 }, async t => {
  const { client, base, advance } = await fixture(t)
  async function subscribe() {
    const c = await client('/stocks')
    c.send(auth)
    c.send(sub)
    assert.deepEqual(await c.next(), [{ ev: 'status', status: 'auth_success', message: 'authenticated' }])
    return c
  }
  const [a, b] = await Promise.all([subscribe(), subscribe()])
  const first = await a.next()
  assert.deepEqual(await b.next(), first)
  const [quote, trade] = first
  assert.equal(quote.sym, 'AAPL')
  assert.equal(quote.ev, 'Q')
  assert.equal(trade.ev, 'T')
  assert.ok(quote.bp < trade.p && trade.p < quote.ap)
  assert.equal(trade.t, m + MINUTE - 100)
  assert.ok(!('synthetic' in quote || 'providerTradable' in quote || 'marketState' in quote))
  a.ws.close()
  await once(a.ws, 'close')
  const c = await subscribe()
  assert.deepEqual(await c.next(), first)
  advance()
  const second = await b.next()
  assert.equal(second[0].q, 2)
  assert.equal(second[1].i, 2)
  const response = await fetch(base + '/v2/aggs/ticker/AAPL/range/1/minute/' + m + '/' + (m + MINUTE), {
    headers: { Authorization: 'Bearer local' }
  })
  const { results } = await response.json()
  assert.equal(results[0].c, trade.p)
  assert.equal(results[1].o, second[1].p)
})

test('7. Massive pre-auth queue, auth failure, incremental filters, heartbeat and closed market', () => {
  const { send, packets, hub, pings } = fake('/stocks')
  send(sub)
  hub.pulse(m)
  assert.deepEqual(packets, [])
  send({ action: 'auth', params: ' ' })
  assert.equal(packets.shift()[0].status, 'auth_failed')
  send(sub)
  hub.pulse(m)
  assert.deepEqual(packets, [])
  send(auth)
  assert.equal(packets.shift()[0].status, 'auth_success')
  hub.pulse(m)
  assert.deepEqual(packets.shift().map(e => e.ev), ['Q','T'])
  send({ action: 'unsubscribe', params: 'Q.AAPL' })
  send({ action: 'subscribe', params: 'Q.MSFT' })
  hub.pulse(m + 100)
  assert.deepEqual(packets.shift().map(e => e.ev + e.sym), ['TAAPL','QMSFT'])
  const end = Date.UTC(2026, 11, 1, 21)
  hub.pulse(end - 100)
  const last = packets.shift()[0]
  hub.pulse(end)
  hub.pulse(end + 4999)
  hub.pulse(end + 5000)
  assert.deepEqual(packets.map(p => [p[0].t,p[0].p,p[0].s]), [[end,last.p,last.s],[end+5000,last.p,last.s]])
  hub.heartbeat()
  assert.deepEqual(packets.pop(), { ev: 'heartbeat' })
  assert.equal(pings(), 1)
})

test('12. faults require explicit opt-in and stale stops both prints after priming', () => {
  for (const fault of ['fault-crossed','fault-locked','fault-stale']) {
    const { hub, packets, send } = fake('/stocks','--inject-fault',fault)
    send(auth)
    send(sub)
    hub.pulse(m)
    hub.pulse(m + 100)
    const q = packets[1][0]
    if (fault === 'fault-stale') assert.equal(packets.length, 2)
    else {
      // The two-sided rule MDS applies in readTwoSided.
      const accepted = Number.isFinite(q.bp) && Number.isFinite(q.ap) && q.bp > 0 && q.bp < q.ap
      assert.equal(accepted, false)
      assert.equal(q.bp === q.ap, fault === 'fault-locked')
    }
  }
})

test('wire ping/pong, fragmented text and unmasked frame rejection', { timeout: 5000 }, async t => {
  const { port } = await fixture(t)
  const socket = connect(port, '127.0.0.1')
  t.after(() => socket.destroy())
  const chunks = socket[Symbol.asyncIterator]()
  let pending = Buffer.alloc(0)
  async function read(n) {
    while (pending.length < n) {
      const chunk = await chunks.next()
      assert.ok(!chunk.done)
      pending = Buffer.concat([pending, chunk.value])
    }
    const result = pending.subarray(0,n)
    pending = pending.subarray(n)
    return result
  }
  function masked(op, text) {
    const data = Buffer.from(text)
    for (let i = 0; i < data.length; i++) data[i] ^= 7
    return Buffer.concat([Buffer.from([op,128 + data.length,7,7,7,7]), data])
  }
  socket.write('GET /stocks HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
  let headers = ''
  while (!headers.endsWith('\r\n\r\n')) headers += (await read(1)).toString()
  assert.match(headers, /101 Switching/)
  const body = JSON.stringify(auth)
  socket.write(Buffer.concat([masked(1, body.slice(0,10)), masked(137,'hi'), masked(128,body.slice(10))]))
  assert.deepEqual(await read(4), Buffer.from([138,2,104,105]))
  const frame = await read(2)
  assert.equal(frame[0], 129)
  assert.equal(JSON.parse((await read(frame[1])).toString())[0].status,'auth_success')
  socket.write(Buffer.from([129,0]))
  assert.deepEqual(await read(4), Buffer.from([136,2,3,234]))
})

test('a whole-universe subscribe frame above 16 KiB is accepted, unserved tickers are ignored', { timeout: 5000 }, async t => {
  const { client } = await fixture(t)
  const c = await client('/stocks')
  const others = Array.from({ length: 5000 }, (_, i) => 'Q.ZZ' + String.fromCharCode(65 + i % 26))
  c.send(auth)
  c.send({ action: 'subscribe', params: [...others, 'Q.AAPL', 'T.AAPL'].join(',') })
  assert.equal((await c.next())[0].status, 'auth_success')
  assert.deepEqual((await c.next()).map(e => e.ev + e.sym), ['QAAPL', 'TAAPL'])
})

test('binary, malformed and browser clients are refused without affecting other clients', { timeout: 5000 }, async t => {
  const { client, port, advance } = await fixture(t)
  const good = await client('/stocks')
  good.send(auth)
  good.send(sub)
  await good.next()
  await good.next()
  for (const [payload, code] of [[new Uint8Array([1]), 1003], ['{', 1007], ['[]', 1008]]) {
    const bad = await client('/stocks')
    bad.ws.send(payload)
    const [closed] = await once(bad.ws, 'close')
    assert.equal(closed.code, code)
  }
  for (const [path, origin] of [['/stocks', 'Origin: http://example.test\r\n'], ['/other', '']]) {
    const socket = connect(port, '127.0.0.1')
    socket.write('GET ' + path + ' HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' + origin + '\r\n')
    const [reply] = await once(socket, 'data')
    assert.match(reply.toString(), /^HTTP\/1\.1 400/)
    socket.destroy()
  }
  advance()
  assert.equal((await good.next())[0].q, 2)
})
