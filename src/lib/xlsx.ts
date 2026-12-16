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

export interface Sheet {
  name: string
  columns: string[]
  rows: Cell[][]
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

/** Estilos: 0 normal · 1 fecha · 2 fecha y hora · 3 dinero · 4 título. */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/><numFmt numFmtId="166" formatCode="#,##0.00"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1EBE1"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

function cellXml(ref: string, v: Cell): { xml: string; width: number } {
  if (v === null || v === undefined || v === '') return { xml: '', width: 0 }
  if (typeof v === 'number') return Number.isFinite(v) ? { xml: `<c r="${ref}"><v>${v}</v></c>`, width: String(v).length } : { xml: '', width: 0 }
  if (typeof v === 'string') return { xml: `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`, width: Math.min(v.length, 60) }
  if ('money' in v) return v.money === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="3"><v>${v.money / 100}</v></c>`, width: 12 }
  if ('date' in v) {
    const n = v.date ? dateSerial(v.date) : null
    return n === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="1"><v>${n}</v></c>`, width: 11 }
  }
  const n = v.datetime ? datetimeSerial(v.datetime) : null
  return n === null ? { xml: '', width: 0 } : { xml: `<c r="${ref}" s="2"><v>${n}</v></c>`, width: 16 }
}

function sheetXml(sheet: Sheet): string {
  const widths = sheet.columns.map((c) => Math.min(Math.max(c.length + 2, 8), 40))
  const out: string[] = []
  const header = sheet.columns.map((c, i) => `<c r="${colName(i)}1" s="4" t="inlineStr"><is><t>${esc(c)}</t></is></c>`).join('')
  out.push(`<row r="1">${header}</row>`)
  sheet.rows.forEach((row, r) => {
    const cells: string[] = []
    row.forEach((v, i) => {
      const { xml, width } = cellXml(`${colName(i)}${r + 2}`, v)
      if (xml) cells.push(xml)
      if (width + 2 > (widths[i] ?? 0)) widths[i] = Math.min(width + 2, 60)
    })
    out.push(`<row r="${r + 2}">${cells.join('')}</row>`)
  })
  const lastCol = colName(Math.max(sheet.columns.length - 1, 0))
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
${cols ? `<cols>${cols}</cols>` : ''}
<sheetData>${out.join('')}</sheetData>
${sheet.rows.length > 0 ? `<autoFilter ref="A1:${lastCol}${sheet.rows.length + 1}"/>` : ''}
</worksheet>`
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
      if (s.rows.length === 0) return ''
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
  list.forEach((s, i) => zip.addBytes(`xl/worksheets/sheet${i + 1}.xml`, enc.encode(sheetXml(s))))
  return new Uint8Array(await zip.finish().arrayBuffer())
}
