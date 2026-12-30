import { DAY, MINUTE, MAX_CENTS } from './catalogue.js'
import { floor, isOpen, lastMinute, nextOpen } from './clock.js'
import { fnv } from './hash.js'
import { target } from './modes.js'

// New minute noise starts on the second tick. The first tick of a minute may
// only move one cent, so it carries on from the closed minute's last price.
function clamp(asset, prev, wanted, opening) {
  const step = opening ? 1 : Math.floor(prev * asset.step / 10_000)
  return Math.max(prev - step, Math.min(prev + step, wanted))
}

function size(hash, tick) {
  return 1 + ((Math.imul(hash ^ tick, 0x9e3779b1) >>> 0) % 100)
}

function previousMinute(asset, minute) {
  return asset.stock ? lastMinute(minute - MINUTE) : minute - MINUTE
}

export class Engine {
  #closes = new Map()

  constructor(cfg) {
    this.cfg = cfg
    const first = Math.ceil(cfg.epoch / cfg.tickMs) * cfg.tickMs
    this.first = first
    this.stockFirst = isOpen(first) ? first : nextOpen(first)
    this.gap = cfg.mode === 'gap' ? nextOpen(cfg.epoch + 7 * DAY) : null
  }

  supports(asset) {
    return !!asset && (!this.cfg.scripts || this.cfg.scripts.has(asset.symbol))
  }

  // Replay the same tick grid for both live prints and candles. During cold
  // seeks [low,high] bounds all possible prior closes. Clamping to a common
  // target is monotone. Include the one possible nudge in that envelope.
  #replay(asset, minute, low, high, until, visit) {
    const { seed, mode, tickMs } = this.cfg
    const hash = fnv(`${seed}|${mode}|${asset.symbol}|${minute / MINUTE}`)
    const raw = target(this.cfg, asset, hash)
    const first = asset.stock ? this.stockFirst : this.first
    for (let t = minute, i = 0; t <= until; t += tickMs, i++) {
      if (t === first) {
        low = high = Math.round(raw(t))
      } else if (asset.stock && t === this.gap) {
        low = Math.min(MAX_CENTS, Math.round(low * 1.015))
        high = Math.min(MAX_CENTS, Math.round(high * 1.015))
      } else {
        const exact = raw(t)
        const wanted = Math.round(exact)
        const canNudge = mode !== 'quiet'
        const opening = t === minute
        if (low === high) {
          low = high = canNudge && wanted === low ? low + Math.sign(exact - low) : clamp(asset, low, wanted, opening)
        } else {
          const mayNudge = canNudge && low <= wanted && wanted <= high
          low = clamp(asset, low, wanted, opening)
          high = clamp(asset, high, wanted, opening)
          if (mayNudge) {
            const nudge = wanted + Math.sign(exact - wanted)
            low = Math.min(low, nudge)
            high = Math.max(high, nudge)
          }
        }
      }
      if (visit) visit(low, size(hash, i), hash, i)
    }
    return [low, high]
  }

  #start(asset, minute, at = minute) {
    let cache = this.#closes.get(asset)
    if (!cache) this.#closes.set(asset, cache = new Map())
    const first = asset.stock ? this.stockFirst : this.first
    const origin = floor(first, MINUTE)
    if (minute === origin && at >= first) return asset.anchor // reset at first tick
    const prev = previousMinute(asset, minute)
    if (cache.has(prev)) return cache.get(prev)

    // Post-epoch seeks may stop early when both extremes converge, but
    // must never pass the seed minute. Earlier dates have no such seed.
    const lowerBound = minute > origin ? origin : -Infinity
    const path = []
    let cursor = prev
    for (let length = 32; ; length *= 2) {
      while (path.length < length && !cache.has(cursor)) {
        path.push(cursor)
        if (cursor === lowerBound) break
        cursor = previousMinute(asset, cursor)
      }
      let low = cache.get(cursor) ?? asset.min
      let high = cache.get(cursor) ?? MAX_CENTS
      for (let i = path.length - 1; i >= 0; i--) {
        const m = path[i]
        const bounds = this.#replay(asset, m, low, high, m + MINUTE - 1)
        low = bounds[0]
        high = bounds[1]
      }
      if (low === high) {
        this.#remember(asset, prev, low)
        return low
      }
    }
  }

  #remember(asset, minute, price) {
    const cache = this.#closes.get(asset)
    if (cache.size >= 512) cache.delete(cache.keys().next().value)
    cache.set(minute, price)
  }

  print(asset, time) {
    if (!this.supports(asset)) return null
    const closed = asset.stock && !isOpen(time)
    const m = closed ? lastMinute(time) : floor(time, MINUTE)
    const end = closed ? m + MINUTE - 1 : time
    const start = this.#start(asset, m, end)
    let price, amount, hash, index
    this.#replay(asset, m, start, start, end, (p, s, h, i) => {
      price = p
      amount = s
      hash = h
      index = i
    })
    if (end >= m + MINUTE - this.cfg.tickMs) this.#remember(asset, m, price)
    return {
      price: price / 100, size: amount / asset.units,
      bid: (price - asset.spread) / 100, ask: (price + asset.spread) / 100,
      bs: size(hash, index + 1000), as: size(hash, index + 2000)
    }
  }

  minute(asset, m, now = Infinity) {
    if (!this.supports(asset) || m > now || (asset.stock && !isOpen(m))) return null
    const start = this.#start(asset, m)
    let o, h = -Infinity, l = Infinity, c, volume = 0, value = 0, n = 0
    this.#replay(asset, m, start, start, Math.min(now, m + MINUTE - 1), (price, amount) => {
      if (!n) o = price
      h = Math.max(h, price)
      l = Math.min(l, price)
      c = price
      volume += amount
      value += price * amount
      n++
    })
    if (now >= m + MINUTE - this.cfg.tickMs) this.#remember(asset, m, c)
    return { t: m, o: o / 100, h: h / 100, l: l / 100, c: c / 100, volume, value, n }
  }
}
