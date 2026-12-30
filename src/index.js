import { parseArgs } from 'node:util'
import { MINUTE } from './catalogue.js'
import { timestamp } from './clock.js'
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
