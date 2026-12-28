// The History page's exports: an Excel workbook and a PDF, built in the
// browser from the fills on the page. No library: an .xlsx is a zip of a few
// small XML files, and a PDF of plain text is a handful of numbered objects.
// Both are written here so that nothing is uploaded anywhere to make them.

export interface ExportTrade {
  broker: string;
  time: number;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  netAmount: number;
  commission: number;
  /** The broker has not said what this fill cost yet. */
  commissionUnknown?: boolean;
}

export interface ExportRow {
  date: string;
  time: string;
  desk: string;
  symbol: string;
  side: string;
  quantity: number;
  price: number;
  value: number;
  /** null: not known, which is not the same as nothing. */
  commission: number | null;
}

export interface ExportTotals {
  executions: number;
  buys: number;
  sells: number;
  value: number;
  commission: number;
}

const NY = "America/New_York";
/** YYYY-MM-DD of a moment, on the New York calendar. */
export const nyDay = (t: number): string => new Date(t).toLocaleDateString("en-CA", { timeZone: NY });
const nyTime = (t: number): string =>
  new Date(t).toLocaleTimeString("en-GB", { timeZone: NY, hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * The fills of the days `from`..`to` (New York dates, both included; an empty
 * end is open) at the desks asked for, oldest first.
 */
export function pickTrades<T extends ExportTrade>(trades: readonly T[], from: string, to: string, desk: string): T[] {
  return trades
    .filter((t) => {
      if (desk !== "all" && t.broker !== desk) return false;
      const d = nyDay(t.time);
      return (!from || d >= from) && (!to || d <= to);
    })
    .sort((a, b) => a.time - b.time);
}

export function exportRows(trades: readonly ExportTrade[], deskName: (broker: string) => string): ExportRow[] {
  return trades.map((t) => ({
    date: nyDay(t.time),
    time: nyTime(t.time),
    desk: deskName(t.broker),
    symbol: t.symbol,
    side: t.side,
    quantity: t.quantity,
    price: t.price,
    value: Math.abs(t.netAmount || t.price * t.quantity),
    commission: t.commissionUnknown ? null : Math.abs(t.commission || 0),
  }));
}

export function exportTotals(rows: readonly ExportRow[]): ExportTotals {
  return {
    executions: rows.length,
    buys: rows.filter((r) => r.side === "BUY").length,
    sells: rows.filter((r) => r.side !== "BUY").length,
    value: rows.reduce((a, r) => a + r.value, 0),
    commission: rows.reduce((a, r) => a + (r.commission ?? 0), 0),
  };
}

/* ------------------------------------------------------------------ zip */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A zip archive with every file stored as it is (no compression). */
export function zipStored(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  // 1 Jan 2026, 00:00: a fixed stamp, so the same fills give the same file.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const f of files) {
    const name = utf8(f.name);
    const crc = crc32(f.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // names are UTF-8
    local.setUint16(8, 0, true); // stored
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.data.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), name, f.data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, dosTime, true);
    cd.setUint16(14, dosDate, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, f.data.length, true);
    cd.setUint32(24, f.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const cdSize = central.reduce((a, p) => a + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* ----------------------------------------------------------------- xlsx */

// Characters XML 1.0 does not allow are dropped; the five that mean something are escaped.
const xml = (s: string): string =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const colName = (i: number): string => String.fromCharCode(65 + i);

type Cell = string | number | null;

/** Styles: 0 plain, 1 bold, 2 money (two decimals), 3 bold money, 4 whole number. */
const STYLES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="5">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="4" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>` +
  `<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `</styleSheet>`;

function sheetXml(rows: Array<Array<{ v: Cell; s: number }>>, widths: number[], frozenRows: number): string {
  const body = rows
    .map((cells, r) => {
      const cs = cells
        .map((c, i) => {
          const ref = `${colName(i)}${r + 1}`;
          if (c.v === null || c.v === "") return "";
          if (typeof c.v === "number") return Number.isFinite(c.v) ? `<c r="${ref}" s="${c.s}"><v>${c.v}</v></c>` : "";
          return `<c r="${ref}" s="${c.s}" t="inlineStr"><is><t xml:space="preserve">${xml(c.v)}</t></is></c>`;
        })
        .join("");
      return `<row r="${r + 1}">${cs}</row>`;
    })
    .join("");
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  const pane = frozenRows
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${frozenRows}" topLeftCell="A${frozenRows + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : "";
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}<cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`
  );
}

export const EXPORT_HEAD = ["Date (New York)", "Time (New York)", "Desk", "Symbol", "Side", "Qty", "Price", "Value", "Commission"];

/** An Excel workbook with one sheet: what the file covers, the fills, and their totals. */
export function buildXlsx(rows: readonly ExportRow[], about: string[]): Uint8Array {
  const t = exportTotals(rows);
  const p = (v: Cell, s = 0) => ({ v, s });
  const grid: Array<Array<{ v: Cell; s: number }>> = [
    ...about.map((line, i) => [p(line, i === 0 ? 1 : 0)]),
    [],
    EXPORT_HEAD.map((h) => p(h, 1)),
    ...rows.map((r) => [p(r.date), p(r.time), p(r.desk), p(r.symbol), p(r.side), p(r.quantity, 4), p(r.price, 2), p(r.value, 2), p(r.commission, 2)]),
    [],
    [p(`Total: ${t.executions} executions (${t.buys} buys / ${t.sells} sells)`, 1), p(null), p(null), p(null), p(null), p(null), p(null), p(t.value, 3), p(t.commission, 3)],
  ];
  const files = [
    {
      name: "[Content_Types].xml",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    },
    {
      name: "_rels/.rels",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="Trades" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    },
    { name: "xl/styles.xml", data: STYLES },
    { name: "xl/worksheets/sheet1.xml", data: sheetXml(grid, [16, 16, 12, 12, 16, 10, 12, 14, 13], about.length + 2) },
  ];
  return zipStored(files.map((f) => ({ name: f.name, data: utf8(f.data) })));
}

/* ------------------------------------------------------------------ pdf */

const money = (n: number): string => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 4 });

// The built-in PDF fonts carry Latin text only: anything else prints as "?".
const pdfText = (s: string): string =>
  s
    .replace(/[\u2012-\u2015\u2212]/g, "-")
    .replace(/[^\x20-\x7E]/g, "?")
    .replace(/([\\()])/g, "\\$1");

const fit = (s: string, w: number, right = false): string => {
  const cut = s.length > w ? s.slice(0, w) : s;
  return right ? cut.padStart(w) : cut.padEnd(w);
};

const PDF_COLS: Array<{ w: number; right?: boolean }> = [{ w: 10 }, { w: 8 }, { w: 8 }, { w: 9 }, { w: 4 }, { w: 10, right: true }, { w: 11, right: true }, { w: 14, right: true }, { w: 10, right: true }];
const pdfLine = (cells: string[]): string => cells.map((c, i) => fit(c, PDF_COLS[i].w, PDF_COLS[i].right)).join("  ");

/** Rows that fit on one A4 page under the heading. */
export const PDF_ROWS_PER_PAGE = 62;

/** A PDF of the same table, A4 upright, in a fixed-width face so the columns line up. */
export function buildPdf(rows: readonly ExportRow[], about: string[]): Uint8Array {
  const t = exportTotals(rows);
  const head = pdfLine(["Date", "Time", "Desk", "Symbol", "Side", "Qty", "Price", "Value", "Comm."]);
  const lines = rows.map((r) =>
    pdfLine([r.date, r.time, r.desk, r.symbol, r.side, qty(r.quantity), money(r.price), money(r.value), r.commission === null ? "-" : money(r.commission)]),
  );
  const total = pdfLine(["Total", "", "", "", "", "", "", money(t.value), money(t.commission)]);
  const chunks: string[][] = [];
  for (let i = 0; i < lines.length; i += PDF_ROWS_PER_PAGE) chunks.push(lines.slice(i, i + PDF_ROWS_PER_PAGE));
  if (chunks.length === 0) chunks.push([]);
  // The totals go under the last row, or on a page of their own when that page is full.
  if (chunks[chunks.length - 1].length > PDF_ROWS_PER_PAGE - 3) chunks.push([]);

  const objects: string[] = [];
  const add = (body: string): number => objects.push(body);
  const catalog = add("");
  const pages = add("");
  const plain = add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  chunks.forEach((chunk, n) => {
    const ops: string[] = [];
    const put = (font: string, size: number, x: number, y: number, s: string) => ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${pdfText(s)}) Tj ET`);
    let y = 806;
    about.forEach((line, i) => {
      put(i === 0 ? "F2" : "F1", i === 0 ? 12 : 8, 40, y, line);
      y -= i === 0 ? 15 : 11;
    });
    y -= 6;
    put("F2", 8, 40, y, head);
    ops.push(`0.5 w 40 ${y - 3} m 555 ${y - 3} l S`);
    y -= 14;
    for (const line of chunk) {
      put("F1", 8, 40, y, line);
      y -= 11;
    }
    if (n === chunks.length - 1) {
      ops.push(`0.5 w 40 ${y + 7} m 555 ${y + 7} l S`);
      put("F2", 8, 40, y - 4, total);
      put("F1", 8, 40, y - 16, `${t.executions} executions: ${t.buys} buys / ${t.sells} sells`);
    }
    put("F1", 7, 40, 28, `Page ${n + 1} of ${chunks.length}`);
    const stream = ops.join("\n");
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${plain} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`));
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objects[pages - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;

  // Every character written is plain ASCII, so a string's length is its size in bytes.
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}

/* ------------------------------------------------------------- download */

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PDF_MIME = "application/pdf";

/** Hand a built file to the browser as a download. */
export function saveFile(bytes: Uint8Array, name: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
