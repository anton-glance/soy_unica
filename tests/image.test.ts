import { describe, expect, it } from 'vitest'
import {
  IMAGE_ACCEPT, ImageError, MAX_ORIGINAL_BYTES, TARGETS, assertOriginalSize, edgeSteps, encodeUnderCap, fitWithin, isHeic, targetFor,
} from '../src/lib/image'

/** Codificador de mentiras: pesa menos con menos calidad y con menos píxeles. */
const encoder = (bytes: number) => {
  const calls: [number, number][] = []
  const encode = async (edge: number, quality: number) => {
    calls.push([edge, quality])
    return { size: Math.round(bytes * quality * (edge / 1600) ** 2) }
  }
  return { encode, calls }
}

/** Los primeros bytes de un archivo con la marca que trae un iPhone. */
const head = (box: string, brand: string) =>
  new Uint8Array([0, 0, 0, 24, ...[...box + brand].map((c) => c.charCodeAt(0)), 0, 0, 0, 0])

describe('el original', () => {
  it('se acepta hasta 25 MB; más grande, se dice cuánto pesa', () => {
    expect(MAX_ORIGINAL_BYTES).toBe(25 * 1024 * 1024)
    expect(() => assertOriginalSize(MAX_ORIGINAL_BYTES)).not.toThrow()
    expect(() => assertOriginalSize(MAX_ORIGINAL_BYTES + 1)).toThrow(ImageError)
    expect(() => assertOriginalSize(31 * 1024 * 1024)).toThrow(/25 MB/)
  })

  it('reconoce las fotos HEIC de iPhone por su contenido, no por su nombre', () => {
    for (const brand of ['heic', 'heix', 'mif1']) expect(isHeic(head('ftyp', brand))).toBe(true)
    expect(isHeic(head('ftyp', 'isom'))).toBe(false)
    expect(isHeic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(false)
    expect(IMAGE_ACCEPT).toContain('.heic')
  })
})

describe('tamaño estándar', () => {
  it('lleva el lado largo al máximo respetando la proporción y nunca agranda', () => {
    expect(fitWithin(4000, 3000, 1600)).toEqual({ width: 1600, height: 1200 })
    expect(fitWithin(3000, 4000, 1800)).toEqual({ width: 1350, height: 1800 })
    expect(fitWithin(800, 600, 1600)).toEqual({ width: 800, height: 600 })
  })

  it('inventario y documentos tienen cada uno su tamaño, siempre debajo del tope del servidor', () => {
    expect(targetFor('item_photo').maxEdge).toBe(1600)
    for (const kind of ['measurement_sheet', 'contract', 'receipt', 'expense', 'adjustments', 'delivery'] as const) {
      expect(targetFor(kind).maxEdge).toBe(1800)
    }
    for (const target of [TARGETS.item_photo, TARGETS.document]) expect(target.maxBytes).toBeLessThan(600 * 1024)
  })
})

describe('tope de peso', () => {
  it('sube al primer intento si ya cabe', async () => {
    const { encode, calls } = encoder(200 * 1024)
    const out = await encodeUnderCap(encode, 1600, TARGETS.item_photo)
    expect(out).toMatchObject({ edge: 1600, quality: 0.75 })
    expect(calls).toHaveLength(1)
  })

  it('primero baja la calidad y después el tamaño', async () => {
    const { encode, calls } = encoder(1000 * 1024)
    const out = await encodeUnderCap(encode, 1600, TARGETS.item_photo)
    expect(calls.slice(0, 3)).toEqual([[1600, 0.75], [1600, 0.65], [1600, 0.55]])
    expect(out.edge).toBeLessThan(1600)
    expect(out.blob.size).toBeLessThanOrEqual(TARGETS.item_photo.maxBytes)
  })

  it('una foto muy pesada ya no se rechaza: se achica hasta que cabe', async () => {
    const { encode } = encoder(4 * 1024 * 1024)
    const out = await encodeUnderCap(encode, 1600, TARGETS.item_photo)
    expect(out.blob.size).toBeLessThanOrEqual(TARGETS.item_photo.maxBytes)
  })

  it('nunca baja del lado mínimo', () => {
    const steps = edgeSteps(4000, TARGETS.document)
    expect(steps[0]).toBe(1800)
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(TARGETS.document.minEdge)
  })
})
