import { ZipBuilder } from './zip'

/**
 * Un .xlsx mínimo, sin librerías: el formato es un ZIP con unos cuantos XML.
 * Lo que sí hace, porque es lo que vuelve útil la hoja al abrirla:
 *
 *   · fechas como fechas de verdad (se ordenan y filtran en Excel);
 *   · dinero como número en pesos con formato «#,##0.00»;
 *   · el renglón de títulos en negritas, fijo al desplazarse, y con filtros;
 *   · anchos de columna según el contenido.
 *
 * Los textos van como «inlineStr»: nunca se interpretan como fórmula, aunque
 * empiecen con «=».
 */

export type Cell =
  | string | number | null | undefined
  | { date: string | null }      // 'YYYY-MM-DD'
  | { datetime: string | null }  // ISO en UTC → hora de México
  | { money: number | null }     // centavos → pesos
  | { bold: string }             // título de sección (fichas)
  | { text: string; sheet: string } // enlace a otra hoja del mismo libro
  | { text: string; href: string }  // enlace a un archivo o carpeta, relativo al libro

export interface Sheet {
  name: string
  columns: string[]
  rows: Cell[][]
  /**
   * Una ficha, no una tabla: sin renglón de títulos fijo ni filtros, y los
   * renglones empiezan en el 1. `columns` sólo da los anchos iniciales.
   */
  plain?: boolean
}

const enc = new TextEncoder()

// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g
function esc(s: string): string {
  return s.replace(INVALID_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function colName(i: number): string {
  let n = i + 1
  let s = ''
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) }
  return s
}

const EPOCH = Date.UTC(1899, 11, 30)
/** Días desde el epoch de Excel (los seriales de después de marzo de 1900 no cargan el bisiesto falso). */
function serial(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  return (Date.UTC(y, mo - 1, d, h, mi, s) - EPOCH) / 86_400_000
}

const MX_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

function dateSerial(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v)
  return m ? serial(Number(m[1]), Number(m[2]), Number(m[3])) : null
}

function datetimeSerial(v: string): number | null {
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`)
  if (!Number.isFinite(ms)) return null
  const p = Object.fromEntries(MX_PARTS.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return serial(Number(p.year), Number(p.month), Number(p.day), Number(p.hour), Number(p.minute), Number(p.second))
}

/** Estilos: 0 normal · 1 fecha · 2 fecha y hora · 3 dinero · 4 título · 5 negritas · 6 enlace. */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/><numFmt numFmtId="166" formatCode="#,##0.00"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1EBE1"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

type Link = { ref: string; sheet?: string; href?: string; text: string }

function str(ref: string, text: string, style?: number): string {
  return `<c r="${ref}"${style ? ` s="${style}"` : ''} t="inlineStr"><is><t xml:space="preserve">${esc(text)}</t></is></c>`
}

function cellXml(ref: string, v: Cell, links: Link[]): { xml: string; width: number } {
  if (v === null || v === undefined || v === '') return { xml: '', width: 0 }
  if (typeof v === 'number') return Number.isFinite(v) ? { xml: `<c r="${ref}"><v>${v}</v></c>`, width: String(v).length } : { xml: '', width: 0 }
  if (typeof v === 'string') return { xml: str(ref, v), width: Math.min(v.length, 60) }
  if ('money' in v) return v.money === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="3"><v>${v.money / 100}</v></c>`, width: 12 }
  if ('bold' in v) return { xml: str(ref, v.bold, 5), width: 0 }
  if ('sheet' in v) { links.push({ ref, sheet: v.sheet, text: v.text }); return { xml: str(ref, v.text, 6), width: v.text.length } }
  if ('href' in v) { links.push({ ref, href: v.href, text: v.text }); return { xml: str(ref, v.text, 6), width: Math.min(v.text.length, 60) } }
  if ('date' in v) {
    const n = v.date ? dateSerial(v.date) : null
    return n === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="1"><v>${n}</v></c>`, width: 11 }
  }
  const n = v.datetime ? datetimeSerial(v.datetime) : null
  return n === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="2"><v>${n}</v></c>`, width: 16 }
}

/** Una ruta relativa como destino de un enlace: cada tramo codificado, las «/» no. */
function hrefTarget(path: string): string {
  return path.split('/').map((part) => encodeURIComponent(part)).join('/')
}

function sheetXml(sheet: Sheet, resolve: (name: string) => string | undefined): { xml: string; rels: string | null } {
  const header = !sheet.plain
  const first = header ? 2 : 1
  const widths = sheet.columns.map((c) => Math.min(Math.max(c.length + 2, 8), 40))
  const out: string[] = []
  const links: Link[] = []
  if (header) {
    out.push(`<row r="1">${sheet.columns.map((c, i) => `<c r="${colName(i)}1" s="4" t="inlineStr"><is><t>${esc(c)}</t></is></c>`).join('')}</row>`)
  }
  sheet.rows.forEach((row, r) => {
    const cells: string[] = []
    row.forEach((v, i) => {
      const { xml, width } = cellXml(`${colName(i)}${r + first}`, v, links)
      if (xml) cells.push(xml)
      if (width + 2 > (widths[i] ?? 0)) widths[i] = Math.min(width + 2, 60)
    })
    out.push(`<row r="${r + first}">${cells.join('')}</row>`)
  })

  // Enlaces: a otra hoja, por `location`; a un archivo o carpeta, por una
  // relación externa (relativa a donde está el .xlsx dentro del respaldo).
  const rels: string[] = []
  const hyperlinks = links.map((l) => {
    if (l.sheet !== undefined) {
      const target = resolve(l.sheet)
      return target ? `<hyperlink ref="${l.ref}" location="'${esc(target.replace(/'/g, "''"))}'!A1" display="${esc(l.text)}"/>` : ''
    }
    const id = `rId${rels.length + 1}`
    rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(hrefTarget(l.href ?? ''))}" TargetMode="External"/>`)
    return `<hyperlink ref="${l.ref}" r:id="${id}" display="${esc(l.text)}"/>`
  }).filter(Boolean)

  const lastCol = colName(Math.max(sheet.columns.length - 1, 0))
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0">${header ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''}</sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
${cols ? `<cols>${cols}</cols>` : ''}
<sheetData>${out.join('')}</sheetData>
${header && sheet.rows.length > 0 ? `<autoFilter ref="A1:${lastCol}${sheet.rows.length + 1}"/>` : ''}
${hyperlinks.length > 0 ? `<hyperlinks>${hyperlinks.join('')}</hyperlinks>` : ''}
</worksheet>`
  const relsXml = rels.length === 0 ? null : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`
  return { xml, rels: relsXml }
}

/** Nombres de hoja válidos para Excel: ≤ 31 caracteres, sin []:*?/\ y sin repetirse. */
function sheetNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((raw) => {
    const base = (raw.replace(/[[\]:*?/\\]/g, '-').trim() || 'Hoja').slice(0, 31)
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 27)} (${n})`
    used.add(name.toLowerCase())
    return name
  })
}

/** El rango de filtro de cada hoja, como lo guarda Excel. */
function definedNames(list: Sheet[], names: string[]): string {
  const defs = list
    .map((s, i) => {
      if (s.rows.length === 0 || s.plain) return ''
      const sheetName = esc((names[i] as string).replace(/'/g, "''"))
      const lastCol = colName(Math.max(s.columns.length - 1, 0))
      const range = `'${sheetName}'!$A$1:$${lastCol}$${s.rows.length + 1}`
      return `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${range}</definedName>`
    })
    .filter(Boolean)
  return defs.length > 0 ? `<definedNames>${defs.join('')}</definedNames>` : ''
}

export async function buildXlsx(sheets: Sheet[]): Promise<Uint8Array> {
  const list = sheets.length > 0 ? sheets : [{ name: 'Hoja', columns: [], rows: [] }]
  const names = sheetNames(list.map((s) => s.name))
  const zip = new ZipBuilder()
  zip.addBytes('[Content_Types].xml', enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n')}
</Types>`))
  zip.addBytes('_rels/.rels', enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`))
  zip.addBytes('xl/workbook.xml', enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>
${definedNames(list, names)}
</workbook>`))
  zip.addBytes('xl/_rels/workbook.xml.rels', enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n')}
<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`))
  zip.addBytes('xl/styles.xml', enc.encode(STYLES))
  // Un enlace a una hoja se escribe con el nombre final (ya recortado o
  // renombrado si se repetía): se busca la primera hoja pedida con ese nombre.
  const resolve = (name: string) => {
    const index = list.findIndex((s) => s.name === name)
    return index === -1 ? undefined : names[index]
  }
  list.forEach((s, i) => {
    const { xml, rels } = sheetXml(s, resolve)
    zip.addBytes(`xl/worksheets/sheet${i + 1}.xml`, enc.encode(xml))
    if (rels) zip.addBytes(`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, enc.encode(rels))
  })
  return new Uint8Array(await zip.finish().arrayBuffer())
}
