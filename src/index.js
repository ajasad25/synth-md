import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { WebSocketServer } from 'ws'
import { MINUTE } from './catalogue.js'
import { floor, isOpen, timestamp } from './clock.js'
import { coinapi } from './coinapiWs.js'
import { Engine } from './engine.js'
import { history } from './historyHttp.js'
import { massive } from './massiveWs.js'
import { modes, readScript } from './modes.js'

const dialects = { '/stocks': massive, '/coinapi/v1/': coinapi, '/v1/': coinapi }
// Large enough for one subscribe frame naming a whole stock universe.
const MAX_MESSAGE = 1024 * 1024
const MAX_BACKLOG = 256 * 1024
const MAX_CLIENTS = 128
const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: MAX_MESSAGE })

export function guard(env) {
  if (!['development', 'test'].includes(env.NODE_ENV)) {
    throw Error('Refusing to start. NODE_ENV must be development or test.')
  }
}

function integer(value, min, max) {
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min || +value > max) {
    throw Error('Invalid integer option')
  }
  return +value
}

export function config(args, env) {
  guard(env)
  const names = ['mode', 'seed', 'epoch', 'tick-ms', 'history-days', 'bind', 'port', 'now', 'script', 'inject-fault']
  const { values } = parseArgs({ args, options: Object.fromEntries(names.map(k => [k, { type: 'string' }])) })
  const mode = values.mode ?? env.SYNTH_MODE ?? 'wave'
  if (mode !== 'script' && !Object.hasOwn(modes, mode)) throw Error('Invalid mode')
  const fault = values['inject-fault']
  if (fault !== undefined && !['fault-crossed','fault-locked','fault-stale'].includes(fault)) throw Error('Invalid fault')
  const tickMs = integer(values['tick-ms'] ?? env.SYNTH_TICK_MS ?? 1000, 100, 5000)
  if (MINUTE % tickMs) throw Error('Tick interval must divide one minute')
  const bind = values.bind ?? '127.0.0.1'
  if (!['127.0.0.1','::1','0.0.0.0'].includes(bind)) throw Error('Invalid bind address')
  if ((mode === 'script') !== (values.script !== undefined)) throw Error('Use --mode script with --script FILE')
  const now = values.now === undefined ? null : timestamp(values.now)
  return {
    mode, fault, tickMs, bind,
    port: integer(values.port ?? 8090, 1, 65535),
    seed: integer(values.seed ?? env.SYNTH_SEED ?? 1, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    epoch: timestamp(values.epoch ?? env.SYNTH_EPOCH ?? '2026-01-01T00:00:00.000Z'),
    historyDays: integer(values['history-days'] ?? env.SYNTH_HISTORY_DAYS ?? 90, 60, 3650),
    scripts: mode === 'script' ? readScript(values.script) : null,
    frozen: now !== null,
    now: now === null ? Date.now : () => now
  }
}

export class Hub {
  clients = new Set()

  constructor(engine) {
    this.engine = engine
  }

  connect(path, io) {
    const dialect = dialects[path]
    const client = {
      io, dialect, auth: false, filters: new Map(), i: 0, q: 0, last: -Infinity,
      receive: msg => dialect.receive(client, msg, this.engine)
    }
    this.clients.add(client)
    return client
  }

  pulse(now) {
    const { tickMs, fault } = this.engine.cfg
    const shared = new Map()
    // Every client sees the same print of a symbol.
    const print = (asset, t) => {
      if (!shared.has(asset)) {
        const p = this.engine.print(asset, t)
        if (fault === 'fault-crossed') [p.bid, p.ask] = [p.ask, p.bid]
        if (fault === 'fault-locked') p.bid = p.ask
        shared.set(asset, p)
      }
      return shared.get(asset)
    }
    for (const c of this.clients) {
      if (!c.auth || !c.filters.size || (fault === 'fault-stale' && c.last !== -Infinity)) continue
      const t = floor(now, c.dialect.stock && !isOpen(now) ? 5000 : tickMs)
      if (t <= c.last) continue
      c.last = t
      for (const message of c.dialect.messages(c, t, asset => print(asset, t))) c.io.send(message)
    }
  }

  heartbeat() {
    for (const c of this.clients) {
      c.io.ping()
      if (c.auth) c.io.send(c.dialect.heartbeat)
    }
  }

  start() {
    const run = () => {
      if (this.clients.size) this.pulse(this.engine.cfg.now())
      const ms = this.engine.cfg.tickMs
      const wall = Date.now()
      this.timer = setTimeout(run, Math.min(ms - wall % ms, 5000 - wall % 5000))
    }
    run()
    this.beat = setInterval(() => this.heartbeat(), 15000)
  }

  stop() {
    clearTimeout(this.timer)
    clearInterval(this.beat)
    for (const c of this.clients) c.io.destroy()
  }
}

function upgrade(req, socket, head, hub) {
  const abort = () => socket.destroy()
  socket.on('error', abort)
  // The consumers are server processes, so a browser Origin is always refused.
  if (!Object.hasOwn(dialects, req.url) || req.headers.origin || hub.clients.size >= MAX_CLIENTS) {
    return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  }
  wss.handleUpgrade(req, socket, head, ws => {
    socket.off('error', abort)
    attach(ws, req.url, hub)
  })
}

function attach(ws, path, hub) {
  let alive = true
  const client = hub.connect(path, {
    send(data) {
      if (ws.readyState !== ws.OPEN) return
      if (ws.bufferedAmount > MAX_BACKLOG) return ws.terminate()
      ws.send(JSON.stringify(data))
    },
    ping() {
      if (!alive) return ws.terminate()
      alive = false
      if (ws.readyState === ws.OPEN) ws.ping()
    },
    close: code => ws.close(code),
    destroy: () => ws.terminate()
  })
  ws.on('pong', () => { alive = true })
  // ws sends the matching close code itself. The listener only prevents a crash.
  ws.on('error', () => {})
  ws.on('close', () => hub.clients.delete(client))
  ws.on('message', (data, binary) => {
    if (ws.readyState !== ws.OPEN) return
    if (binary) return ws.close(1003)
    let packet
    try { packet = JSON.parse(data.toString()) } catch { return ws.close(1007) }
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return ws.close(1008)
    client.receive(packet)
  })
}

export function createService(cfg, handleRequest = history) {
  guard(process.env)
  const engine = new Engine(cfg)
  const server = createServer((req, res) => {
    handleRequest(req, res, engine).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  const hub = new Hub(engine)
  server.on('upgrade', (req, socket, head) => upgrade(req, socket, head, hub))
  server.once('listening', () => hub.start())
  server.once('close', () => hub.stop())
  server.shutdown = () => {
    hub.stop()
    server.close()
  }
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cfg = config(process.argv.slice(2), process.env)
    const server = createService(cfg)
    server.on('error', () => {
      console.error('synth-md failed to listen')
      process.exitCode = 1
    })
    process.once('SIGTERM', () => server.shutdown())
    process.once('SIGINT', () => server.shutdown())
    server.listen(cfg.port, cfg.bind, () => {
      console.log(JSON.stringify({ synthetic: true, mode: cfg.mode, bind: cfg.bind, port: cfg.port, fault: cfg.fault }))
    })
  } catch {
    console.error('Refusing to start. Require NODE_ENV=development or test and valid synth-md options.')
    process.exitCode = 1
  }
}
