import { describe, expect, it } from 'vitest'
import { fitColumns } from '../src/lib/fitColumns'

const sum = (w: number[]) => w.reduce((a, b) => a + b, 0)
const cols = [
  { natural: 60, min: 60, shrink: 0, fixed: true },
  { natural: 300, min: 80, shrink: 1 },
  { natural: 200, min: 90, shrink: 2 },
  { natural: 100, min: 70, shrink: 0 },
]

describe('anchos de columna', () => {
  it('si sobra lugar, llena el ancho y la foto no crece', () => {
    const w = fitColumns(cols, 1000)
    expect(sum(w)).toBe(1000)
    expect(w[0]).toBe(60)
    expect(w.every((x, i) => x >= (cols[i]?.natural ?? 0))).toBe(true)
  })

  it('primero se encoge el nombre; el teléfono sólo cuando el nombre ya no puede', () => {
    expect(fitColumns(cols, 500)).toEqual([60, 140, 200, 100])
    expect(fitColumns(cols, 380)).toEqual([60, 80, 140, 100])
  })

  it('nada baja de su encabezado: la suma pasa del ancho y la tabla se desliza', () => {
    expect(fitColumns(cols, 200)).toEqual([60, 80, 90, 100])
  })

  it('no pierde ni un pixel al repartir', () => {
    for (let room = 330; room < 900; room += 7) expect(sum(fitColumns(cols, room))).toBe(room)
  })
})
