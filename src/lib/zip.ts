/**
 * Un ZIP armado en la tableta, sin librerías.
 *
 * Sin compresión (método «stored»): las fotos ya vienen comprimidas en WebP o
 * JPEG y comprimirlas otra vez sólo gasta batería sin ahorrar nada. El archivo
 * final es un `Blob` hecho de pedazos —los encabezados y las fotos guardadas en
 * IndexedDB—, así que el navegador no tiene que cargar gigas en memoria: las
 * fotos se quedan en disco hasta que se escribe la descarga.
 *
 * Los nombres van en UTF-8 (bit 11), para que «Pérez» o «Única» se lean bien
 * en Windows, macOS y Linux. Si el archivo pasa de 4 GB o de 65 535 entradas se
 * escriben los registros ZIP64.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** CRC-32 (el de ZIP). `previous` permite calcularlo por pedazos. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  let crc = (previous ^ 0xffffffff) >>> 0
  for (let i = 0; i < bytes.length; i++) crc = (CRC_TABLE[(crc ^ (bytes[i] as number)) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const encoder = new TextEncoder()
const U32 = 0xffffffff

interface Entry { name: Uint8Array<ArrayBuffer>; crc: number; size: number; offset: number; time: number; date: number }

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

export class ZipBuilder {
  private parts: BlobPart[] = []
  private entries: Entry[] = []
  private offset = 0
  private names = new Set<string>()

  /** Agrega un archivo. `crc` y `size` ya calculados (las fotos los traen de IndexedDB). */
  add(path: string, data: Blob | Uint8Array, crc: number, when = new Date()): void {
    // Dos archivos con el mismo nombre en un ZIP confunden a cualquier
    // descompresor: el segundo se renombra en lugar de perderse.
    let name = path
    for (let n = 2; this.names.has(name); n++) name = path.replace(/(\.[^./]+)?$/, (ext) => ` (${n})${ext}`)
    this.names.add(name)

    const nameBytes = encoder.encode(name)
    const size = data instanceof Blob ? data.size : data.byteLength
    const { time, date } = dosTime(when)

    const header = new DataView(new ArrayBuffer(30))
    header.setUint32(0, 0x04034b50, true)
    header.setUint16(4, 20, true) // versión para extraer
    header.setUint16(6, 0x0800, true) // nombres en UTF-8
    header.setUint16(8, 0, true) // sin compresión
    header.setUint16(10, time, true)
    header.setUint16(12, date, true)
    header.setUint32(14, crc, true)
    header.setUint32(18, size, true)
    header.setUint32(22, size, true)
    header.setUint16(26, nameBytes.length, true)
    header.setUint16(28, 0, true)

    this.entries.push({ name: nameBytes, crc, size, offset: this.offset, time, date })
    this.parts.push(header.buffer, nameBytes, data as BlobPart)
    this.offset += 30 + nameBytes.length + size
  }

  /** Atajo para texto y hojas generadas aquí mismo. */
  addBytes(path: string, bytes: Uint8Array, when = new Date()): void {
    this.add(path, bytes, crc32(bytes), when)
  }

  get fileCount(): number { return this.entries.length }

  finish(): Blob {
    const centralStart = this.offset
    let centralSize = 0
    for (const e of this.entries) {
      const big = e.offset >= U32
      const extra = big ? 12 : 0 // ZIP64: id(2) + largo(2) + offset(8)
      const cd = new DataView(new ArrayBuffer(46 + extra))
      cd.setUint32(0, 0x02014b50, true)
      cd.setUint16(4, big ? 45 : 20, true) // hecho por
      cd.setUint16(6, big ? 45 : 20, true) // versión para extraer
      cd.setUint16(8, 0x0800, true)
      cd.setUint16(10, 0, true)
      cd.setUint16(12, e.time, true)
      cd.setUint16(14, e.date, true)
      cd.setUint32(16, e.crc, true)
      cd.setUint32(20, e.size, true)
      cd.setUint32(24, e.size, true)
      cd.setUint16(28, e.name.length, true)
      cd.setUint16(30, extra, true)
      cd.setUint16(32, 0, true)
      cd.setUint16(34, 0, true)
      cd.setUint16(36, 0, true)
      cd.setUint32(38, 0, true)
      cd.setUint32(42, big ? U32 : e.offset, true)
      const bytes = new Uint8Array(cd.buffer)
      if (big) {
        const x = new DataView(cd.buffer, 46)
        x.setUint16(0, 0x0001, true)
        x.setUint16(2, 8, true)
        x.setBigUint64(4, BigInt(e.offset), true)
      }
      // El nombre va entre el encabezado fijo y el campo extra.
      this.parts.push(bytes.slice(0, 46), e.name, bytes.slice(46))
      centralSize += 46 + e.name.length + extra
    }

    const count = this.entries.length
    const needs64 = count >= 0xffff || centralStart >= U32 || centralSize >= U32
    if (needs64) {
      const end64Offset = centralStart + centralSize
      const z = new DataView(new ArrayBuffer(56 + 20))
      z.setUint32(0, 0x06064b50, true)
      z.setBigUint64(4, 44n, true)
      z.setUint16(12, 45, true)
      z.setUint16(14, 45, true)
      z.setUint32(16, 0, true)
      z.setUint32(20, 0, true)
      z.setBigUint64(24, BigInt(count), true)
      z.setBigUint64(32, BigInt(count), true)
      z.setBigUint64(40, BigInt(centralSize), true)
      z.setBigUint64(48, BigInt(centralStart), true)
      // Localizador del registro ZIP64.
      z.setUint32(56, 0x07064b50, true)
      z.setUint32(60, 0, true)
      z.setBigUint64(64, BigInt(end64Offset), true)
      z.setUint32(72, 1, true)
      this.parts.push(z.buffer)
    }

    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(4, 0, true)
    end.setUint16(6, 0, true)
    end.setUint16(8, needs64 ? 0xffff : count, true)
    end.setUint16(10, needs64 ? 0xffff : count, true)
    end.setUint32(12, needs64 ? U32 : centralSize, true)
    end.setUint32(16, needs64 ? U32 : centralStart, true)
    end.setUint16(20, 0, true)
    this.parts.push(end.buffer)
    return new Blob(this.parts, { type: 'application/zip' })
  }
}
