import { addMonths } from './dates'

/**
 * Los datos de una clienta y qué se acepta en cada uno. Una sola regla para
 * «Datos de la novia», «Clienta nueva» y «Editar datos», en la pantalla y en el
 * servidor.
 */
export interface CustomerData { name: string; apellido: string; phone: string; wedding_date: string | null }
export interface CustomerProblem { field: keyof CustomerData; message: string }

export const NAME_MAX = 60
export const WEDDING_EARLY = 'La fecha del evento no puede ser anterior a hoy.'
/** Una boda a más de diez años es un año mal tecleado. */
const YEARS = 10
export const weddingMax = (today: string): string => addMonths(today, YEARS * 12)

/** Los dígitos del teléfono, sin el «52» del país si venía escrito. */
export function phoneDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  return digits.length === 12 && digits.startsWith('52') ? digits.slice(2) : digits
}

/** 'AAAA-MM-DD' que sí existe en el calendario: el 31 de febrero no. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/**
 * Lo primero que está mal, o null. Al corregir (`before`) sólo se revisa lo que
 * cambió: hay clientas importadas sin apellido o sin teléfono, y su boda ya
 * pudo haber pasado. Una fecha nueva siempre es de hoy en adelante.
 */
export function customerProblem(next: CustomerData, today: string, before?: CustomerData): CustomerProblem | null {
  const changed = (field: keyof CustomerData) => !before || (next[field] ?? '') !== (before[field] ?? '')
  if (!next.name) return { field: 'name', message: 'Falta el nombre.' }
  if (changed('name') && next.name.length > NAME_MAX) return { field: 'name', message: `El nombre es muy largo (máximo ${NAME_MAX} letras).` }
  if (changed('apellido')) {
    if (!next.apellido) return { field: 'apellido', message: 'Falta el apellido.' }
    if (next.apellido.length > NAME_MAX) return { field: 'apellido', message: `El apellido es muy largo (máximo ${NAME_MAX} letras).` }
  }
  if (changed('phone') && phoneDigits(next.phone).length !== 10) return { field: 'phone', message: 'El teléfono debe traer 10 dígitos.' }
  const wedding = next.wedding_date
  if (wedding && changed('wedding_date')) {
    if (!isCalendarDate(wedding)) return { field: 'wedding_date', message: 'La fecha del evento no es válida.' }
    if (wedding < today) return { field: 'wedding_date', message: WEDDING_EARLY }
    if (wedding > weddingMax(today)) return { field: 'wedding_date', message: 'Revisa el año de la fecha del evento.' }
  }
  return null
}
