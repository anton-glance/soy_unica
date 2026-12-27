import { Hono } from 'hono'
import type { AppEnv, Env } from './lib/env'
import { errorResponse } from './lib/errors'
import { requireSession, sellersInsertAndSelectOnly } from './lib/auth'
import auth from './routes/auth'
import items from './routes/items'
import sessions from './routes/sessions'
import contracts from './routes/contracts'
import payments from './routes/payments'
import expenses from './routes/expenses'
import uploads from './routes/uploads'
import files from './routes/files'
import settings from './routes/settings'
import storage from './routes/storage'
import maintenance from './routes/maintenance'
import search from './routes/search'
import clients from './routes/clients'
import reports from './routes/reports'
import points from './routes/points'
import exportAll from './routes/export'
import gdrive from './routes/gdrive'
import { runPhotoBatch } from './lib/gdrive'
import { cleanupResiduals, isCleanupRun } from './lib/cleanup'
import { reapAbandoned } from './lib/reaper'

const app = new Hono<AppEnv>()

app.onError((err, c) => errorResponse(c, err))

app.get('/api/health', (c) => c.json({ ok: true }))

// Sin cookie no se llega a nada más. La sucursal y el rol viven ahí y en
// ningún otro lado: ninguna ruta lee `store_id` ni `role` del cuerpo.
app.route('/api/auth', auth)
app.use('/api/*', requireSession, sellersInsertAndSelectOnly)

app.route('/api/items', items)
app.route('/api/sessions', sessions)
app.route('/api/contracts', contracts)
app.route('/api/payments', payments)
app.route('/api/expenses', expenses)
app.route('/api/uploads', uploads)
app.route('/api/files', files)
app.route('/api/settings', settings)
app.route('/api/storage', storage)
app.route('/api/maintenance', maintenance)
app.route('/api/search', search)
app.route('/api/clients', clients)
app.route('/api/reports', reports)
app.route('/api/points', points)
app.route('/api/export', exportAll)
app.route('/api/gdrive', gdrive)

app.all('/api/*', (c) => c.json({ error: 'Esa ruta no existe.', code: 'not_found' }, 404))

// Everything else is the app: the client router owns /print/... too.
app.all('*', async (c) => {
  if (!c.env.ASSETS) return c.text('La aplicación no está compilada. Usa `npm run dev`.', 404)
  return c.env.ASSETS.fetch(c.req.raw)
})

/**
 * El cron corre cada 10 minutos (wrangler.toml):
 *
 *   · En punto de cada hora, el barrido de sesiones abandonadas. Una sesión
 *     abandonada no la cierra nadie: la cierra el tiempo. También corre al
 *     abrir una sesión nueva, que es cuando de verdad importa.
 *   · Una vez al día, de madrugada, la limpieza de residuos (archivos sin foto
 *     o sueltos). Recorre todas las fotos: cada 10 minutos podía agotar el límite
 *     diario de lecturas de D1, y sólo borra lo que lleva 7 días suelto.
 *   · Cada vez, una tanda de fotos al respaldo de Google Drive, si está
 *     conectado. Son tandas chicas porque el plan gratuito da ~10 ms de CPU y
 *     50 peticiones por invocación: ~12 fotos cada 10 minutos, unas 1 700 al
 *     día, sin que ningún dispositivo tenga que estar prendido.
 */
async function scheduled(event: ScheduledController, env: Env): Promise<void> {
  if (new Date(event.scheduledTime).getUTCMinutes() < 10) {
    for (const store of ['mty', 'cdmx']) {
      const reaped = await reapAbandoned(env.DB, store)
      if (reaped.length > 0) console.log(`barrido ${store}: ${reaped.length} sesiones abandonadas`)
    }
  }
  if (isCleanupRun(event.scheduledTime)) {
    const cleaned = await cleanupResiduals(env)
    if (cleaned.missing + cleaned.loose > 0) console.log(`limpieza: ${cleaned.missing} sin foto, ${cleaned.loose} sueltos`)
  }
  const backup = await runPhotoBatch(env)
  if (backup.uploaded > 0 || backup.error) console.log(`respaldo: ${backup.uploaded} fotos subidas, ${backup.pending} pendientes${backup.error ? ` · ${backup.error}` : ''}`)
}

export default { fetch: app.fetch, scheduled }
