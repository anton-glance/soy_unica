/**
 * Toda foto se convierte a WebP y se deja a un tamaño estándar en la tableta,
 * antes de subirla: el original de la cámara (hasta 25 MB) nunca viaja, y el
 * Worker rechaza cualquier cosa arriba de 600 KB.
 *
 * Acepta lo que el navegador sepa abrir (JPEG, PNG, WebP…) y además HEIC/HEIF,
 * que es como guarda las fotos el iPhone.
 */

/** Lo más que puede pesar el original que se escoge. */
export const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024

/** Para el selector de archivos: algunos equipos no reconocen HEIC como imagen. */
export const IMAGE_ACCEPT = 'image/*,.heic,.heif'

export interface EncodeTarget {
  /** Lado largo máximo, en píxeles. */
  maxEdge: number
  /** Calidades que se prueban, de mejor a peor, en cada tamaño. */
  qualities: readonly number[]
  /** Si ni la peor calidad cabe, se reduce el tamaño y se vuelve a empezar. */
  minEdge: number
  maxBytes: number
}

export const EDGE_STEP = 0.85

export const TARGETS = {
  item_photo: { maxEdge: 1600, qualities: [0.75, 0.65, 0.55], minEdge: 500, maxBytes: 450 * 1024 },
  // Un documento se tiene que poder leer: más píxeles que una foto de vestido.
  document: { maxEdge: 1800, qualities: [0.7, 0.6, 0.5], minEdge: 500, maxBytes: 450 * 1024 },
} as const satisfies Record<string, EncodeTarget>

export type PhotoKind = 'item_photo' | 'receipt' | 'expense' | 'measurement_sheet' | 'contract' | 'adjustments' | 'delivery'

export function targetFor(kind: PhotoKind): EncodeTarget {
  return kind === 'item_photo' ? TARGETS.item_photo : TARGETS.document
}

/** Algo que la persona puede arreglar; el mensaje se muestra tal cual. */
export class ImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageError'
  }
}

export function assertOriginalSize(bytes: number): void {
  if (bytes > MAX_ORIGINAL_BYTES) {
    throw new ImageError(`Esa foto pesa ${Math.ceil(bytes / 1024 / 1024)} MB y el máximo es 25 MB. Escoge otra o tómala de nuevo.`)
  }
}

/** Lado largo a `maxEdge`, respetando la proporción. Nunca agranda. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return { width, height }
  const scale = maxEdge / longest
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Los tamaños que se van a probar, del estándar al más chico. */
export function edgeSteps(longest: number, target: EncodeTarget): number[] {
  const steps = [Math.min(longest, target.maxEdge)]
  for (;;) {
    const next = Math.round((steps[steps.length - 1] as number) * EDGE_STEP)
    if (next < target.minEdge) return steps
    steps.push(next)
  }
}

/**
 * Baja la calidad y, si no alcanza, también el tamaño, hasta que la foto quepa.
 * Así una foto con mucho detalle (un encaje, una hoja de cerca) sale un poco más
 * chica en vez de rechazarse.
 */
export async function encodeUnderCap<T extends { size: number }>(
  encode: (edge: number, quality: number) => Promise<T>,
  longest: number,
  target: EncodeTarget,
): Promise<{ blob: T; edge: number; quality: number }> {
  for (const edge of edgeSteps(longest, target)) {
    for (const quality of target.qualities) {
      const blob = await encode(edge, quality)
      if (blob.size <= target.maxBytes) return { blob, edge, quality }
    }
  }
  throw new ImageError('No se pudo reducir esa foto lo suficiente. Tómala otra vez.')
}

const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']

/** Por su contenido, no por su nombre: a veces llegan como «.jpg» o sin tipo. */
export function isHeic(head: Uint8Array): boolean {
  const text = String.fromCharCode(...head.slice(4, 12))
  return text.startsWith('ftyp') && HEIC_BRANDS.includes(text.slice(4))
}

async function decode(file: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file)
  } catch {
    // Safari abre HEIC por su cuenta; los demás necesitan el convertidor, que
    // pesa varios MB y por eso sólo se descarga cuando de verdad hace falta.
    if (isHeic(new Uint8Array(await file.slice(0, 12).arrayBuffer()))) {
      try {
        const { heicTo } = await import('heic-to')
        return await heicTo({ blob: file, type: 'bitmap' })
      } catch (err) {
        console.error('HEIC', err)
        throw new ImageError('No se pudo convertir esa foto de iPhone. Revisa la conexión y vuelve a intentar.')
      }
    }
    throw new ImageError('Ese archivo no es una foto que se pueda abrir. Usa JPG, PNG, WebP o HEIC.')
  }
}

async function toWebp(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, quality: number): Promise<Blob> {
  const native = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/webp', quality) })
  if (native?.type === 'image/webp') return native
  // El navegador del iPhone y del iPad no sabe escribir WebP y entrega un PNG.
  const { default: encode } = await import('@jsquash/webp/encode')
  const buffer = await encode(ctx.getImageData(0, 0, canvas.width, canvas.height), { quality: quality * 100 })
  return new Blob([buffer], { type: 'image/webp' })
}

/** Convierte, redimensiona y comprime en la tableta. Devuelve lo que se sube. */
export async function prepareImage(file: Blob, kind: PhotoKind): Promise<{ blob: Blob; width: number; height: number }> {
  assertOriginalSize(file.size)
  const target = targetFor(kind)
  const bitmap = await decode(file)
  const canvas = document.createElement('canvas')
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new ImageError('Esta tableta no puede procesar fotos. Avísale a la dueña.')
    let drawn = 0
    let size = { width: 0, height: 0 }
    const { blob } = await encodeUnderCap(async (edge, quality) => {
      if (drawn !== edge) {
        size = fitWithin(bitmap.width, bitmap.height, edge)
        canvas.width = size.width
        canvas.height = size.height
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(bitmap, 0, 0, size.width, size.height)
        drawn = edge
      }
      return toWebp(canvas, ctx, quality)
    }, Math.max(bitmap.width, bitmap.height), target)
    return { blob, ...size }
  } finally {
    bitmap.close()
    // Un lienzo grande no se libera solo en el iPad: se vacía a mano.
    canvas.width = 0
  }
}
