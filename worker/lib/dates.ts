import { isCalendarDate } from '../../shared/customer'
import { toUTC } from '../../shared/dates'

export { addMonths, daysBetween } from '../../shared/dates'

/** Fechas de calendario como 'YYYY-MM-DD'; marcas de tiempo como ISO en UTC. */

export function nowIso(at: Date = new Date()): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function todayISO(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10)
}

/** El día de hoy en la tienda: en UTC, desde las seis de la tarde ya es mañana. */
export function todayMX(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

export function isDate(value: unknown): value is string {
  return isCalendarDate(value)
}

export function addDays(date: string, days: number): string {
  const d = toUTC(date)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/**
 * El lunes de la semana a la que pertenece la fecha. La tienda cuenta la
 * semana de lunes a domingo, no de domingo a sábado.
 */
export function weekStart(date: string): string {
  const d = toUTC(date)
  // getUTCDay(): 0 = domingo. El domingo pertenece a la semana que empezó
  // el lunes anterior, seis días atrás.
  const back = (d.getUTCDay() + 6) % 7
  return addDays(date, -back)
}

/** dd/mm/aaaa, como se lee en la tienda. */
export function formatDateMX(date: string): string {
  const [y, m, d] = date.split('-')
  return `${d}/${m}/${y}`
}
