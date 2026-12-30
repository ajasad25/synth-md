import { byId } from './catalogue.js'

const key = value => typeof value === 'string' && !!value.trim()

function receive(client, msg, engine) {
  if (msg.type !== 'hello' || !key(msg.apikey)) {
    client.auth = false
    return client.io.close(1008)
  }
  client.auth = true
  client.filters.clear()
  if (!Array.isArray(msg.subscribe_filter_symbol_id)) return
  const types = Array.isArray(msg.subscribe_data_type) ? msg.subscribe_data_type : ['trade','quote']
  for (const id of msg.subscribe_filter_symbol_id) {
    const asset = byId.get(id)
    if (!engine.supports(asset)) continue
    for (const type of ['trade','quote']) {
      if (types.includes(type)) client.filters.set(type + id, [asset, type])
    }
  }
}

function encode(client, asset, kind, t, { price, size, bid, ask, bs, as }) {
  const iso = new Date(t).toISOString()
  const base = { type: kind, symbol_id: asset.id, sequence: ++client.i, time_exchange: iso, time_coinapi: iso }
  if (kind === 'quote') return { ...base, bid_price: bid, ask_price: ask, bid_size: bs, ask_size: as }
  // The same symbol/time pair is one trade across clients and reconnects.
  const stamp = BigInt.asUintN(64, BigInt(t)).toString(16).padStart(16, '0')
  const index = [...byId.keys()].indexOf(asset.id) + 1
  const uuid = `0000000${index}-${stamp.slice(0,4)}-4000-8000-${stamp.slice(4)}`
  return { ...base, uuid, price, size, taker_side: bs >= as ? 'BUY' : 'SELL' }
}

// CoinAPI V1 dialect. MDS does not handle arrays, so each event is its own message.
export const coinapi = {
  stock: false,
  heartbeat: { type: 'heartbeat' },
  receive,
  messages: (client, t, print) =>
    [...client.filters.values()].map(([asset, kind]) => encode(client, asset, kind, t, print(asset)))
}
