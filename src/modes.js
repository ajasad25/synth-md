import { readFileSync } from 'node:fs'
import { catalogue, DAY, MAX_CENTS } from './catalogue.js'
import { timestamp } from './clock.js'

// Drift, amplitude, period, and minute noise in stock/crypto pairs.
export const modes = {
  up:       [40, 80, 15, 5, 3, 6],
  down:     [-40, -80, 15, 5, 3, 6],
  range:    [0, 0, 80, 3, 3, 6],
  gap:      [0, 0, 80, 3, 3, 6],
  wave:     [0, 0, 400, 60, 3, 6],
  volatile: [0, 0, 400, 60, 8, 20],
  chop:     [0, 0, 25, 0.25, 6, 12],
  quiet:    [0, 0, 5, 10, 1, 2]
}

function interpolate(points, time) {
  let lo = 0, hi = points.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].time <= time) lo = mid + 1
    else hi = mid
  }
  if (!lo) return points[0].price
  const a = points[lo - 1], b = points[lo]
  return b ? a.price + (b.price - a.price) * (time - a.time) / (b.time - a.time) : a.price
}

export function target(cfg, asset, hash) {
  if (cfg.scripts) return t => interpolate(cfg.scripts.get(asset.symbol), t)
  const row = modes[cfg.mode]
  const k = asset.stock ? 0 : 1
  const noise = (hash / 2 ** 31 - 1) * row[4 + k]
  return t => {
    const days = (t - cfg.epoch) / DAY
    const wave = row[2] * Math.sin(2 * Math.PI * days / row[3])
    const raw = asset.anchor * Math.exp((days * row[k] + wave + noise) / 10_000)
    return Math.min(MAX_CENTS, Math.max(asset.min, raw))
  }
}

export function readScript(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'))
  const scripts = new Map()
  for (const [symbol, points] of Object.entries(data)) {
    const asset = catalogue.get(symbol)
    if (!asset || !Array.isArray(points) || !points.length) throw Error('Invalid script symbol or points')
    let prev = -Infinity
    scripts.set(symbol, points.map(({ t, p }) => {
      const time = timestamp(t)
      if (time <= prev || !Number.isFinite(p) || p * 100 < asset.min || p * 100 > MAX_CENTS) {
        throw Error('Invalid script price or point order')
      }
      if (Math.abs(p * 100 - Math.round(p * 100)) > 1e-6) throw Error('Script prices must be whole cents')
      prev = time
      return { time, price: Math.round(p * 100) }
    }))
  }
  if (!scripts.size) throw Error('Empty script')
  return scripts
}
