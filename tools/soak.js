// Local-only exercise. RSS covers the provider and its in-process clients.
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { config, createService } from '../src/index.js'

const seconds = Number(process.argv[2] ?? 86400)
if (!Number.isSafeInteger(seconds) || seconds < 1) throw Error('Expected positive duration in seconds')
const cfg = config(['--tick-ms','250'], process.env)
const service = createService(cfg)
service.listen(0, '127.0.0.1')
await once(service, 'listening')
const address = '127.0.0.1:' + service.address().port
let trades = 0, stocks = 0, beats = 0, pages = 0

async function listen(stock) {
  const ws = new WebSocket('ws://' + address + (stock ? '/stocks' : '/v1/'))
  ws.onmessage = ({ data }) => {
    const packet = JSON.parse(data)
    if (packet.type === 'heartbeat' || packet.ev === 'heartbeat') beats++
    if (packet.type === 'trade') trades++
    if (Array.isArray(packet) && packet.some(p => p.ev === 'T')) stocks++
  }
  await once(ws, 'open')
  if (stock) {
    ws.send(JSON.stringify({ action: 'auth', params: 'local' }))
    ws.send(JSON.stringify({ action: 'subscribe', params: 'Q.AAPL,T.AAPL,Q.MSFT,T.MSFT' }))
  } else {
    ws.send(JSON.stringify({
      type: 'hello', apikey: 'local', heartbeat: true, subscribe_data_type: ['trade','quote'],
      subscribe_filter_symbol_id: ['BINANCE_SPOT_BTC_USDT','BINANCE_SPOT_ETH_USDT']
    }))
  }
  return ws
}

try {
  const permanent = await Promise.all([listen(true), listen(false)])
  const start = Date.now(), end = start + seconds * 1000
  let nextLog = start, lastTrades = 0, lastStocks = 0
  do {
    const transient = await listen(false)
    const until = Date.now() - pages % 90 * 86400000
    const path = '/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1000&startTime=' + (until - 60000000) + '&endTime=' + (until - 1)
    const response = await fetch('http://' + address + path, { redirect: 'error' })
    if (!response.ok || (await response.json()).length !== 1000) throw Error('Incomplete history page')
    pages++
    transient.close()
    await sleep(Math.min(5000, Math.max(0, end - Date.now())))
    if (permanent.some(ws => ws.readyState !== WebSocket.OPEN)) throw Error('Lost permanent client')
    const now = Date.now()
    if (now >= nextLog || now >= end) {
      const elapsed = Math.round((now - start) / 1000)
      console.log(JSON.stringify({ elapsed, rssMiB: Math.round(process.memoryUsage.rss() / 1048576), trades, stocks, beats, pages }))
      if (now >= nextLog) {
        if (elapsed > 10 && (lastTrades === trades || lastStocks === stocks)) throw Error('Feed stalled')
        lastTrades = trades
        lastStocks = stocks
        nextLog = now + 60000
      }
    }
  } while (Date.now() < end)
  if (!trades || !stocks || (seconds > 16 && beats < 2)) throw Error('Missing stream data')
} finally {
  service.shutdown()
}
