import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildXlsx } from '../src/lib/xlsx'
import { ZipBuilder, crc32 } from '../src/lib/zip'
import { filePath, safeName, type ExportFile } from '../shared/exportPaths'
// @ts-expect-error — el lector del importador es JavaScript sin tipos.
import { readWorkbook } from '../scripts/import/xlsx.mjs'

/**
 * El formato de «Descargar todo»: el .xlsx que escribe la tableta se lee con
 * el mismo lector que ya usa el importador, y el ZIP lo abre cualquier
 * descompresor estándar (Python lo valida con su CRC).
 */

const dir = mkdtempSync(join(tmpdir(), 'su-export-'))

function hasPython(): boolean {
  try { execFileSync('python3', ['--version']); return true } catch { return false }
}

describe('crc32', () => {
  it('coincide con el valor de referencia', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
  })
})

describe('xlsx', () => {
  it('fechas, dinero, acentos y textos que parecen fórmula se leen tal cual', async () => {
    const bytes = await buildXlsx([
      {
        name: 'Todo',
        columns: ['ID', 'Clienta', 'Fecha', 'Total', 'Nota'],
        rows: [
          [1, 'Ana Pérez Núñez', { date: '2025-03-02' }, { money: 1234550 }, '=SUM(A1)'],
          [2, 'Sin fecha & <raro>', { date: null }, { money: null }, null],
        ],
      },
      { name: '2025-03', columns: ['ID'], rows: [[1]] },
      { name: 'Todo', columns: ['Repetida'], rows: [] },
    ])
    const file = join(dir, 'prueba.xlsx')
    writeFileSync(file, bytes)
    const sheets = readWorkbook(file) as Record<string, unknown[][]>
    expect(Object.keys(sheets)).toEqual(['Todo', '2025-03', 'Todo (2)'])
    expect(sheets.Todo?.[0]).toEqual(['ID', 'Clienta', 'Fecha', 'Total', 'Nota'])
    expect(sheets.Todo?.[1]).toEqual([1, 'Ana Pérez Núñez', { date: '2025-03-02' }, 12345.5, '=SUM(A1)'])
    expect(sheets.Todo?.[2]?.[1]).toBe('Sin fecha & <raro>')
  })
})

describe('zip', () => {
  it('nombres en UTF-8, repetidos renombrados, CRC válido', async () => {
    const zip = new ZipBuilder()
    zip.addBytes('MTY/LEEME.txt', new TextEncoder().encode('hola'))
    zip.addBytes('MTY/Fotos/Clientes/Ana Pérez - MTY-0001 [ID 1]/foto.jpg', new Uint8Array([1, 2, 3]))
    zip.addBytes('MTY/LEEME.txt', new TextEncoder().encode('otra'))
    const blob = zip.finish()
    const file = join(dir, 'prueba.zip')
    writeFileSync(file, new Uint8Array(await blob.arrayBuffer()))
    if (!hasPython()) return
    const out = execFileSync('python3', ['-I', '-c', `
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print('\\n'.join(z.namelist()))
`, file]).toString().trim().split('\n')
    expect(out).toEqual([
      'MTY/LEEME.txt',
      'MTY/Fotos/Clientes/Ana Pérez - MTY-0001 [ID 1]/foto.jpg',
      'MTY/LEEME (2).txt',
    ])
  })
})

describe('rutas de las fotos', () => {
  const base: ExportFile = {
    id: '1a2b3c4d-0000-4000-8000-000000000000', store_id: 'mty', kind: 'item_photo', mime: 'image/webp', bytes: 10,
    created_at: '2025-03-02T10:00:00Z', contract_id: null, label: null, folio: null, customer_name: null,
    item_id: 42, item_code: 'p139', item_name: 'Madelyn', photo_sort: 0,
    payment_id: null, paid_at: null, expense_id: null, spent_at: null,
  }

  it('artículo: carpeta por modelo con su ID, foto con su ID de archivo', () => {
    expect(filePath(base)).toBe('MTY/Fotos/Inventario/p139 - Madelyn [ID 42]/foto 01 [F-1a2b3c4d].webp')
  })

  it('documento con nombre propio: el nombre va en el archivo', () => {
    expect(filePath({
      ...base, kind: 'adjustments', label: 'Guía de envío', item_id: null,
      contract_id: 17, folio: 'MTY-0123', customer_name: 'Ana Pérez',
    })).toMatch(/^MTY\/Fotos\/Clientes\/Ana Pérez - MTY-0123 \[ID 17\]\/.*Guía de envío.*\.webp$/)
  })

  it('comprobante de pago: con el contrato, y dice de qué pago es', () => {
    expect(filePath({
      ...base, kind: 'receipt', mime: 'image/jpeg', item_id: null, store_id: 'cdmx',
      contract_id: 17, folio: 'CDMX-0123', customer_name: 'Ana Pérez', payment_id: 88, paid_at: '2025-03-02',
    })).toBe('CDMX/Fotos/Clientes/Ana Pérez - CDMX-0123 [ID 17]/Pago 2025-03-02 - pago ID 88 [F-1a2b3c4d].jpg')
  })

  it('gasto: por mes', () => {
    expect(filePath({ ...base, kind: 'expense', item_id: null, expense_id: 55, spent_at: '2025-03-14' }))
      .toBe('MTY/Fotos/Gastos/2025-03/Gasto 2025-03-14 - gasto ID 55 [F-1a2b3c4d].webp')
  })

  it('los caracteres que ningún sistema acepta se reemplazan', () => {
    expect(safeName('a/b\\c:d*e?f"g<h>i|j.  ')).toBe('a-b-c-d-e-f-g-h-i-j')
  })
})
