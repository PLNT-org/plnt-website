import JSZip from 'jszip'

// The inventory download as a formatted .xlsx: PLNT logo and a title block, a dark header row that
// stays in view, rows banded by species, number formats, filters, and a landscape print layout.
// Written by hand on JSZip (no spreadsheet library); Excel, Google Sheets and Numbers all open it.

export type InventoryCell = string | number

export interface InventorySheet {
  title: string // e.g. the grower's name
  lines: string[] // up to two lines under the title (which map, when it was exported, the total)
  headers: string[]
  rows: InventoryCell[][]
  logoPng?: Uint8Array | null // drawn at the top left when given
}

const GREEN = 'FF144733'
const BAND = 'FFEFF6F0'
const RULE = 'FFDDE5DF'
const HEADER_ROW = 5 // 1-based; rows 1-3 hold the logo and title, row 4 is a spacer

// Cell styles, by index into cellXfs below.
const S = { title: 1, line: 2, header: 3, text: 4, name: 6, int: 8, dec: 10 } as const

const esc = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const col = (i: number): string => (i >= 26 ? col(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26))

const text = (ref: string, style: number, v: string) =>
  `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.0"/></numFmts>' +
  '<fonts count="5">' +
  '<font><sz val="11"/><color rgb="FF1C2420"/><name val="Calibri"/></font>' +
  `<font><b/><sz val="16"/><color rgb="${GREEN}"/><name val="Calibri"/></font>` +
  '<font><sz val="10"/><color rgb="FF5B6760"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FF1C2420"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  `<fill><patternFill patternType="solid"><fgColor rgb="${GREEN}"/><bgColor indexed="64"/></patternFill></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="${BAND}"/><bgColor indexed="64"/></patternFill></fill></fills>` +
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
  `<border><left/><right/><top/><bottom style="thin"><color rgb="${RULE}"/></bottom><diagonal/></border></borders>` +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="12">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
  '<xf numFmtId="0" fontId="3" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
  // Body cells come in pairs: plain, then the same on the band colour.
  [
    ['0', '0', 'left'], // text
    ['0', '4', 'left'], // species name, bold
    ['3', '0', 'right'], // whole number with thousands separator
    ['164', '0', 'right'], // one decimal
  ]
    .map(([fmt, font, align]) =>
      ['0', '3']
        .map(
          (fill) =>
            `<xf numFmtId="${fmt}" fontId="${font}" fillId="${fill}" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${align}" vertical="center" indent="1"/></xf>`
        )
        .join('')
    )
    .join('') +
  '</cellXfs></styleSheet>'

export async function buildInventoryXlsx(sheet: InventorySheet): Promise<Blob> {
  const { headers, rows } = sheet
  const n = headers.length
  const last = HEADER_ROW + rows.length
  const lastCol = col(n - 1)

  // A column of numbers is right-aligned under a centred header; its width follows its longest value.
  const numeric = headers.map((_, i) => rows.some((r) => typeof r[i] === 'number') && rows.every((r) => r[i] === '' || typeof r[i] === 'number'))
  // A column with any fraction shows one decimal throughout (1.0 beside 1.2), not a mix.
  const fractional = headers.map((_, i) => rows.some((r) => typeof r[i] === 'number' && !Number.isInteger(r[i])))
  const widths = headers.map((h, i) => {
    const longest = rows.reduce((m, r) => Math.max(m, String(r[i] ?? '').length), 0)
    const head = Math.max(...h.split(' ').map((w) => w.length)) + 7 // the header may wrap; leave room for the filter button
    return Math.min(i === 0 ? 58 : 44, Math.max(i === 0 ? 30 : 10, head, longest + 4))
  })

  // Band the rows by species: every row of one species shares a shade, and the shade flips at the next.
  let band = false
  const body = rows.map((r, k) => {
    if (k > 0 && r[0] !== rows[k - 1][0]) band = !band
    const b = band ? 1 : 0
    const y = HEADER_ROW + 1 + k
    const cells = r
      .map((v, i) => {
        const ref = `${col(i)}${y}`
        if (typeof v === 'number') return `<c r="${ref}" s="${(fractional[i] ? S.dec : S.int) + b}"><v>${v}</v></c>`
        if (v === '') return `<c r="${ref}" s="${(numeric[i] ? S.int : S.text) + b}"/>`
        return text(ref, (i === 0 ? S.name : S.text) + b, v)
      })
      .join('')
    return `<row r="${y}" ht="18" customHeight="1">${cells}</row>`
  })

  const titleCol = 'B'
  const top = [sheet.title, ...sheet.lines.slice(0, 2)]
    .map((v, k) => `<row r="${k + 1}" ht="${k === 0 ? 26 : 17}" customHeight="1">${text(`${titleCol}${k + 1}`, k === 0 ? S.title : S.line, v)}</row>`)
    .join('')
  const merges = [1, 2, 3].map((y) => `<mergeCell ref="${titleCol}${y}:${lastCol}${y}"/>`).join('')

  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
    `<dimension ref="A1:${lastCol}${last}"/>` +
    `<sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="${HEADER_ROW}" topLeftCell="A${HEADER_ROW + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${HEADER_ROW + 1}" sqref="A${HEADER_ROW + 1}"/></sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` +
    `<sheetData>${top}<row r="4" ht="8" customHeight="1"/>` +
    `<row r="${HEADER_ROW}" ht="34" customHeight="1">${headers.map((h, i) => text(`${col(i)}${HEADER_ROW}`, S.header, h)).join('')}</row>` +
    `${body.join('')}</sheetData>` +
    `<autoFilter ref="A${HEADER_ROW}:${lastCol}${last}"/>` +
    `<mergeCells count="3">${merges}</mergeCells>` +
    '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.3" footer="0.3"/>' +
    '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '<headerFooter><oddFooter>&amp;L&amp;8PLNT™ plant inventory&amp;R&amp;8Page &amp;P of &amp;N</oddFooter></headerFooter>' +
    (sheet.logoPng ? '<drawing r:id="rId1"/>' : '') +
    '</worksheet>'

  const pkg = 'http://schemas.openxmlformats.org/package/2006'
  const doc = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheet.logoPng ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : ''}</Types>`
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${doc}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    // The header row repeats at the top of every printed page.
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${doc}"><sheets><sheet name="Inventory" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Inventory!$A$${HEADER_ROW}:$${lastCol}$${last}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">Inventory!$${HEADER_ROW}:$${HEADER_ROW}</definedName></definedNames></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${doc}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${doc}/styles" Target="styles.xml"/></Relationships>`
  )
  zip.file('xl/styles.xml', STYLES)
  zip.file('xl/worksheets/sheet1.xml', xml)
  if (sheet.logoPng) {
    // The logo sits in column A beside the title, 150 px wide at its own proportions (662 x 232).
    const cx = 150 * 9525
    const cy = Math.round((150 * 232) / 662) * 9525
    zip.file('xl/media/logo.png', sheet.logoPng)
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${doc}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
    )
    zip.file(
      'xl/drawings/_rels/drawing1.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${doc}/image" Target="../media/logo.png"/></Relationships>`
    )
    zip.file(
      'xl/drawings/drawing1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${doc}"><xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>95250</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>57150</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="PLNT logo" descr="PLNT logo"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`
    )
  }
  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    compression: 'DEFLATE',
  })
}
