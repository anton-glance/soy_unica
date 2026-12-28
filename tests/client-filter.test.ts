import { describe, expect, it } from 'vitest'
import { activeRanges, customProblem, inRanges } from '../src/lib/clientFilter'

const today = '2026-12-30' // miércoles

describe('embudo de «Registrada»', () => {
  it('sin nada marcado no filtra', () => {
    expect(inRanges('2020-01-01', activeRanges({ keys: [], from: '', to: '' }, today))).toBe(true)
  })

  it('varias opciones se suman', () => {
    const ranges = activeRanges({ keys: ['week', 'last_month'], from: '', to: '' }, today)
    expect(ranges).toEqual([['2026-12-28', '2026-12-30'], ['2026-11-01', '2026-11-30']])
    expect(inRanges('2026-12-29', ranges)).toBe(true)
    expect(inRanges('2026-11-15', ranges)).toBe(true)
    expect(inRanges('2026-12-20', ranges)).toBe(false)
  })

  it('el rango a la medida no acepta fechas futuras, al revés ni a medias', () => {
    expect(customProblem('2026-12-01', '2026-12-31', today)).toMatch(/futura/)
    expect(customProblem('2027-01-02', '2026-12-30', today)).toMatch(/futura/)
    expect(customProblem('2026-12-20', '2026-12-10', today)).toMatch(/posterior/)
    expect(customProblem('2026-12-20', '', today)).toMatch(/dos fechas/)
    expect(customProblem('2026-12-30', '2026-12-30', today)).toBeNull()
    expect(activeRanges({ keys: ['custom'], from: '2026-12-20', to: '2026-12-10' }, today)).toEqual([])
    expect(activeRanges({ keys: ['custom'], from: '2026-12-01', to: '2026-12-10' }, today)).toEqual([['2026-12-01', '2026-12-10']])
  })
})
