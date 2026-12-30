import test from 'node:test'
import assert from 'node:assert/strict'
import { catalogue, MINUTE, DAY, HOUR } from '../src/catalogue.js'
import { hours, isOpen } from '../src/clock.js'
import { Engine } from '../src/engine.js'
import { fnv } from '../src/hash.js'
import { config } from '../src/index.js'

const settings = (...args) => config(args, { NODE_ENV: 'test' })
const epoch = Date.UTC(2026, 0, 1)
const trading = Date.UTC(2026, 11, 1, 15)
const aapl = catalogue.get('AAPL'), btc = catalogue.get('BTCUSDT')

// Independent oracle in dollars. No production hash, mode, clamping, or grid helpers.
function reference(asset, mode, time, previous, origin = epoch) {
  const message = '1|' + mode + '|' + asset.symbol + '|' + Math.floor(time / 60000)
  let h = 2166136261n
  for (const byte of Buffer.from(message)) h = ((h ^ BigInt(byte)) * 16777619n) & 0xffffffffn
  const amplitude = mode === 'volatile' ? (asset.stock ? 8 : 20) : (asset.stock ? 3 : 6)
  const noise = (Number(h) / 4294967296 - 0.5) * 2 * amplitude
  const wave = 400 * Math.sin(2 * Math.PI * ((time - origin) / 86400000) / 60)
  const raw = (asset.stock ? 190 : 65000) * Math.exp((wave + noise) / 10000)
  if (previous === undefined) return Math.round(raw * 100) / 100
  // The first tick of a minute stays within one cent of the closed minute.
  const limit = time % 60000 ? previous * (asset.stock ? 8 : 25) / 10000 : 0.01
  const clamped = Math.min(previous + limit, Math.max(previous - limit, raw))
  let cents = Math.round(clamped * 100)
  const old = Math.round(previous * 100)
  if (cents === old) cents += Math.sign(raw - previous)
  if (Math.abs(cents - old) > limit * 100 + 1e-8) cents -= Math.sign(cents - old)
  return cents / 100
}

for (const asset of [aapl, btc]) {
  for (const mode of ['wave', 'volatile']) {
    test(`${mode} ${asset.symbol} first, interior and last ticks follow reference across 60 boundaries`, () => {
      const cfg = settings('--mode', mode)
      const engine = new Engine(cfg)
      let prev = engine.print(asset, trading - 1000).price
      for (let m = trading; m < trading + 60 * 60000; m += 60000) {
        const expected = []
        for (let t = m; t < m + 60000; t += 1000) {
          const p = reference(asset, mode, t, prev)
          if (t === m) assert.ok(Math.abs(p - prev) < 0.010001)
          assert.equal(engine.print(asset, t).price, p, new Date(t).toISOString())
          expected.push(p)
          prev = p
        }
        const { o, h, l, c } = new Engine(cfg).minute(asset, m)
        assert.deepEqual([o,h,l,c], [expected[0], Math.max(...expected), Math.min(...expected), prev])
      }
    })
  }
}

for (const [asset, origin, start] of [
  [btc, epoch, epoch],
  [aapl, epoch, Date.UTC(2026, 0, 2, 14, 30)], // New Year's Day is closed
  [btc, trading + 12_345, trading + 13_000],
  [aapl, trading, trading]
]) {
  test(`${asset.symbol} cold seeks match forward walk from ${new Date(origin).toISOString()}`, () => {
    const cfg = settings('--mode', 'volatile', '--epoch', new Date(origin).toISOString())
    let previous
    for (let i = 0; i <= 3600; i++) {
      const t = start + i * 1000
      previous = reference(asset, 'volatile', t, previous, origin)
      if (i < 5 || [46, 47, 59, 60, 61, 119, 120, 599, 1800, 3600].includes(i)) {
        assert.equal(new Engine(cfg).print(asset, t).price, previous, new Date(t).toISOString())
      }
    }
  })
}

test('pre-epoch minutes are reproducible and independent of later seeks', () => {
  const cfg = settings()
  const engine = new Engine(cfg)
  const m = epoch - 2 * MINUTE
  const before = engine.minute(btc, m)
  engine.minute(btc, epoch)
  assert.deepEqual(new Engine(cfg).minute(btc, m), before)
  let prev = before.c
  for (let t = m + MINUTE; t < epoch; t += 1000) {
    prev = reference(btc, 'wave', t, prev)
    assert.equal(engine.print(btc, t).price, prev)
  }
})

test('1, 5, 6. two cold 60-day replays give byte-identical bars and wave rises then falls', () => {
  assert.equal(fnv('hello'), 0x4f9f2cab)
  for (const asset of [aapl, btc]) {
    const a = new Engine(settings()), b = new Engine(settings())
    let count = 0, prev, peak = 0, trough = Infinity
    for (let m = epoch; m < epoch + 60 * DAY; m += MINUTE) {
      const bar = a.minute(asset, m)
      assert.equal(JSON.stringify(bar), JSON.stringify(b.minute(asset, m)))
      if (!bar) continue
      assert.ok(bar.h >= Math.max(bar.o, bar.c) && bar.l <= Math.min(bar.o, bar.c))
      assert.equal(bar.n, 60)
      if (prev) checkCarry(prev, bar.o)
      prev = bar.c
      if (m < epoch + 30 * DAY) peak = Math.max(peak, bar.c)
      else trough = Math.min(trough, bar.c)
      count++
    }
    assert.equal(count, asset.stock ? 39 * 390 : 86400)
    assert.ok(peak > asset.anchor / 100 * 1.035 && trough < asset.anchor / 100 * 0.965)
  }
})

function checkCarry(close, open) {
  assert.ok(Math.abs(Math.round(open * 100) - Math.round(close * 100)) <= 1, `${close} then ${open}`)
}

function checkStep(asset, p, q) {
  assert.ok(Math.abs(q - p) <= p * asset.step / 10000 + 1e-9)
}

test('2. trends, seed sensitivity and skipped ticks', () => {
  for (const asset of [aapl, btc]) {
    const at = (mode, time, seed = '1') => new Engine(settings('--mode', mode, '--seed', seed)).print(asset, time).price
    assert.ok(at('up', epoch + 60 * DAY) > at('up', epoch))
    assert.ok(at('down', epoch + 60 * DAY) < at('down', epoch))
    assert.notEqual(at('up', trading), at('down', trading))
    assert.notEqual(at('wave', trading), at('wave', trading, '37'))
  }
})

test('4, 5. all books, consecutive steps, partial bars and volumes', () => {
  for (const mode of ['wave','range','up','down','chop','volatile','quiet','gap']) {
    const e = new Engine(settings('--mode', mode, '--tick-ms', '500'))
    for (const asset of catalogue.values()) {
      let prev = e.print(asset, trading - 500).price
      for (let m = trading; m < trading + 3 * MINUTE; m += MINUTE) {
        let v = 0, value = 0
        for (let t = m; t < m + MINUTE; t += 500) {
          const { bid, ask, price, bs, as, size } = e.print(asset, t)
          assert.ok(0 < bid && bid < price && price < ask && Number.isFinite(ask))
          assert.ok(bs >= 1 && as >= 1 && size > 0 && (!asset.stock || Number.isInteger(size)))
          checkStep(asset, prev, price)
          prev = price
          v += Math.round(size * asset.units)
          value += Math.round(size * asset.units) * Math.round(price * 100)
          if (t === m + 30000) assert.equal(e.minute(asset, m, t).volume, v)
        }
        const bar = e.minute(asset, m)
        assert.equal(bar.c, prev)
        assert.equal(bar.volume, v)
        assert.equal(bar.value, value)
      }
    }
  }
})

test('NYSE sessions, DST, short day, one opening gap and after-hours carry', () => {
  assert.equal(hours(Date.UTC(2026, 6, 3)), null)
  assert.equal(hours(Date.UTC(2026, 3, 3)), null)
  assert.equal(hours(Date.UTC(2026, 2, 9)).open, Date.UTC(2026, 2, 9, 13, 30))
  assert.equal(hours(Date.UTC(2026, 10, 27)).end, Date.UTC(2026, 10, 27, 18))
  assert.equal(isOpen(trading - HOUR), false)
  const e = new Engine(settings('--mode','gap'))
  const open = Date.UTC(2026, 0, 8, 14, 30)
  const last = e.print(aapl, open - 1000)
  assert.deepEqual(last, e.print(aapl, Date.UTC(2026, 0, 7, 20, 59, 59)))
  const first = e.print(aapl, open).price
  assert.equal(first, Math.round(last.price * 100 * 1.015) / 100)
  checkStep(aapl, first, e.print(aapl, open + 1000).price)
  checkStep(aapl, e.print(aapl, open + DAY - 1000).price, e.print(aapl, open + DAY).price)
})

test('script interpolates, holds endpoints, caps sudden changes and only serves configured symbols', () => {
  const cfg = settings('--mode', 'script', '--script', 'test/script.json')
  const e = new Engine(cfg)
  assert.equal(e.print(aapl, trading - MINUTE).price, 190)
  assert.equal(e.print(aapl, trading + 30000).price, 190.3)
  assert.equal(e.print(aapl, trading + MINUTE).price, 190.6)
  checkStep(aapl, 190.6, e.print(aapl, trading + MINUTE + 1000).price)
  assert.equal(e.print(aapl, trading + 10 * MINUTE).price, 210)
  assert.equal(e.print(btc, trading), null)
})

test('an epoch inside a minute reseeds the live tick and preserves the pre-epoch part of that candle', () => {
  const origin = trading + 12345
  const cfg = settings('--mode', 'volatile', '--epoch', new Date(origin).toISOString())
  const prices = []
  const live = new Engine(cfg)
  let expected
  for (let t = trading; t < trading + MINUTE; t += 1000) {
    const p = live.print(btc, t).price
    if (t >= origin) {
      expected = reference(btc, 'volatile', t, expected, origin)
      assert.equal(p, expected)
    }
    prices.push(p)
  }
  const bar = new Engine(cfg).minute(btc, trading)
  assert.deepEqual([bar.o,bar.h,bar.l,bar.c], [prices[0],Math.max(...prices),Math.min(...prices),prices.at(-1)])
})

test('cold seek into a multi-minute clamp matches the capped forward walk from the epoch', () => {
  const cfg = settings('--mode', 'script', '--script', 'test/script.json', '--epoch', new Date(trading + MINUTE).toISOString())
  let cents = 19060
  for (let i = 0; i <= 180; i++) {
    if (i) cents = Math.min(21000, cents + (i % 60 ? Math.floor(cents * 8 / 10000) : 1))
    if (i % 30 === 0 || i % 60 === 59) {
      assert.equal(new Engine(cfg).print(aapl, cfg.epoch + i * 1000).price, cents / 100)
    }
  }
})

test('3, 6. every live tick obeys the step cap and each minute opens within one tick of the last close', () => {
  const session = Date.UTC(2026, 0, 8, 14, 30) // first session after epoch + 7 days
  for (const mode of ['wave','range','up','down','chop','volatile','quiet','gap']) {
    const live = new Engine(settings('--mode', mode))
    for (const asset of catalogue.values()) {
      const closing = asset.stock ? Date.UTC(2026, 0, 7, 20, 59, 59) : session - 1000
      let prev = live.print(asset, closing).price, gaps = 0
      for (let t = session; t < session + 20 * MINUTE; t += 1000) {
        const { price } = live.print(asset, t)
        if (mode === 'gap' && asset.stock && t === session) {
          assert.equal(price, Math.round(prev * 101.5) / 100)
          gaps++
        } else {
          checkStep(asset, prev, price)
          if (t % MINUTE === 0) {
            checkCarry(prev, price)
            assert.equal(new Engine(live.cfg).minute(asset, t - MINUTE)?.c ?? prev, prev)
          }
        }
        prev = price
      }
      assert.equal(gaps, mode === 'gap' && asset.stock ? 1 : 0)
    }
  }
})
