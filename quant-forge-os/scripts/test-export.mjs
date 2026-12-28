// The History page's exports (src/lib/export-trades.ts): what is picked, and
// that the two files it builds are well-formed. Made-up fills only.
//   node scripts/test-export.mjs [folder to leave a sample .xlsx and .pdf in]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = await import(pathToFileURL(path.join(HERE, "..", "src", "lib", "export-trades.ts")).href);
const { pickTrades, exportRows, exportTotals, buildXlsx, buildPdf, crc32, nyDay, PDF_ROWS_PER_PAGE } = lib;

let passed = 0;
let failed = 0;
const ok = (name, cond, extra = "") => {
  if (cond) passed++;
  else {
    failed++;
    console.log("FAIL", name, extra);
  }
};

// 02:30 UTC on 3 March is still 2 March in New York.
const at = (iso) => Date.parse(iso);
const fills = [
  { broker: "ibkr", time: at("2026-03-03T02:30:00Z"), symbol: "ZZZT", side: "BUY", quantity: 100, price: 10, netAmount: 1000, commission: 1 },
  { broker: "etrade", time: at("2026-03-03T15:00:00Z"), symbol: "QQQX", side: "SELL", quantity: 50, price: 20.5, netAmount: -1024.9, commission: 0.1 },
  { broker: "ibkr", time: at("2026-03-05T15:00:00Z"), symbol: "A&B<C>", side: "SELL", quantity: 100, price: 11, netAmount: 0, commission: 0, commissionUnknown: true },
];

ok("a moment is dated on the New York calendar", nyDay(fills[0].time) === "2026-03-02");
ok("no dates and every desk: all of it, oldest first", pickTrades([...fills].reverse(), "", "", "all").map((t) => t.symbol).join() === "ZZZT,QQQX,A&B<C>");
ok("both ends of the range are included", pickTrades(fills, "2026-03-02", "2026-03-03", "all").length === 2);
ok("…and a fill late in the evening belongs to its New York day", pickTrades(fills, "2026-03-03", "", "all").length === 2);
ok("an open start", pickTrades(fills, "", "2026-03-02", "all").length === 1);
ok("one desk only", pickTrades(fills, "", "", "ibkr").length === 2 && pickTrades(fills, "", "", "etrade").length === 1);

const rows = exportRows(pickTrades(fills, "", "", "all"), (b) => (b === "ibkr" ? "IBKR" : "E*TRADE"));
const t = exportTotals(rows);
ok("a row carries the value traded, from the cash where the broker gives it", rows[1].value === 1024.9 && rows[0].value === 1000);
ok("…and from price times quantity where it does not", rows[2].value === 1100);
ok("a cost not known yet is empty, not zero", rows[2].commission === null && rows[1].commission === 0.1);
ok("the totals", t.executions === 3 && t.buys === 1 && t.sells === 2 && Math.abs(t.value - 3124.9) < 1e-9 && Math.abs(t.commission - 1.1) < 1e-9);

/* ---- the workbook: a zip whose every entry reads back whole ---- */
const about = ["NOVA Terminal - trade history", "All desks | 2026-03-02 to 2026-03-05", "Made now"];
const xlsx = buildXlsx(rows, about);
const view = new DataView(xlsx.buffer, xlsx.byteOffset, xlsx.byteLength);
const dec = new TextDecoder();
const endAt = xlsx.length - 22;
ok("the workbook ends in a zip directory record", view.getUint32(endAt, true) === 0x06054b50);
const count = view.getUint16(endAt + 10, true);
let cd = view.getUint32(endAt + 16, true);
const entries = {};
let sound = true;
for (let i = 0; i < count; i++) {
  if (view.getUint32(cd, true) !== 0x02014b50) sound = false;
  const crc = view.getUint32(cd + 16, true);
  const size = view.getUint32(cd + 20, true);
  const nameLen = view.getUint16(cd + 28, true);
  const local = view.getUint32(cd + 42, true);
  const name = dec.decode(xlsx.subarray(cd + 46, cd + 46 + nameLen));
  if (view.getUint32(local, true) !== 0x04034b50) sound = false;
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  const data = xlsx.subarray(start, start + size);
  if (crc32(data) !== crc) sound = false;
  entries[name] = dec.decode(data);
  cd += 46 + nameLen;
}
ok("every entry is where the directory says, with the checksum it says", sound && cd === endAt);
ok(
  "the six parts a workbook needs are there",
  ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"].every((n) => n in entries),
  Object.keys(entries).join(),
);
ok("the checksum is the standard one", crc32(new TextEncoder().encode("123456789")) === 0xcbf43926);
const sheet = entries["xl/worksheets/sheet1.xml"] ?? "";
ok("a symbol with & < > in it is escaped", sheet.includes("A&amp;B&lt;C&gt;") && !sheet.includes("A&B<C>"));
ok("numbers are numbers: the price and the value of the first fill", sheet.includes('<c r="G6" s="2"><v>10</v></c>') && sheet.includes('<c r="H6" s="2"><v>1000</v></c>'), sheet.slice(0, 900));
ok("the unknown cost leaves its cell out", !sheet.includes('r="I8"'));
ok("one row per fill between the heading and the totals", (sheet.match(/<row /g) ?? []).length === about.length + 1 + 1 + rows.length + 1 + 1);
const tags = (s) => [...s.matchAll(/<(\/?)([A-Za-z:]+)[^>]*?(\/?)>/g)];
const balanced = (s) => {
  const open = [];
  for (const m of tags(s.replace(/<\?xml[^>]*\?>/, ""))) {
    if (m[3]) continue;
    if (m[1]) {
      if (open.pop() !== m[2]) return false;
    } else open.push(m[2]);
  }
  return open.length === 0;
};
ok("every part's tags close in order", Object.values(entries).every(balanced));

/* ---- the PDF: every object where the table at its end says ---- */
const many = Array.from({ length: PDF_ROWS_PER_PAGE * 2 + 5 }, (_, i) => ({ ...rows[i % 3], symbol: `S${i}` }));
for (const [label, set, pagesWanted] of [
  ["three fills", rows, 1],
  ["no fills", [], 1],
  ["a full page", Array.from({ length: PDF_ROWS_PER_PAGE }, () => rows[0]), 2],
  ["two pages and a bit", many, 3],
]) {
  const pdf = Buffer.from(buildPdf(set, about)).toString("latin1");
  const xrefAt = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)?.[1]);
  const table = pdf.slice(xrefAt).split("\n");
  const n = Number(table[1]?.split(" ")[1]);
  let good = pdf.startsWith("%PDF-1.4\n") && table[0] === "xref" && n > 1;
  for (let i = 1; i < n; i++) {
    const off = Number(table[2 + i].slice(0, 10));
    if (!pdf.startsWith(`${i} 0 obj\n`, off)) good = false;
  }
  ok(`${label}: every object is where the table says`, good);
  ok(`${label}: ${pagesWanted} page(s)`, (pdf.match(/\/Type \/Page /g) ?? []).length === pagesWanted && pdf.includes(`/Count ${pagesWanted} `), String((pdf.match(/\/Type \/Page /g) ?? []).length));
  const lengths = [...pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)];
  ok(`${label}: each page's text is as long as it says`, lengths.length === pagesWanted && lengths.every((m) => Number(m[1]) === m[2].length));
  ok(`${label}: the totals are printed once`, (pdf.match(/\(Total /g) ?? []).length === 1);
  ok(`${label}: nothing outside plain ASCII`, !/[^\x0A\x20-\x7E]/.test(pdf));
}
const one = Buffer.from(buildPdf(rows, about)).toString("latin1");
ok("brackets in a text are escaped", Buffer.from(buildPdf([{ ...rows[0], symbol: "A(B)" }], about)).toString("latin1").includes("A\\(B\\)"));
ok("an unknown cost prints as a dash", /11\.00 +1,100\.00 +-\)/.test(one), one.match(/\(2026-03-05[^\n]*/)?.[0]);

const out = process.argv[2];
if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "sample.xlsx"), xlsx);
  fs.writeFileSync(path.join(out, "sample.pdf"), buildPdf(many, about));
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
