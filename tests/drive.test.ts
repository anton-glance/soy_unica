import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { Kiosk, sql } from './helpers/client'

/**
 * El respaldo en Google Drive, contra un Drive falso (tests/helpers/fakeDrive.ts):
 *
 *   Soy Única - respaldo/<lunes>/…  — sólo carpetas por semana en la raíz;
 *   las fotos se mudan a la semana nueva, se guardan 4 semanas, y si la dueña
 *   manda el respaldo a la papelera se vuelve a armar en carpetas nuevas.
 */

const DRIVE = `http://127.0.0.1:${readFileSync('.wrangler/test-drive-port', 'utf8').trim()}`
const ROOT = 'Soy Única - respaldo'
const owner = new Kiosk()

interface Entry { id: string; path: string; folder: boolean; trashed: boolean }
const tree = async (): Promise<Entry[]> => (await fetch(`${DRIVE}/__tree`)).json() as Promise<Entry[]>
const live = async () => (await tree()).filter((e) => !e.trashed)

async function syncPhotos(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await owner.post<{ uploaded: number; pending: number; error: string | null }>('/api/gdrive/run')
    expect(r.error).toBeNull()
    if (r.pending === 0 || r.uploaded === 0) return
  }
}

const sheet = (path: string, week: string) => owner.raw(`/api/gdrive/sheet?path=${encodeURIComponent(path)}&week=${week}`, {
  method: 'POST', body: new Uint8Array([80, 75, 3, 4]), headers: { 'Content-Type': 'application/octet-stream' },
})

beforeAll(async () => {
  await owner.login('mty', 'owner', '4242')
})

describe('respaldo en Google Drive', () => {
  it('se conecta con el permiso de Google y queda guardado en el servidor', async () => {
    expect(await owner.get('/api/gdrive/status')).toMatchObject({ configured: true, connected: false })
    const go = await owner.raw('/api/gdrive/connect')
    expect(go.status).toBe(302)
    const state = new URL(go.headers.get('location') ?? '').searchParams.get('state') ?? ''
    const back = await owner.raw(`/api/gdrive/callback?code=codigo&state=${encodeURIComponent(state)}`)
    expect(back.headers.get('location')).toContain('drive=ok')
    expect(await owner.get('/api/gdrive/status')).toMatchObject({ connected: true, email: 'respaldo@ejemplo.com' })
  })

  it('todo va dentro de la carpeta de la semana; en la raíz sólo hay semanas', async () => {
    await owner.post('/api/gdrive/begin?week=2026-12-07')
    expect((await sheet('MTY/Ventas.xlsx', '2026-12-07')).status).toBe(200)
    expect((await sheet('LEEME.txt', '2026-12-07')).status).toBe(200)
    await syncPhotos()

    const paths = (await live()).map((e) => e.path)
    expect(paths).toContain(`${ROOT}/2026-12-07/MTY/Ventas.xlsx`)
    expect(paths).toContain(`${ROOT}/2026-12-07/LEEME.txt`)
    expect(paths.some((p) => p.startsWith(`${ROOT}/2026-12-07/MTY/Fotos/Inventario/`))).toBe(true)
    const top = new Set(paths.filter((p) => p.startsWith(`${ROOT}/`)).map((p) => p.split('/')[1]))
    expect([...top]).toEqual(['2026-12-07'])
  })

  it('una semana nueva: las fotos se mudan, las hojas viejas se quedan como copia', async () => {
    const before = (await live()).filter((e) => e.path.startsWith(`${ROOT}/2026-12-07/MTY/Fotos/`) && !e.folder).length
    await owner.post('/api/gdrive/begin?week=2026-12-14')
    expect((await sheet('MTY/Ventas.xlsx', '2026-12-14')).status).toBe(200)

    const paths = (await live()).map((e) => e.path)
    expect(paths).toContain(`${ROOT}/2026-12-07/MTY/Ventas.xlsx`)
    expect(paths).toContain(`${ROOT}/2026-12-14/MTY/Ventas.xlsx`)
    expect(paths.some((p) => p.startsWith(`${ROOT}/2026-12-07/MTY/Fotos`))).toBe(false)
    // Las mismas fotos, ya en la semana nueva: ninguna se volvió a subir.
    expect(paths.filter((p) => p.startsWith(`${ROOT}/2026-12-14/MTY/Fotos/`) && p.includes('[F-')).length).toBe(before)
  })

  it('se guardan sólo las últimas 4 semanas', async () => {
    for (const week of ['2026-12-21', '2026-12-28', '2027-01-04']) {
      await owner.post(`/api/gdrive/begin?week=${week}`)
      await sheet('MTY/Ventas.xlsx', week)
    }
    const weeks = new Set((await live()).filter((e) => e.path.startsWith(`${ROOT}/`)).map((e) => e.path.split('/')[1]))
    expect([...weeks].sort()).toEqual(['2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04'])
  })

  it('si la dueña manda el respaldo a la papelera, se vuelve a armar en carpetas nuevas', async () => {
    const oldRoot = (await live()).find((e) => e.path === ROOT)
    expect((await fetch(`${DRIVE}/__trash?path=${encodeURIComponent(ROOT)}`, { method: 'POST' })).status).toBe(200)

    await syncPhotos()
    const now = await live()
    const root = now.find((e) => e.path === ROOT)
    expect(root?.id).not.toBe(oldRoot?.id)
    // Se rearma en la semana de hoy (la carpeta nueva no sabe de las semanas
    // de prueba de arriba).
    expect(now.some((e) => /^Soy Única - respaldo\/\d{4}-\d{2}-\d{2}\/MTY\/Fotos\/Inventario\//.test(e.path))).toBe(true)
    // Y las hojas quedan pendientes otra vez, para que la tableta las vuelva a subir.
    expect((await owner.get<{ sheets_due: boolean }>('/api/gdrive/status')).sheets_due).toBe(true)
  })

  it('una hoja mandada sola a la papelera se crea de nuevo, no se sigue escribiendo en la papelera', async () => {
    await owner.post('/api/gdrive/begin?week=2027-01-04')
    await sheet('MTY/Pagos.xlsx', '2027-01-04')
    await fetch(`${DRIVE}/__trash?path=${encodeURIComponent(`${ROOT}/2027-01-04/MTY/Pagos.xlsx`)}`, { method: 'POST' })
    await sheet('MTY/Pagos.xlsx', '2027-01-04')
    expect((await live()).some((e) => e.path === `${ROOT}/2027-01-04/MTY/Pagos.xlsx`)).toBe(true)
  })

  it('un respaldo con el formato viejo (carpetas sueltas en la raíz) se acomoda solo', async () => {
    // Se hace creer al sistema que las carpetas de la semana estaban sueltas
    // en la raíz, como en la primera versión, y sin semana vigente.
    const week = (await live()).find((e) => /^Soy Única - respaldo\/\d{4}-\d{2}-\d{2}$/.test(e.path))?.path.split('/')[1] as string
    const photos = (await live()).filter((e) => e.path.startsWith(`${ROOT}/${week}/MTY/Fotos/`) && e.path.includes('[F-')).length
    await sql(`UPDATE gdrive_items SET path = replace(path, '${ROOT}/${week}/', '${ROOT}/') WHERE path LIKE '${ROOT}/${week}/%'`)
    await sql(`UPDATE gdrive_auth SET current_week = NULL`)

    await owner.post('/api/gdrive/begin?week=2027-02-01')
    const now = await live()
    // Las fotos se mudaron a la semana nueva, sin volver a subirse…
    expect(now.filter((e) => e.path.startsWith(`${ROOT}/2027-02-01/MTY/Fotos/`) && e.path.includes('[F-')).length).toBe(photos)
    // …y en la raíz no quedó nada suelto: sólo semanas.
    const top = new Set(now.filter((e) => e.path.startsWith(`${ROOT}/`)).map((e) => e.path.split('/')[1]))
    expect([...top].every((name) => /^\d{4}-\d{2}-\d{2}$/.test(name ?? ''))).toBe(true)
  })

  it('desconectar borra el permiso', async () => {
    await owner.post('/api/gdrive/disconnect')
    expect(await owner.get('/api/gdrive/status')).toMatchObject({ connected: false })
  })
})
