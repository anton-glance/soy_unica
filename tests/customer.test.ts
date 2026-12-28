import { describe, expect, it } from 'vitest'
import { todayMX } from '../worker/lib/dates'
import { customerProblem, isCalendarDate, phoneDigits } from '../shared/customer'

const today = '2026-12-28'
const good = { name: 'Ana', apellido: 'Ruiz', phone: '8112345678', wedding_date: '2027-05-08' }
const field = (over: object, before?: typeof good) => customerProblem({ ...good, ...over }, today, before)?.field ?? null

describe('los datos de una clienta', () => {
  it('nueva: nombre, apellido, diez dígitos y una boda posible', () => {
    expect(field({})).toBeNull()
    expect(field({ wedding_date: null })).toBeNull()
    expect(field({ name: '' })).toBe('name')
    expect(field({ apellido: '' })).toBe('apellido')
    expect(field({ phone: '811234567' })).toBe('phone')
    expect(field({ phone: '81123456789' })).toBe('phone')
    for (const wedding_date of ['0592-02-28', '2027-02-31', '2026-12-27', '5927-01-01']) expect(field({ wedding_date })).toBe('wedding_date')
  })

  it('al corregir sólo revisa lo que cambió', () => {
    const old = { name: 'Ana', apellido: '', phone: '', wedding_date: '2025-01-10' }
    expect(customerProblem({ ...old, name: 'Anita' }, today, old)).toBeNull()
    expect(customerProblem({ ...old, phone: '123' }, today, old)?.field).toBe('phone')
    expect(field({ apellido: '' }, good)).toBe('apellido')
    expect(field({ wedding_date: '0592-02-28' }, good)).toBe('wedding_date')
    // Una fecha nueva, también al corregir: de hoy en adelante.
    expect(field({ wedding_date: '2026-12-27' }, good)).toBe('wedding_date')
    expect(field({ wedding_date: today }, good)).toBeNull()
  })

  it('«hoy» es el día de la tienda, no el de Londres', () => {
    expect(todayMX(new Date('2026-12-29T03:00:00Z'))).toBe('2026-12-28')
    expect(todayMX(new Date('2026-12-29T06:00:00Z'))).toBe('2026-12-29')
  })

  it('el 52 del país no cuenta y el 31 de febrero no existe', () => {
    expect(phoneDigits('+52 81 1234 5678')).toBe('8112345678')
    expect(isCalendarDate('2028-02-29')).toBe(true)
    expect(isCalendarDate('2027-02-29')).toBe(false)
  })
})
