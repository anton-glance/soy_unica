import { beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Kiosk } from './helpers/client'
import { signedContract } from './helpers/contract'
import { buildExport, type Tables } from '../src/lib/exportBuild'
import type { ExportFile } from '../shared/exportPaths'
// @ts-expect-error — el lector del importador es JavaScript sin tipos.
import { readWorkbook } from '../scripts/import/xlsx.mjs'

/**
 * «Descargar todo» de punta a punta, del lado del servidor y del armado: la
 * dueña lee la base entera en páginas, se arman los mismos Excel que arma la
 * tableta, y se abren con el lector del importador.
 */

const owner = new Kiosk()
const seller = new Kiosk()
let folio = ''

async function readAll(): Promise<{ tables: Tables; files: ExportFile[] }> {
  const summary = await owner.get<{ counts: Record<string, number> }>('/api/export/summary')
  const tables: Tables = {}
  for (const table of Object.keys(summary.counts)) {
    const rows: Record<string, unknown>[] = []
    let after: number | null = 0
    while (after !== null) {
      const page: { rows: Record<string, unknown>[]; next: number | null } = await owner.get(`/api/export/rows/${table}?after=${after}&limit=200`)
      rows.push(...page.rows)
      after = page.next
    }
    tables[table] = rows
  }
  const files: ExportFile[] = []
  let cursor: string | null = ''
  while (cursor !== null) {
    const page: { files: ExportFile[]; next: string | null } = await owner.get(`/api/export/files?after=${encodeURIComponent(cursor)}&limit=200`)
    files.push(...page.files)
    cursor = page.next
  }
  return { tables, files }
}

beforeAll(async () => {
  await owner.login('mty', 'owner', '4242')
  await seller.login('mty', 'seller', '1111')
  ;({ folio } = await signedContract(seller, { name: 'Exporta', apellido: 'Todo', phone: '8110001401' }))
})

describe('datos para «Descargar todo»', () => {
  it('es sólo de la dueña', async () => {
    expect((await seller.refusal('/api/export/summary', undefined, 'GET')).status).toBe(403)
    expect((await seller.refusal('/api/export/rows/customers', undefined, 'GET')).status).toBe(403)
  })

  it('trae las dos sucursales, pagina, y nunca los NIP', async () => {
    const stores = await owner.get<{ rows: { id: string }[] }>('/api/export/rows/stores')
    expect(stores.rows.map((r) => r.id).sort()).toEqual(['cdmx', 'mty'])

    const page = await owner.get<{ rows: unknown[]; next: number | null }>('/api/export/rows/users?after=0&limit=1')
    expect(page.rows).toHaveLength(1)
    expect(page.next).not.toBeNull()
    const users = await owner.get<{ rows: Record<string, unknown>[] }>('/api/export/rows/users?limit=1000')
    expect(users.rows.every((u) => !('pin_hash' in u) && !('pin_salt' in u))).toBe(true)

    expect((await owner.refusal('/api/export/rows/sqlite_master', undefined, 'GET')).status).toBe(400)
  })

  it('cada foto se descarga por su id', async () => {
    const { files } = await owner.get<{ files: ExportFile[] }>('/api/export/files?limit=1')
    const first = files[0] as ExportFile
    const res = await owner.raw(`/api/export/file/${first.id}`)
    expect(res.status).toBe(200)
    expect((await res.arrayBuffer()).byteLength).toBe(first.bytes)
  })
})

describe('el armado del respaldo', () => {
  it('produce la estructura prometida y los Excel se abren', async () => {
    const { tables, files } = await readAll()
    const built = await buildExport(tables, files, new Date('2026-12-16T18:00:00Z'))
    const paths = built.files.map((f) => f.path)
    for (const store of ['MTY', 'CDMX']) {
      for (const name of ['Inventario', 'Clientes', 'Ventas', 'Pagos', 'Gastos', 'Índice de fotos']) {
        expect(paths).toContain(`${store}/${name}.xlsx`)
      }
    }
    expect(paths).toContain('LEEME.txt')
    expect(paths).toContain('Ajustes.xlsx')
    expect(paths).toContain('Datos originales/contracts.csv')

    // Todas las fotos tienen ruta, ninguna se repite, y las del inventario van
    // en la carpeta de su modelo.
    expect(built.photos).toHaveLength(files.length)
    expect(new Set(built.photos.map((p) => p.path)).size).toBe(files.length)
    expect(built.photos.filter((p) => p.kind === 'item_photo' && p.item_id !== null).every((p) => /^MTY\/Fotos\/Inventario\/.+ \[ID \d+\]\/foto \d\d \[F-[0-9a-f]{8}\]\.webp$/.test(p.path))).toBe(true)

    // Para revisarlos a mano: EXPORT_DUMP_DIR=/ruta npx vitest run tests/export.test.ts
    const dump = process.env.EXPORT_DUMP_DIR
    if (dump) {
      for (const f of built.files) {
        mkdirSync(dirname(join(dump, f.path)), { recursive: true })
        writeFileSync(join(dump, f.path), f.bytes)
      }
    }

    const dir = mkdtempSync(join(tmpdir(), 'su-built-'))
    const ventas = built.files.find((f) => f.path === 'MTY/Ventas.xlsx')
    writeFileSync(join(dir, 'ventas.xlsx'), ventas?.bytes as Uint8Array)
    const sheets = readWorkbook(join(dir, 'ventas.xlsx')) as Record<string, unknown[][]>
    expect(Object.keys(sheets)).toEqual(expect.arrayContaining(['Todo', 'Renglones', 'Plan de pagos', 'Ajustes de valor']))
    expect(sheets.Todo?.[0]?.slice(0, 3)).toEqual(['Contrato ID', 'Folio', 'Estado'])
    expect(sheets.Todo?.some((row) => row?.[1] === folio)).toBe(true)
    // Clientes: «Todo» y una hoja por clienta, con su contrato adentro.
    const clientes = built.files.find((f) => f.path === 'MTY/Clientes.xlsx')
    writeFileSync(join(dir, 'clientes.xlsx'), clientes?.bytes as Uint8Array)
    const book = readWorkbook(join(dir, 'clientes.xlsx')) as Record<string, unknown[][]>
    const names = Object.keys(book)
    expect(names[0]).toBe('Todo')
    const ficha = names.find((n) => n.endsWith('Exporta Todo')) as string
    expect(ficha).toBeDefined()
    expect((book[ficha] ?? []).some((row) => row?.[0] === `Contrato ${folio}`)).toBe(true)

    // Además de «Todo» hay al menos una hoja por mes (AAAA-MM).
    expect(Object.keys(sheets).some((n) => /^\d{4}-\d{2}$/.test(n))).toBe(true)
  })
})

describe('residuos', () => {
  it('una foto quitada de un artículo se borra, y lo suelto no sale en la exportación', async () => {
    const { items } = await owner.get<{ items: { id: number }[] }>('/api/items')
    const item = items[0] as { id: number }
    const { photos } = await owner.get<{ photos: { id: string }[] }>(`/api/items/${item.id}`)
    const keep = photos.map((p) => p.id)
    const extra = await owner.upload('item_photo')
    await owner.put(`/api/items/${item.id}/photos`, { photos: [...keep, extra].map((file_id, i) => ({ file_id, is_primary: i === 0 })) })
    expect((await owner.raw(`/api/files/${extra}`)).status).toBe(200)

    // Se quita: el archivo deja de existir.
    await owner.put(`/api/items/${item.id}/photos`, { photos: keep.map((file_id, i) => ({ file_id, is_primary: i === 0 })) })
    expect((await owner.raw(`/api/files/${extra}`)).status).toBe(404)

    // Una foto tomada y nunca amarrada no sale en la lista de la exportación.
    const loose = await owner.upload('receipt')
    const { files } = await owner.get<{ files: { id: string }[] }>('/api/export/files?limit=1000')
    expect(files.some((f) => f.id === loose)).toBe(false)
  })
})

describe('Google Drive', () => {
  it('sin configurar lo dice, y no deja conectar', async () => {
    const status = await owner.get<{ configured: boolean; connected: boolean }>('/api/gdrive/status')
    expect(status).toMatchObject({ configured: false, connected: false })
    expect((await owner.refusal('/api/gdrive/connect', undefined, 'GET')).status).toBe(409)
  })

  it('es sólo de la dueña', async () => {
    expect((await seller.refusal('/api/gdrive/status', undefined, 'GET')).status).toBe(403)
  })
})
