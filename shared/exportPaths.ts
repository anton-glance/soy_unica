/**
 * Dónde va cada foto en «Descargar todo» y en el respaldo de Google Drive.
 *
 * Es el mismo código en los dos lados —la tableta arma el ZIP, el Worker sube
 * las fotos a Drive— para que las dos copias tengan exactamente la misma
 * estructura y los mismos nombres:
 *
 *   MTY/Fotos/Inventario/p139 - Madelyn [ID 42]/foto 01 [F-1a2b3c4d].webp
 *   MTY/Fotos/Clientes/Ana Pérez - MTY-0123 [ID 17]/Contrato firmado 2025-03-02 [F-…].jpg
 *   MTY/Fotos/Gastos/2025-03/Gasto 2025-03-14 - gasto ID 55 [F-…].jpg
 *
 * Todo nombre de foto termina en `[F-xxxxxxxx]`: los primeros ocho caracteres
 * del ID del archivo. El ID completo, la ruta y el registro al que pertenece
 * vienen en la hoja «Índice de fotos» de cada sucursal, así que cualquier
 * sistema puede volver a amarrar cada foto con su renglón.
 */

export type StoreId = 'mty' | 'cdmx'

export const STORE_FOLDER: Record<StoreId, string> = { mty: 'MTY', cdmx: 'CDMX' }

/** La carpeta raíz del respaldo en Google Drive. */
export const DRIVE_ROOT = 'Soy Única - respaldo'

/** Lo que hace falta saber de un archivo para darle su lugar. */
export interface ExportFile {
  id: string
  store_id: string
  kind: string
  mime: string
  bytes: number
  created_at: string
  /** El nombre propio de un documento, o qué ajuste del vestido muestra. */
  label: string | null
  contract_id: number | null
  folio: string | null
  customer_name: string | null
  item_id: number | null
  item_code: string | null
  item_name: string | null
  photo_sort: number | null
  payment_id: number | null
  paid_at: string | null
  expense_id: number | null
  spent_at: string | null
}

const DOC_NAME: Record<string, string> = {
  measurement_sheet: 'Hoja de medidas',
  contract: 'Contrato firmado',
  adjustments: 'Ajustes de medidas',
  delivery: 'Entrega del vestido',
  receipt: 'Comprobante de pago',
  expense: 'Comprobante de gasto',
  item_photo: 'Foto de artículo',
}

/** Lo que Windows, macOS, Drive y los ZIP aceptan como nombre. */
export function safeName(raw: string, max = 90): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  const cut = cleaned.length > max ? cleaned.slice(0, max).trim() : cleaned
  return cut || 'sin nombre'
}

function extension(mime: string): string {
  return mime === 'image/webp' ? 'webp' : mime === 'image/jpeg' ? 'jpg' : 'bin'
}

function fileTag(id: string): string {
  return `[F-${id.replace(/-/g, '').slice(0, 8)}]`
}

const day = (iso: string | null) => (iso ?? '').slice(0, 10) || 'sin fecha'

/** La carpeta de un artículo del inventario, relativa a la de la sucursal. */
export function itemFolder(item: { id: number; code: string | null; name: string | null }): string {
  return `Fotos/Inventario/${safeName(`${item.code ?? 's-n'} - ${item.name ?? ''} [ID ${item.id}]`)}`
}

/** La carpeta de los documentos de un contrato, relativa a la de la sucursal. */
export function contractFolder(c: { id: number; folio: string | null; customer_name: string | null }): string {
  return `Fotos/Clientes/${safeName(`${(c.customer_name ?? '').trim() || 'Sin nombre'} - ${c.folio ?? 'sin folio'} [ID ${c.id}]`)}`
}

/**
 * Ruta de un archivo relativa a la carpeta de su sucursal. Un comprobante de
 * pago es a la vez del pago y del contrato: va con el contrato y su nombre dice
 * de qué pago es.
 */
export function filePathInStore(f: ExportFile): string {
  const ext = extension(f.mime)
  const tag = fileTag(f.id)

  if (f.kind === 'item_photo' && f.item_id !== null) {
    const n = String((f.photo_sort ?? 0) + 1).padStart(2, '0')
    return `${itemFolder({ id: f.item_id, code: f.item_code, name: f.item_name })}/foto ${n} ${tag}.${ext}`
  }
  if (f.expense_id !== null) {
    const month = day(f.spent_at).slice(0, 7) || 'sin fecha'
    return `Fotos/Gastos/${month}/${safeName(`Gasto ${day(f.spent_at)} - gasto ID ${f.expense_id}`)} ${tag}.${ext}`
  }
  if (f.contract_id !== null) {
    const folder = contractFolder({ id: f.contract_id, folio: f.folio, customer_name: f.customer_name })
    if (f.kind === 'receipt' && f.payment_id !== null) {
      return `${folder}/${safeName(`Pago ${day(f.paid_at)} - pago ID ${f.payment_id}`)} ${tag}.${ext}`
    }
    return `${folder}/${safeName(`${f.label ?? DOC_NAME[f.kind] ?? f.kind} ${day(f.created_at)}`)} ${tag}.${ext}`
  }
  // Subida pero nunca amarrada a nada (se tomó la foto y no se guardó el
  // registro): se conserva igual, aparte.
  return `Fotos/Sin asignar/${safeName(DOC_NAME[f.kind] ?? f.kind)}/${safeName(day(f.created_at))} ${tag}.${ext}`
}

/** Ruta completa dentro del respaldo: `MTY/Fotos/…`. */
export function filePath(f: ExportFile): string {
  return `${STORE_FOLDER[f.store_id as StoreId] ?? safeName(f.store_id)}/${filePathInStore(f)}`
}

/**
 * La misma consulta, del lado del Worker, que da un `ExportFile` por archivo.
 * Vive aquí, junto a la regla de nombres, para que no se separen. Agrupa por
 * archivo: uno solo, aunque estuviera amarrado a dos renglones.
 */
export function exportFileSql(where: string, tail = ''): string {
  return `${EXPORT_FILE_SELECT} WHERE ${where} GROUP BY f.id ${tail}`
}

const EXPORT_FILE_SELECT = `
  SELECT f.id, f.store_id, f.kind, f.mime, f.bytes, f.created_at,
         IFNULL(f.label, li.description) AS label, f.contract_id, ct.folio,
         TRIM(IFNULL(cu.name, '') || ' ' || IFNULL(cu.apellido, '')) AS customer_name,
         ip.item_id, it.code AS item_code, it.name AS item_name, ip.sort AS photo_sort,
         pf.payment_id, p.paid_at,
         ex.id AS expense_id, ex.spent_at
    FROM files f
    LEFT JOIN contracts ct ON ct.id = f.contract_id
    LEFT JOIN customers cu ON cu.id = ct.customer_id
    LEFT JOIN contract_item_files cf ON cf.file_id = f.id
    LEFT JOIN contract_items li ON li.id = cf.contract_item_id
    LEFT JOIN item_photos ip ON ip.file_id = f.id
    LEFT JOIN items it ON it.id = ip.item_id
    LEFT JOIN payment_files pf ON pf.file_id = f.id
    LEFT JOIN payments p ON p.id = pf.payment_id
    LEFT JOIN expenses ex ON ex.file_id = f.id`
