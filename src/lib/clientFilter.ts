import { rangeFor, type PeriodKey } from './period'

/** Los filtros de las columnas de Clientes e Inventario. Vacío = sin filtrar. */
export interface DateFilter { keys: PeriodKey[]; from: string; to: string }
export const NO_DATES: DateFilter = { keys: [], from: '', to: '' }

/** La fecha en el reloj de la tableta: guardada en UTC, de noche ya era «mañana». */
export function localDate(iso: string): string {
  // Una fecha sola, sin hora, ya es el día: pasarla por el reloj la atrasaría.
  if (iso.length <= 10) return iso
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Qué está mal en el rango escrito a mano; null si se puede usar. */
export function customProblem(from: string, to: string, today: string): string | null {
  if (!from || !to) return 'Escribe las dos fechas.'
  if (from > today || to > today) return 'No se puede escoger una fecha futura.'
  if (from > to) return '«Desde» no puede ser posterior a «Hasta».'
  return null
}

/** Los rangos que sí aplican. Uno a la medida incompleto o mal escrito no cuenta. */
export function activeRanges(f: DateFilter, today: string): [string, string][] {
  return f.keys.flatMap((key): [string, string][] => {
    if (key !== 'custom') return [rangeFor(key, today)]
    return customProblem(f.from, f.to, today) === null ? [[f.from, f.to]] : []
  })
}

/** Marca o desmarca una opción. */
export const toggle = <T>(list: readonly T[], value: T): T[] =>
  list.includes(value) ? list.filter((x) => x !== value) : [...list, value]

export const inRanges = (date: string, ranges: readonly [string, string][]): boolean =>
  ranges.length === 0 || ranges.some(([from, to]) => date >= from && date <= to)
