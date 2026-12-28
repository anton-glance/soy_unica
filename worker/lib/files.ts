import { all, stmt } from './db'

/**
 * Un archivo «suelto»: no es foto de ningún artículo, ni documento de un
 * contrato, ni comprobante de un pago o de un gasto. Queda así cuando a un
 * artículo se le cambian o quitan las fotos, cuando se borra el artículo, o
 * cuando se tomó la foto y el formulario nunca se guardó. No le sirve a nadie:
 * no sale en «Descargar todo» y la limpieza lo borra.
 */
export const UNLINKED = `
  NOT EXISTS (SELECT 1 FROM item_photos ip WHERE ip.file_id = f.id)
  AND f.contract_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM contract_item_files cf WHERE cf.file_id = f.id)
  AND NOT EXISTS (SELECT 1 FROM payment_files pf WHERE pf.file_id = f.id)
  AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.file_id = f.id)`

/**
 * Borra de R2 y de la base los archivos de la lista que ya no estén amarrados a
 * nada. Los que sí lo estén (la misma foto en otro artículo, por ejemplo) se
 * quedan. Devuelve cuántos se borraron.
 */
export async function deleteIfUnlinked(db: D1Database, bucket: R2Bucket, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  const loose = await all<{ id: string; r2_key: string }>(db,
    `SELECT f.id, f.r2_key FROM files f WHERE f.id IN (${ids.map(() => '?').join(',')}) AND ${UNLINKED}`, ...ids)
  if (loose.length === 0) return 0
  // Primero la base, luego R2: si R2 fallara, lo peor es un objeto huérfano en
  // el bucket, nunca un renglón que apunte a una foto que ya no existe.
  await db.batch(loose.map((f) => stmt(db, `DELETE FROM files WHERE id = ?`, f.id)))
  await bucket.delete(loose.map((f) => f.r2_key))
  return loose.length
}
