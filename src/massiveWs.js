import { catalogue } from './catalogue.js'

const key = value => typeof value === 'string' && !!value.trim()

function receive(client, msg, engine) {
  if (msg.action === 'auth') {
    client.auth = key(msg.params)
    if (!client.auth) client.filters.clear()
    client.io.send([{
      ev: 'status', status: client.auth ? 'auth_success' : 'auth_failed',
      message: client.auth ? 'authenticated' : 'auth failed'
    }])
    return
  }
  if (!['subscribe','unsubscribe'].includes(msg.action) || typeof msg.params !== 'string') return
  for (const token of msg.params.split(',')) {
    const match = /^([QT])\.([A-Z]+)$/.exec(token)
    if (!match) continue
    const asset = catalogue.get(match[2])
    if (!asset?.stock || !engine.supports(asset)) continue
    if (msg.action === 'subscribe') client.filters.set(token, [asset, match[1]])
    else client.filters.delete(token)
  }
}

function encode(client, asset, kind, t, { price, size, bid, ask, bs, as }) {
  const base = { ev: kind, sym: asset.symbol, t }
  return kind === 'Q'
    ? { ...base, bp: bid, ap: ask, bs, as, bx: 1, ax: 1, q: ++client.q }
    : { ...base, p: price, s: size, i: ++client.i, x: 1 }
}

// Massive stocks dialect. One tick is one array message.
export const massive = {
  stock: true,
  heartbeat: { ev: 'heartbeat' },
  receive,
  messages: (client, t, print) =>
    [[...client.filters.values()].map(([asset, kind]) => encode(client, asset, kind, t, print(asset)))]
}
