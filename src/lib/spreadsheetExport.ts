import type { Cell, StatementResult } from "../types";

export type ResultExportFormat =
  | "xlsx"
  | "ods"
  | "csv"
  | "tsv"
  | "txt"
  | "xls"
  | "json";

export const RESULT_EXPORT_FORMATS: ReadonlyArray<{
  format: ResultExportFormat;
  label: string;
  extension: string;
  filterName: string;
}> = [
  { format: "xlsx", label: "Excel (.xlsx)", extension: "xlsx", filterName: "Excel Workbook" },
  { format: "ods", label: "OpenDocument (.ods)", extension: "ods", filterName: "OpenDocument Spreadsheet" },
  { format: "csv", label: "CSV (.csv)", extension: "csv", filterName: "CSV" },
  { format: "tsv", label: "TSV (.tsv)", extension: "tsv", filterName: "Tab-Separated Values" },
  { format: "txt", label: "Text Table (.txt)", extension: "txt", filterName: "Text File" },
  { format: "xls", label: "Excel 2003 XML (.xls)", extension: "xls", filterName: "Excel XML Spreadsheet" },
  { format: "json", label: "JSON (.json)", extension: "json", filterName: "JSON" },
];

const encoder = new TextEncoder();

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cellDisplay(cell: Cell): string {
  return cell.kind === "null" ? "" : cell.text;
}

// ---------- Lightweight CRC32 + STORE ZIP Builder ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

function buildZip(entries: ZipEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    localParts.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    centralParts.push(central);
    offset += local.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}

// ---------- Formatters ----------

function columnLetter(indexZero: number): string {
  let n = indexZero + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function buildXlsx(result: StatementResult, sheetName: string): Uint8Array {
  const safeSheet = escapeXml(sheetName.slice(0, 31) || "Results");

  const rowsXml: string[] = [];
  // Header row (style 1 = bold)
  const headerCells = result.columns
    .map((col, cIdx) => {
      const ref = `${columnLetter(cIdx)}1`;
      return `<c r="${ref}" t="inlineStr" s="1"><is><t>${escapeXml(col.name)}</t></is></c>`;
    })
    .join("");
  rowsXml.push(`<row r="1">${headerCells}</row>`);

  result.rows.forEach((row, rIdx) => {
    const rowNum = rIdx + 2;
    const cellsXml = row
      .map((cell, cIdx) => {
        const ref = `${columnLetter(cIdx)}${rowNum}`;
        if (cell.kind === "null") {
          return `<c r="${ref}"/>`;
        }
        if ((cell.kind === "int" || cell.kind === "float") && Number.isFinite(Number(cell.text))) {
          return `<c r="${ref}"><v>${cell.text.trim()}</v></c>`;
        }
        if (cell.kind === "bool") {
          const b = cell.text === "true" || cell.text === "1" ? "1" : "0";
          return `<c r="${ref}" t="b"><v>${b}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell.text)}</t></is></c>`;
      })
      .join("");
    rowsXml.push(`<row r="${rowNum}">${cellsXml}</row>`);
  });

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${safeSheet}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>`;

  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowsXml.join("")}</sheetData>
</worksheet>`;

  return buildZip([
    { name: "[Content_Types].xml", data: encoder.encode(contentTypes) },
    { name: "_rels/.rels", data: encoder.encode(rootRels) },
    { name: "xl/workbook.xml", data: encoder.encode(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: encoder.encode(workbookRels) },
    { name: "xl/styles.xml", data: encoder.encode(styles) },
    { name: "xl/worksheets/sheet1.xml", data: encoder.encode(sheet) },
  ]);
}

function buildOds(result: StatementResult, sheetName: string): Uint8Array {
  const safeSheet = escapeXml(sheetName || "Results");

  const headerCells = result.columns
    .map(
      (col) =>
        `<table:table-cell office:value-type="string"><text:p>${escapeXml(col.name)}</text:p></table:table-cell>`,
    )
    .join("");
  const dataRows = result.rows
    .map((row) => {
      const cells = row
        .map((cell) => {
          if (cell.kind === "null") {
            return `<table:table-cell/>`;
          }
          if ((cell.kind === "int" || cell.kind === "float") && Number.isFinite(Number(cell.text))) {
            return `<table:table-cell office:value-type="float" office:value="${cell.text.trim()}"><text:p>${escapeXml(cell.text)}</text:p></table:table-cell>`;
          }
          return `<table:table-cell office:value-type="string"><text:p>${escapeXml(cell.text)}</text:p></table:table-cell>`;
        })
        .join("");
      return `<table:table-row>${cells}</table:table-row>`;
    })
    .join("");

  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;

  const content = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="${safeSheet}">
        <table:table-row>${headerCells}</table:table-row>
        ${dataRows}
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>`;

  return buildZip([
    {
      name: "mimetype",
      data: encoder.encode("application/vnd.oasis.opendocument.spreadsheet"),
    },
    { name: "META-INF/manifest.xml", data: encoder.encode(manifest) },
    { name: "content.xml", data: encoder.encode(content) },
  ]);
}

function buildXlsXml(result: StatementResult, sheetName: string): Uint8Array {
  const safeSheet = escapeXml(sheetName.slice(0, 31) || "Results");
  const header = `<Row>${result.columns
    .map((c) => `<Cell><Data ss:Type="String">${escapeXml(c.name)}</Data></Cell>`)
    .join("")}</Row>`;

  const rows = result.rows
    .map((row) => {
      const cells = row
        .map((cell) => {
          if (cell.kind === "null") return `<Cell/>`;
          const isNum =
            (cell.kind === "int" || cell.kind === "float") &&
            Number.isFinite(Number(cell.text));
          const type = isNum ? "Number" : "String";
          return `<Cell><Data ss:Type="${type}">${escapeXml(cell.text)}</Data></Cell>`;
        })
        .join("");
      return `<Row>${cells}</Row>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Worksheet ss:Name="${safeSheet}">
  <Table>
   ${header}
   ${rows}
  </Table>
 </Worksheet>
</Workbook>`;

  return encoder.encode(xml);
}

function buildDelimited(result: StatementResult, delimiter: string, withBom: boolean): Uint8Array {
  const quote = (value: string) => {
    if (
      value.includes(delimiter) ||
      value.includes('"') ||
      value.includes("\n") ||
      value.includes("\r")
    ) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  };

  const lines: string[] = [
    result.columns.map((c) => quote(c.name)).join(delimiter),
    ...result.rows.map((row) => row.map((cell) => quote(cellDisplay(cell))).join(delimiter)),
  ];
  const prefix = withBom ? "\uFEFF" : "";
  return encoder.encode(prefix + lines.join("\r\n") + "\r\n");
}

function buildTextTable(result: StatementResult): Uint8Array {
  const widths = result.columns.map((c) => c.name.length);
  for (const row of result.rows) {
    row.forEach((cell, idx) => {
      const len = (cell.kind === "null" ? "NULL" : cell.text).length;
      if (len > widths[idx]) widths[idx] = Math.min(len, 60);
    });
  }

  const sep = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const renderRow = (values: string[]) =>
    `| ${values
      .map((val, idx) => val.slice(0, 60).padEnd(widths[idx], " "))
      .join(" | ")} |`;

  const lines = [
    sep,
    renderRow(result.columns.map((c) => c.name)),
    sep,
    ...result.rows.map((row) =>
      renderRow(row.map((cell) => (cell.kind === "null" ? "NULL" : cell.text))),
    ),
    sep,
  ];
  return encoder.encode(lines.join("\n") + "\n");
}

function buildJson(result: StatementResult): Uint8Array {
  const objects = result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    result.columns.forEach((col, idx) => {
      const cell = row[idx];
      if (!cell || cell.kind === "null") {
        obj[col.name] = null;
      } else if (cell.kind === "bool") {
        obj[col.name] = cell.text === "true" || cell.text === "1";
      } else if ((cell.kind === "int" || cell.kind === "float") && Number.isFinite(Number(cell.text))) {
        obj[col.name] = Number(cell.text);
      } else {
        obj[col.name] = cell.text;
      }
    });
    return obj;
  });
  return encoder.encode(JSON.stringify(objects, null, 2) + "\n");
}

export function exportResultToBytes(
  result: StatementResult,
  format: ResultExportFormat,
  sheetName = "QueryResult",
): Uint8Array {
  switch (format) {
    case "xlsx":
      return buildXlsx(result, sheetName);
    case "ods":
      return buildOds(result, sheetName);
    case "xls":
      return buildXlsXml(result, sheetName);
    case "csv":
      return buildDelimited(result, ",", true);
    case "tsv":
      return buildDelimited(result, "\t", false);
    case "txt":
      return buildTextTable(result);
    case "json":
      return buildJson(result);
  }
}
