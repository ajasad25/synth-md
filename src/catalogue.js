export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

// All seven tick sizes are one cent. Prices and half spreads stay in ticks internally.
function instrument(symbol, anchor, spread, step, id) {
  return Object.freeze({
    symbol, anchor: anchor * 100, spread, step, id,
    stock: !id, units: id ? 1000 : 1, min: Math.ceil(10_000 / step)
  })
}

export const catalogue = new Map([
  instrument('AAPL', 190, 1, 8),
  instrument('MSFT', 420, 2, 8),
  instrument('NVDA', 140, 1, 10),
  instrument('TSLA', 250, 2, 12),
  instrument('BTCUSDT', 65000, 50, 25, 'BINANCE_SPOT_BTC_USDT'),
  instrument('ETHUSDT', 3200, 5, 25, 'BINANCE_SPOT_ETH_USDT'),
  instrument('SOLUSDT', 140, 1, 30, 'BINANCE_SPOT_SOL_USDT')
].map(row => [row.symbol, row]))

export const byId = new Map([...catalogue.values()].filter(row => row.id).map(row => [row.id, row]))
export const MAX_CENTS = 1_000_000_000
