import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { MINUTE } from './catalogue.js'
import { timestamp } from './clock.js'
import { Engine } from './engine.js'
import { history } from './historyHttp.js'
import { modes, readScript } from './modes.js'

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

export function createService(cfg, handleRequest = history) {
  guard(process.env)
  const engine = new Engine(cfg)
  const server = createServer((req, res) => {
    handleRequest(req, res, engine).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  server.shutdown = () => server.close()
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
