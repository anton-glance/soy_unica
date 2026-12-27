import { all, stmt } from './db'
import type { Env } from './env'
import { UNLINKED, deleteIfUnlinked } from './files'
import { markReview } from '../routes/items'

/** ¿Le toca la limpieza a esta corrida del cron? Una al día: 09:30 UTC, 3:30 a.m. en México. */
export function isCleanupRun(scheduledTime: number): boolean {
  const at = new Date(scheduledTime)
  return at.getUTCHours() === 9 && Math.floor(at.getUTCMinutes() / 10) === 3
}

/**
 * Limpieza de residuos. La corre el cron una vez al día, en tandas chicas:
 *
 *   1. Archivos cuya foto ya no existe en el almacenamiento (el respaldo los
 *      encuentra y los marca `archive_ref = 'missing'`; por ejemplo, fotos
 *      del catálogo del sitio que nunca llegaron a subirse). Se quita el
 *      renglón —y con él la foto del artículo—, y el artículo vuelve a
 *      calcular si le falta foto.
 *   2. Archivos sueltos con más de 7 días (ver `UNLINKED`): fotos quitadas o
 *      reemplazadas, de artículos borrados, o tomadas en un formulario que
 *      nunca se guardó. Los 7 días dejan terminar lo que se está capturando.
 */
export async function cleanupResiduals(env: Env, limit = 50): Promise<{ missing: number; loose: number }> {
  const missing = await all<{ id: string; item_id: number | null }>(env.DB,
    `SELECT f.id, ip.item_id FROM files f LEFT JOIN item_photos ip ON ip.file_id = f.id
      WHERE f.archive_ref = 'missing' LIMIT ?`, limit)
  if (missing.length > 0) {
    const ids = [...new Set(missing.map((m) => m.id))]
    await env.DB.batch(ids.flatMap((id) => [
      // El gasto conserva su renglón; sólo pierde la foto que ya no existía.
      stmt(env.DB, `UPDATE expenses SET file_id = NULL WHERE file_id = ?`, id),
      stmt(env.DB, `DELETE FROM files WHERE id = ?`, id),
    ]))
    for (const itemId of new Set(missing.map((m) => m.item_id).filter((x): x is number => x !== null))) {
      await markReview(env.DB, itemId)
    }
  }

  const loose = await all<{ id: string }>(env.DB,
    `SELECT f.id FROM files f WHERE ${UNLINKED} AND f.created_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-7 days') LIMIT ?`, limit)
  const deleted = await deleteIfUnlinked(env.DB, env.R2, loose.map((f) => f.id))

  return { missing: missing.length, loose: deleted }
}
