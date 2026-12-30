import { DAY, HOUR, MINUTE } from './catalogue.js'

const nyHour = new Intl.DateTimeFormat('en-US', {
  hourCycle: 'h23', hour: '2-digit', timeZone: 'America/New_York'
})
const calendar = new Map()
const weekday = t => new Date(t).getUTCDay()
export const floor = (t, width) => Math.floor(t / width) * width

// Gregorian computus for Good Friday.
function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100
  const f = Math.floor((b + 8) / 25)
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - f + 1) / 3) + 15) % 30
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114
  return Date.UTC(year, Math.floor(n / 31) - 1, n % 31 + 1)
}

function session(day) {
  const dow = weekday(day)
  if (dow === 0 || dow === 6) return null
  const year = new Date(day).getUTCFullYear()
  const date = (month, d) => Date.UTC(year, month - 1, d)
  const nth = (month, target, n) => {
    const start = date(month, 1)
    return start + ((target - weekday(start) + 7) % 7 + 7 * (n - 1)) * DAY
  }
  const observed = t => t + (weekday(t) === 6 ? -DAY : weekday(t) === 0 ? DAY : 0)
  const thanksgiving = nth(11, 4, 4)
  const closed = [
    observed(date(1, 1)), nth(1, 1, 3), nth(2, 1, 3), easter(year) - 2 * DAY,
    nth(6, 1, 1) - 7 * DAY, observed(date(7, 4)), nth(9, 1, 1),
    thanksgiving, observed(date(12, 25))
  ]
  if (year >= 2022) closed.push(observed(date(6, 19)))
  if (closed.includes(day)) return null
  const short = [date(7, 3), thanksgiving + DAY, date(12, 24)].includes(day)
  const midnight = day + (12 - Number(nyHour.format(day + 12 * HOUR))) * HOUR
  return { open: midnight + 570 * MINUTE, end: midnight + (short ? 13 : 16) * HOUR }
}

// Regular sessions always lie within one UTC date, even across DST changes.
export function hours(t) {
  const day = floor(t, DAY)
  if (!calendar.has(day)) {
    if (calendar.size >= 512) calendar.delete(calendar.keys().next().value)
    calendar.set(day, session(day))
  }
  return calendar.get(day)
}

export function isOpen(t) {
  const s = hours(t)
  return !!s && t >= s.open && t < s.end
}

export function lastMinute(t) {
  for (let day = floor(t, DAY); ; day -= DAY) {
    const s = hours(day)
    if (s && t >= s.open) return Math.min(floor(t, MINUTE), s.end - MINUTE)
  }
}

export function nextOpen(t) {
  for (let day = floor(t, DAY); ; day += DAY) {
    const s = hours(day)
    if (s && s.open >= t) return s.open
  }
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) {
    throw Error('Expected UTC ISO timestamp')
  }
  const t = Date.parse(value)
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw Error('Invalid date')
  }
  return t
}
