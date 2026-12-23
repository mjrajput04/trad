// Checks for the arithmetic behind the Analysis and Combined pages.
//
//   node scripts/test-pnl.mjs          (Node 23.6 or newer: it reads the .ts files as they are)
//
// The fixture is a real morning — 22 and 23 Dec 2026 at IBKR, with the account
// details left out — because the figures to hit are IBKR's own: what the
// account itself reported as realized for PANW, MP and USAR that day. If this
// file agrees with the broker to the cent, so does the page.

import { computeRealized, dayKey, inWalkOrder, summarizeDesk } from "../src/lib/pnl.ts";
import { COMMISSION_WAIT_MS, feesForFilled, keepArchivedRow, mergeHistory, provisionalFills, readAllRows, readyToSave } from "../src/lib/trade-merge.ts";

let passed = 0;
let failed = 0;
const ok = (name, cond, detail = "") => {
  if (cond) passed += 1;
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `  — ${detail}` : ""}`);
  }
};
const near = (name, got, want, eps = 0.005) =>
  ok(name, Math.abs(got - want) < eps, `got ${got}, want ${want}`);
const section = (title) => console.log(`\n${title}`);

// ---------------------------------------------------------------- fixture

const et = (day, hms) => Date.parse(`2026-12-${day}T${hms}-05:00`); // December: New York is UTC-5
let seq = 0;
const fill = (symbol, side, quantity, price, commission, time, orderId, orderRef) => ({
  executionId: `x${String(++seq).padStart(3, "0")}`,
  symbol,
  side,
  quantity,
  price,
  commission,
  netAmount: quantity * price,
  time,
  orderRef,
  orderId,
});

// 22 Dec: one PANW round trip.
const DEC22 = [
  fill("PANW", "BUY", 1, 488.94, 1.0, et(22, "02:31:49"), "o-p0", "nova-p0"),
  fill("PANW", "BUY", 14, 488.97, 0.0, et(22, "02:32:55"), "o-p1", "nova-p1"),
  fill("PANW", "BUY", 6, 488.94, 1.0, et(22, "02:32:55"), "o-p1", "nova-p1"),
  fill("PANW", "BUY", 20, 488.95, 0.0, et(22, "02:32:55"), "o-p1", "nova-p1"),
  fill("PANW", "SELL", 41, 494.0, 1.42, et(22, "09:04:23"), "o-p2", "nova-p2"),
];

// 23 Dec, up to the moment IBKR's own figures were read (14:04 UTC).
const DEC23 = [
  fill("PANW", "BUY", 2, 492.45, 1.0, et(23, "00:45:30"), "o-a1", "nova-a1"),
  fill("PANW", "BUY", 1, 492.49, 0.0, et(23, "00:45:33"), "o-a1", "nova-a1"),
  fill("PANW", "BUY", 37, 492.49, 0.0, et(23, "00:45:41"), "o-a1", "nova-a1"),
  fill("PANW", "SELL", 36, 497.51, 0.37, et(23, "03:14:21"), "o-a2", "nova-a2"),
  fill("PANW", "SELL", 4, 497.51, 1.04, et(23, "03:14:21"), "o-a2", "nova-a2"),
  fill("MP", "BUY", 100, 41.8, 0.09, et(23, "04:08:19"), "o-m1", "auto-MP-1"),
  fill("MP", "BUY", 100, 41.79, 0.0, et(23, "04:08:19"), "o-m1", "auto-MP-1"),
  fill("MP", "BUY", 18, 41.8, 1.0, et(23, "04:08:19"), "o-m1", "auto-MP-1"),
  fill("MP", "SELL", 218, 42.2, 1.28, et(23, "04:24:08"), "o-m2", "nova-m2"),
  fill("USAR", "BUY", 50, 5.85, 0.25, et(23, "04:24:19"), "o-u1", "auto-USAR-1"),
  fill("USAR", "BUY", 20, 5.85, 0.1, et(23, "04:24:19"), "o-u1", "auto-USAR-1"),
  fill("USAR", "BUY", 30, 5.85, 0.15, et(23, "04:24:19"), "o-u1", "auto-USAR-1"),
  fill("USAR", "BUY", 1473, 5.86, 7.37, et(23, "04:24:19"), "o-u1", "auto-USAR-1"),
  fill("USAR", "SELL", 1273, 5.88, 6.52, et(23, "04:34:22"), "o-u2", "nova-u2"),
  fill("USAR", "SELL", 300, 5.88, 1.54, et(23, "04:34:22"), "o-u2", "nova-u2"),
  fill("MP", "BUY", 213, 43.42, 1.07, et(23, "05:06:55"), "o-m3", "auto-MP-2"),
  fill("MP", "SELL", 160, 43.6, 1.14, et(23, "05:21:13"), "o-m4", "nova-m4"),
  fill("MP", "SELL", 53, 43.6, 0.11, et(23, "05:21:13"), "o-m4", "nova-m4"),
  fill("MP", "BUY", 212, 43.65, 1.06, et(23, "05:21:23"), "o-m5", "auto-MP-3"),
];
// ...and the sale that closed the last MP lot, forty-eight seconds later.
const LAST_SALE = fill("MP", "SELL", 212, 43.8, 1.25, et(23, "09:04:48"), "o-m6", "nova-m6");

const D22 = "2026-12-22";
const D23 = "2026-12-23";
const bySymbol = (r) => Object.fromEntries(r.symbols.map((s) => [s.symbol, s]));

// ------------------------------------------------- 1. IBKR's own figures

section("1. Realized is what the broker reports: after costs");
{
  const r = computeRealized(DEC23);
  const s = bySymbol(r);
  // IBKR's own realized P&L per position, read from the account at 14:04 UTC.
  near("PANW net is IBKR's 198.47", s.PANW.realized, 198.47);
  near("MP net is IBKR's 121.85", s.MP.realized, 121.85);
  near("USAR net is IBKR's 16.53", s.USAR.realized, 16.53);
  near("the day is IBKR's 336.85", r.total, 336.85);
  near("the day, by its day key", r.byDayKey.get(D23), 336.85);
  // What this page showed instead: price differences alone.
  near("PANW gross 200.88", s.PANW.gross, 200.88);
  near("MP gross 126.54", s.MP.gross, 126.54);
  near("USAR gross 32.46", s.USAR.gross, 32.46);
  near("gross 359.88", r.gross, 359.88);
  near("gross, by its day key", r.grossByDayKey.get(D23), 359.88);
  near("costs 23.03", r.costs, 23.03);
  ok("total is gross less costs, exactly", r.total === r.gross - r.costs);
  // The 212 MP still open: its commission is in the position, not in the day.
  near("the open lot's 1.06 is not charged yet", r.openCosts, 1.06);
  ok("MP ends 212 long", r.leftovers.get("MP") === 212);
  ok("PANW and USAR end flat", r.leftovers.get("PANW") === 0 && r.leftovers.get("USAR") === 0);
}
{
  const r = computeRealized([...DEC22, ...DEC23, LAST_SALE]);
  near("after the last sale the day is 366.34", r.byDayKey.get(D23), 366.34);
  near("  = 391.68 of price difference", r.grossByDayKey.get(D23), 391.68);
  near("22 Dec: 206.84 less 3.42 of commission", r.byDayKey.get(D22), 203.42);
  near("22 Dec gross", r.grossByDayKey.get(D22), 206.84);
  near("nothing left open, nothing left uncharged", r.openCosts, 0);
  ok("every symbol flat", [...r.leftovers.values()].every((q) => q === 0));
  near("both days together", r.total, 366.34 + 203.42);
  near("symbols add up to the total", r.symbols.reduce((a, s) => a + s.realized, 0), r.total, 1e-9);
  near("days add up to the total", [...r.byDayKey.values()].reduce((a, v) => a + v, 0), r.total, 1e-9);
  near("all commission paid is all commission charged", r.costs, [...DEC22, ...DEC23, LAST_SALE].reduce((a, t) => a + t.commission, 0), 1e-9);
  ok("day keys are New York days", dayKey(et(23, "00:45:30")) === D23 && dayKey(et(22, "23:59:59")) === D22);
}

// ------------------------------------------------- 2. the rule, piece by piece

section("2. How costs are carried");
const T0 = et(23, "10:00:00");
const f = (symbol, side, quantity, price, commission, minute = 0) =>
  fill(symbol, side, quantity, price, commission, T0 + minute * 60_000, undefined, "");
{
  // A partial close takes its share of what it cost to get in.
  const r = computeRealized([f("AAA", "BUY", 100, 10, 2, 0), f("AAA", "SELL", 40, 11, 1, 1)]);
  near("40 of 100 sold: 40 gross, 0.80 + 1.00 of cost", r.total, 38.2);
  near("60 shares still carry 1.20", r.openCosts, 1.2);
  const all = computeRealized([f("AAA", "BUY", 100, 10, 2, 0), f("AAA", "SELL", 40, 11, 1, 1), f("AAA", "SELL", 60, 11, 1, 2)]);
  near("closed out: 100 gross less all 4.00", all.total, 96);
  near("nothing carried once flat", all.openCosts, 0);
  ok("two closing fills, two trips, both winners", all.wins === 2 && all.losses === 0);
  ok("and the symbol counts them too", all.symbols[0].wins === 2 && all.symbols[0].trips === 2 && all.symbols[0].losses === 0);
}
{
  // A short pays its fee on the way in (E*TRADE takes its fees from sales).
  const r = computeRealized([f("BBB", "SELL", 100, 20, 0.5, 0), f("BBB", "BUY", 100, 19, 0, 1)]);
  near("short 20 covered at 19: 100 less the 0.50 paid to open", r.total, 99.5);
  near("short gross", r.gross, 100);
}
{
  // Through zero: the closing part and the opening part each pay their share.
  const r = computeRealized([f("CCC", "BUY", 100, 10, 1, 0), f("CCC", "SELL", 150, 11, 3, 1)]);
  near("100 closed: 100 gross, 1.00 in + 2.00 of the 3.00 out", r.total, 97);
  near("the new short of 50 carries the other 1.00", r.openCosts, 1);
  ok("left short 50", r.leftovers.get("CCC") === -50);
  const back = computeRealized([f("CCC", "BUY", 100, 10, 1, 0), f("CCC", "SELL", 150, 11, 3, 1), f("CCC", "BUY", 50, 10, 0.5, 2)]);
  near("short 50 from 11 covered at 10: 50 less 1.00 less 0.50", back.total - 97, 48.5);
  near("every cent of commission accounted for", back.costs, 4.5);
}
{
  // Adding after a partial close: the open lot keeps its own costs and gains the new ones.
  const r = computeRealized([
    f("DDD", "BUY", 100, 10, 2, 0),
    f("DDD", "SELL", 50, 12, 1, 1), // 100 gross, 1.00 + 1.00
    f("DDD", "BUY", 50, 14, 3, 2), // open: 50 @ 10 (1.00) + 50 @ 14 (3.00) = 100 @ 12, carrying 4.00
    f("DDD", "SELL", 100, 13, 2, 3), // 100 gross, 4.00 + 2.00
  ]);
  near("gross 200", r.gross, 200);
  near("costs 8", r.costs, 8);
  near("net 192", r.total, 192);
}
{
  // A scratch that cost commission is a losing trade.
  const r = computeRealized([f("EEE", "BUY", 100, 10, 1, 0), f("EEE", "SELL", 100, 10.01, 1, 1)]);
  near("one dollar of price, two of commission", r.total, -1);
  ok("counted as a loss", r.losses === 1 && r.wins === 0);
  ok("and the symbol says so too", r.symbols[0].losses === 1 && r.symbols[0].wins === 0);
}
{
  // Costs arrive in whatever shape the source has them.
  const neg = computeRealized([f("FFF", "BUY", 10, 10, -1, 0), f("FFF", "SELL", 10, 11, -1, 1)]);
  near("a commission reported as negative is still a cost", neg.total, 8);
  const none = computeRealized([
    { ...f("GGG", "BUY", 10, 10, 0, 0), commission: undefined },
    { ...f("GGG", "SELL", 10, 11, 0, 1), commission: Number.NaN },
  ]);
  near("no commission known: gross and net agree", none.total, 10);
  near("and no cost is invented", none.costs, 0);
}
{
  // Fills arrive newest first from the store; the walk must not care.
  const fwd = computeRealized([...DEC22, ...DEC23, LAST_SALE]);
  const rev = computeRealized([...DEC22, ...DEC23, LAST_SALE].reverse());
  near("order of the input does not matter", rev.total, fwd.total, 1e-9);
  // ...and it is the walk in time order that counts, not luck: bought at 10
  // and at 20, sold at 30. Taken newest first the sale would open a short.
  const steps = [f("III", "BUY", 100, 10, 0, 0), f("III", "BUY", 100, 20, 0, 1), f("III", "SELL", 100, 30, 0, 2)];
  near("oldest first: sold from an average of 15", computeRealized(steps).total, 1500);
  near("newest first in, same answer out", computeRealized([...steps].reverse()).total, 1500);

  // A row that is not a trade must neither be counted nor upset the ones that are.
  ok("rows that are not trades are skipped", computeRealized([{ ...f("", "BUY", 1, 1, 0), symbol: "" }, f("HHH", "BUY", 0, 5, 0)]).symbols.length === 0);
  const noisy = computeRealized([
    f("JJJ", "BUY", 10, 10, 0, 0),
    f("JJJ", "SELL", 0, 11, 1, 1), // no quantity
    f("JJJ", "SELL", 10, 0, 1, 2), // no price: a transfer, not a sale
    f("JJJ", "SELL", 10, 11, 0, 3),
  ]);
  near("a row with no quantity or no price changes nothing", noisy.total, 10);
  ok("and leaves the position where it really is", noisy.leftovers.get("JJJ") === 0);
}
{
  // IBKR times a fill to the second and lists them in no order, so a sale and
  // a purchase can share an instant. What takes the position down goes first.
  // The real morning, with the ten seconds between the two taken out: 213 MP
  // from 43.42 sold at 43.60 and 212 bought back at 43.65.
  const at = (id, side, quantity, price, minute) => ({ ...f("MP", side, quantity, price, 0, minute), executionId: id });
  const open = at("m1", "BUY", 213, 43.42, 0);
  const sale = at("m3", "SELL", 213, 43.6, 5);
  const back = at("m2", "BUY", 212, 43.65, 5); // the lower id: by id alone it would go first
  for (const [how, list] of [["sale listed first", [open, sale, back]], ["purchase listed first", [back, sale, open]]]) {
    const r = computeRealized(list);
    near(`same instant, ${how}: the sale is made from 43.42`, r.total, 38.34);
    ok(`same instant, ${how}: 212 left`, r.leftovers.get("MP") === 212);
    ok(`same instant, ${how}: out, then back in`, inWalkOrder(list).map((t) => t.executionId).join() === "m1,m3,m2");
  }
  // Short, the other way round: the purchase that covers goes before the sale that adds.
  const short = [at("s1", "SELL", 100, 50, 0), at("s2", "SELL", 100, 48, 5), at("s3", "BUY", 100, 49, 5)];
  near("same instant, short: covered from 50, not from an average of 49", computeRealized(short).total, 100);
  near("same instant, short, listed backwards", computeRealized([...short].reverse()).total, 100);

  // "Down" is from the shares held, not from how many fills went each way:
  // 100 bought and two sales of 30 leave 40 long, though sales outnumber buys.
  const held = [
    at("q0", "BUY", 100, 10, 0), at("q3", "SELL", 30, 11, 1), at("q4", "SELL", 30, 11, 2),
    at("q1", "BUY", 60, 20, 5), at("q2", "SELL", 40, 12, 5),
  ];
  near("40 long, then a sale and a purchase at once: sold from 10", computeRealized(held).total, 30 + 30 + 80);
  ok("  and the 60 bought are a new lot", computeRealized(held).leftovers.get("MP") === 60);

  // With nothing open there is no "down", and three fills can be walked two
  // ways with two answers. The execution id settles it, the same way each time.
  const flat = [at("a", "BUY", 100, 10, 0), at("b", "BUY", 100, 12, 0), at("c", "SELL", 100, 13, 0)];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((o) => o.map((i) => flat[i]));
  ok("from flat, any listing: walked by id", orders.every((o) => inWalkOrder(o).map((t) => t.executionId).join() === "a,b,c"));
  ok("from flat, any listing: one answer", orders.every((o) => Math.abs(computeRealized(o).total - 200) < 1e-9));
  ok("the list handed in is left as it was", (() => { const l = [flat[2], flat[0]]; inWalkOrder(l); return l[0] === flat[2] && l[1] === flat[0]; })());
  // Whatever the listing, the real morning comes out the same.
  const all = [...DEC22, ...DEC23, LAST_SALE];
  const twisted = [...all.filter((_, i) => i % 3 === 1), ...all.filter((_, i) => i % 3 === 2).reverse(), ...all.filter((_, i) => i % 3 === 0)];
  near("the morning, listed any which way", computeRealized(twisted).total, computeRealized(all).total, 1e-9);
}
{
  // A trip is a closing ORDER. IBKR sends a row per execution, so one sale
  // filled in two pieces is still one trip — and is judged as one.
  const week = computeRealized([...DEC22, ...DEC23, LAST_SALE]);
  const s = bySymbol(week);
  ok("nine closing rows that week were six sales", week.wins + week.losses === 6, `got ${week.wins + week.losses}`);
  ok("all six made money", week.wins === 6 && week.losses === 0);
  ok("by name: PANW 2, MP 3, USAR 1", s.PANW.trips === 2 && s.MP.trips === 3 && s.USAR.trips === 1, `${s.PANW.trips} ${s.MP.trips} ${s.USAR.trips}`);
  ok("and each name's wins are its trips", s.PANW.wins === 2 && s.MP.wins === 3 && s.USAR.wins === 1);

  // One piece of a winning sale can lose on its own: the piece that carries the minimum commission.
  const split = computeRealized([f("KKK", "BUY", 100, 10, 0, 0), f("KKK", "SELL", 99, 10.02, 0, 1), f("KKK", "SELL", 1, 10.02, 1, 1)]);
  near("99 made 1.98 and 1 lost 0.98", split.total, 1);
  ok("one sale, one win, no loss", split.wins === 1 && split.losses === 0 && split.symbols[0].trips === 1, `${split.wins}W ${split.losses}L`);
  // ...and the other way: a piece in profit does not rescue a sale that lost.
  const lost = computeRealized([f("LLL", "BUY", 100, 10, 0, 0), f("LLL", "SELL", 1, 10.5, 0, 1), f("LLL", "SELL", 99, 9.9, 0, 1)]);
  ok("a losing sale is one loss, whatever its last piece did", lost.wins === 0 && lost.losses === 1, `${lost.wins}W ${lost.losses}L`);
  const lostToo = computeRealized([f("LLL", "BUY", 100, 10, 0, 0), f("LLL", "SELL", 99, 9.9, 0, 1), f("LLL", "SELL", 1, 10.5, 0, 1)]);
  ok("and whatever its first piece did", lostToo.wins === 0 && lostToo.losses === 1, `${lostToo.wins}W ${lostToo.losses}L`);
  // Sales a minute apart are two sales; three, three.
  const apart = computeRealized([f("NNN", "BUY", 90, 10, 0, 0), f("NNN", "SELL", 30, 11, 0, 1), f("NNN", "SELL", 30, 9, 0, 2), f("NNN", "SELL", 30, 11, 0, 3)]);
  ok("three sales at three times: won, lost, won", apart.wins === 2 && apart.losses === 1 && apart.symbols[0].trips === 3, `${apart.wins}W ${apart.losses}L`);
  // Both sides closing in one instant are two trips: a sale through zero, then the cover.
  const through = computeRealized([f("OOO", "BUY", 100, 10, 0, 0), f("OOO", "SELL", 150, 11, 0, 1), f("OOO", "BUY", 50, 10.5, 0, 1)]);
  near("100 sold for +100, then 50 covered for +25", through.total, 125);
  ok("a sale and a cover are two trips", through.symbols[0].trips === 2 && through.wins === 2, `${through.symbols[0].trips}`);
  // A fill that only opens is never a trip.
  ok("nothing closed, no trips", computeRealized([f("PPP", "BUY", 10, 10, 1, 0), f("PPP", "BUY", 10, 11, 1, 0)]).symbols.length === 0);
}

// ------------------------------------------------- 3. one desk at a time

section("3. Each desk's archive holds only that desk");
{
  const keep = (row, desk) => keepArchivedRow(row, desk);
  ok("IBKR row, labelled", keep({ execution_id: "0000e0d5.6769a1b2.01.01", broker: "ibkr" }, "ibkr"));
  ok("IBKR row from before the column existed", keep({ execution_id: "0000e0d5.6769a1b2.01.01" }, "ibkr"));
  ok("mailer's E*TRADE row is not IBKR's", !keep({ execution_id: "etrade:199", broker: "etrade" }, "ibkr"));
  ok("…even where the column could not be added", !keep({ execution_id: "etrade:199" }, "ibkr"));
  ok("…even labelled IBKR by the column's default", !keep({ execution_id: "etrade:199", broker: "ibkr" }, "ibkr"));
  ok("a row labelled E*TRADE is not IBKR's whatever its id", !keep({ execution_id: "12345", broker: "etrade" }, "ibkr"));
  ok("the label is read loosely", !keep({ execution_id: "12345", broker: " ETrade " }, "ibkr") && keep({ execution_id: "12345", broker: " IBKR " }, "ibkr"));
  ok("a desk nobody has heard of is not IBKR either", !keep({ execution_id: "12345", broker: "schwab" }, "ibkr"));
  ok("an empty label says nothing", keep({ execution_id: "12345", broker: "" }, "ibkr") && keep({ execution_id: "12345", broker: null }, "ibkr"));
  ok("this app's E*TRADE fill is E*TRADE's", keep({ execution_id: "etord-199" }, "etrade"));
  ok("…and never IBKR's", !keep({ execution_id: "etord-199" }, "ibkr") && !keep({ execution_id: "etord-199", broker: "ibkr" }, "ibkr"));
  ok("the mailer's copy of an order is not read twice", !keep({ execution_id: "etrade:199", broker: "etrade" }, "etrade"));
  ok("E*TRADE takes order-book rows only", !keep({ execution_id: "26357100123" }, "etrade") && !keep({ execution_id: "" }, "etrade"));
}
{
  // What the mailer started doing on 23 Dec, and what it did to the number.
  const etrade = [
    fill("USAR", "BUY", 2761, 6.0, 0, et(23, "05:00:00"), undefined, "et-1"),
    fill("USAR", "SELL", 2761, 6.08, 0.5, et(23, "06:00:00"), undefined, "et-2"),
  ];
  const ibkr = [...DEC23, LAST_SALE];
  const apart = computeRealized(ibkr).total + computeRealized(etrade).total;
  const mixed = computeRealized([...ibkr, ...etrade]).total + computeRealized(etrade).total;
  near("each desk walked alone", apart, 366.34 + 2761 * 0.08 - 0.5);
  ok("the two books as one is a different, wrong number", Math.abs(mixed - apart) > 100, `mixed ${mixed}, apart ${apart}`);

  const table = [
    ...ibkr.map((t) => ({ execution_id: t.executionId, broker: "ibkr", t })),
    ...etrade.map((t, i) => ({ execution_id: `etrade:${200 + i}`, broker: "etrade", t })),
  ];
  const mine = table.filter((row) => keepArchivedRow(row, "ibkr")).map((row) => row.t);
  near("filtered, IBKR's desk is IBKR's again", computeRealized(mine).total, 366.34);
}

// ------------------------------------------------- 4. archive and live

section("4. Where the archive and the broker disagree, the broker stands");
{
  const t = (id, quantity, time) => ({ ...f("USAR", "SELL", quantity, 6, 0), executionId: id, time });
  const archived = [t("etord-199", 1000, 5), t("etord-150", 300, 2), t("etord-140", 200, 1)];
  const live = [t("etord-199", 2761, 5), t("etord-201", 50, 9)];
  const merged = mergeHistory(archived, live);
  ok("no row twice", merged.length === 4, `${merged.length} rows`);
  ok("the order as it finished, not as it was first seen", merged.find((x) => x.executionId === "etord-199").quantity === 2761);
  ok("what only the archive remembers is kept", merged.some((x) => x.executionId === "etord-140"));
  ok("what only the broker knows is kept", merged.some((x) => x.executionId === "etord-201"));
  ok("newest first", merged.map((x) => x.time).join() === "9,5,2,1");
  ok("nothing live: the archive as it is", mergeHistory(archived, []).length === 3);
  ok("nothing archived: the broker as it is", mergeHistory([], live).length === 2);
}
{
  // The one thing the saved row knows better: what the fill cost. On 23 Dec
  // IBKR returned four of the 22nd's five fills with no commission field.
  const live22 = DEC22.map((t, i) => (i === 0 ? t : { ...t, commission: 0, commissionUnknown: true }));
  near("as IBKR then lists it, the 22nd costs 1.00 and reads 205.84", computeRealized(mergeHistory([], live22)).total, 205.84);
  const m = mergeHistory(DEC22, live22);
  near("with the saved rows, it costs what it cost: 203.42", computeRealized(m).total, 203.42);
  ok("and no row is left saying its commission is unknown", m.length === 5 && m.every((x) => !x.commissionUnknown));
  ok("with nothing saved, the rows still say so", mergeHistory([], live22).filter((x) => x.commissionUnknown).length === 4);
  ok("a saved row for some other fill is no help", mergeHistory([{ ...DEC22[4], executionId: "another" }], [live22[4]])[0].commissionUnknown === true);
  // What the broker does say stands, a zero included.
  const sale = DEC22[4];
  ok("a commission the broker lists stands over the saved one", mergeHistory([{ ...sale, commission: 9.99 }], [sale])[0].commission === 1.42);
  ok("and a listed commission of nothing is nothing", mergeHistory([{ ...sale, commission: 9.99 }], [{ ...sale, commission: 0 }])[0].commission === 0);
  ok("only the commission is taken: the live row's quantity stands", mergeHistory([{ ...sale, quantity: 1, commission: 1.42 }], [{ ...sale, commission: 0, commissionUnknown: true }])[0].quantity === 41);

  // What may be saved, since a saved row is never corrected.
  const at = et(23, "12:00:00");
  ok("a finished fill is saved", readyToSave(sale, at));
  ok("a fill whose order is still working is not", !readyToSave({ ...sale, working: true }, at));
  ok("a fill a minute old with no commission yet waits for it", !readyToSave({ ...sale, time: at - 60_000, commission: 0, commissionUnknown: true }, at));
  ok("with its commission it is saved at once", readyToSave({ ...sale, time: at - 60_000 }, at));
  ok("after ten minutes it is saved without", readyToSave({ ...sale, time: at - COMMISSION_WAIT_MS, commission: 0, commissionUnknown: true }, at));
  ok("a day-old fill with no commission is saved: the fill matters more than its fee", readyToSave({ ...sale, commission: 0, commissionUnknown: true }, at));
  ok("no id, no time, no symbol, no quantity or no price: not a trade", [{ executionId: "" }, { time: 0 }, { symbol: "" }, { quantity: 0 }, { price: 0 }].every((x) => !readyToSave({ ...sale, ...x }, at)));
}

// ------------------------------------------------- 5. fills not yet reported

section("5. A filled order shows before its executions do — once");
const order = (orderId, symbol, side, filled, avgPrice, time, orderRef, status = "Filled") => ({
  orderId, symbol, side, filled, avgPrice, price: avgPrice, timeMs: time, orderRef, status,
});
const ORDERS = [
  order("o-m1", "MP", "BUY", 218, 41.795413, et(23, "04:08:19"), "auto-MP-1"),
  order("o-m2", "MP", "SELL", 218, 42.2, et(23, "04:13:11"), "nova-m2"),
  order("o-m3", "MP", "BUY", 213, 43.42, et(23, "05:06:55"), "auto-MP-2"),
  order("o-m4", "MP", "SELL", 213, 43.6, et(23, "05:20:55"), "nova-m4"),
  order("o-m5", "MP", "BUY", 212, 43.65, et(23, "05:21:23"), "auto-MP-3"),
  order("o-m6", "MP", "SELL", 0, 0, et(23, "08:51:41"), "nova-m6", "Submitted"),
];
const NOW23 = et(23, "12:00:00");
const prov = (orders, real, now = NOW23) => provisionalFills(orders, real, now, dayKey);
const mpReal = DEC23.filter((t) => t.symbol === "MP");
{
  ok("everything reported: nothing provisional", prov(ORDERS, mpReal).length === 0);

  // The third buy has filled; IBKR has reported only the first two.
  const before = mpReal.filter((t) => t.orderId !== "o-m5");
  const p = prov(ORDERS, before);
  ok("the third buy appears", p.length === 1 && p[0].symbol === "MP" && p[0].side === "BUY" && p[0].quantity === 212, JSON.stringify(p));
  ok("at the order's price and time", p[0].price === 43.65 && p[0].time === et(23, "05:21:23"));
  ok("marked provisional, with no cost claimed", p[0].executionId === "ord-o-m5" && p[0].orderRef === "provisional" && p[0].commission === 0);
  // The rule this replaced took every MP buy of the day off each order: 212 - 431.
  near("the walk then agrees with the account: 212 MP held", computeRealized([...before, ...p]).leftovers.get("MP"), 212);

  // Nothing reported at all: every filled order, once each.
  const none = prov(ORDERS, []);
  ok("five filled orders, five rows", none.length === 5, `${none.length} rows`);
  near("and the position they add up to", computeRealized(none).leftovers.get("MP"), 212);

  // Half an order reported.
  const half = prov(ORDERS, mpReal.filter((t) => !(t.orderId === "o-m4" && t.quantity === 53) && t.orderId !== "o-m5"));
  ok("the unreported 53 of the sale, and the third buy", half.length === 2 && half.some((x) => x.side === "SELL" && x.quantity === 53) && half.some((x) => x.side === "BUY" && x.quantity === 212), JSON.stringify(half));
}
{
  // Rows read back from the archive have no order id, only the reference.
  const archivedShape = mpReal.filter((t) => t.orderId !== "o-m5").map((t) => ({ ...t, orderId: undefined }));
  const p = prov(ORDERS, archivedShape);
  ok("matched by reference instead", p.length === 1 && p[0].quantity === 212, JSON.stringify(p));

  // Neither id nor reference (the mailer archives without one): each goes to the order sent just before it.
  const bare = mpReal.filter((t) => t.orderId !== "o-m5").map((t) => ({ ...t, orderId: undefined, orderRef: "" }));
  const q = prov(ORDERS, bare);
  ok("each to the order sent just before it; the newest order is what is left", q.length === 1 && q[0].executionId === "ord-o-m5" && q[0].quantity === 212, JSON.stringify(q));
  {
    // A sale that has rested since the day before fills last. With no names on
    // the rows, the earlier sales must not be taken for it.
    const resting = order("o-m6", "MP", "SELL", 212, 43.8, et(22, "03:00:00"), "nova-m6");
    const sold = mpReal.filter((t) => t.side === "SELL").map((t) => ({ ...t, orderId: undefined, orderRef: "" }));
    const rest = prov([...ORDERS.slice(0, 5), resting], sold);
    const sale = rest.filter((x) => x.side === "SELL");
    ok("the resting sale is the one still unreported, at its own price", sale.length === 1 && sale[0].executionId === "ord-o-m6" && sale[0].quantity === 212 && sale[0].price === 43.8, JSON.stringify(sale));
  }

  // An execution that names an order the list no longer has is not spent on another.
  const gone = [fill("MP", "BUY", 500, 40, 1, et(23, "03:00:00"), "o-gone", "auto-MP-0")];
  const g = prov(ORDERS, gone);
  ok("someone else's execution covers nobody", g.length === 5, `${g.length} rows`);

  // An execution that carries some other order's reference has an owner, and it is not here.
  const stranger = prov([ORDERS[4]], [fill("MP", "BUY", 212, 43.65, 1.06, et(23, "05:21:24"), undefined, "auto-MP-elsewhere")]);
  ok("another order's reference covers nobody", stranger.length === 1 && stranger[0].quantity === 212, JSON.stringify(stranger));

  // An order sent on an earlier day that has since filled is news all the same.
  const oldOrder = order("o-old", "MP", "SELL", 100, 44, et(22, "23:50:00"), "nova-old");
  const old = prov([oldOrder], []);
  ok("an order sent yesterday that has filled is shown", old.length === 1 && old[0].quantity === 100, JSON.stringify(old));
  ok("dated now, not on the day it was sent", old[0].time === NOW23 && dayKey(old[0].time) === D23);
  ok("gone once its execution is listed, by order id", prov([oldOrder], [fill("MP", "SELL", 100, 44, 0.5, et(23, "00:20:00"), "o-old", "nova-old")]).length === 0);
  ok("or by its reference", prov([oldOrder], [fill("MP", "SELL", 100, 44, 0.5, et(23, "00:20:00"), undefined, "nova-old")]).length === 0);
  ok("or by an execution with no name on it, made after the order was sent", prov([oldOrder], [fill("MP", "SELL", 100, 44, 0.5, et(23, "00:20:00"), undefined, "")]).length === 0);
  ok("but not by one made before it was sent", prov([oldOrder], [fill("MP", "SELL", 100, 44, 0.5, et(22, "09:00:00"), undefined, "")]).length === 1);
  {
    // The whole point: bought in the evening, the resting sale fills after midnight.
    const evening = fill("MP", "BUY", 100, 43, 0.5, et(22, "23:40:00"), "o-eve", "auto-MP-eve");
    const r = computeRealized([evening, ...prov([oldOrder], [evening])]);
    near("the sale closes the evening's purchase", r.leftovers.get("MP") ?? 0, 0);
    near("and its profit is today's", r.byDayKey.get(D23), 100 - 0.5);
  }
  {
    const two = prov([
      order("o-l1", "MP", "BUY", 10, 40, et(22, "21:00:00"), "a"),
      order("o-l2", "MP", "SELL", 10, 41, et(22, "21:05:00"), "b"),
      order("o-t", "MP", "BUY", 5, 42, et(23, "09:00:00"), "c"),
    ], []);
    ok("two late orders keep the order they were sent in", two.length === 3 && two[0].time < two[1].time && two[1].time === NOW23 && two[2].time === et(23, "09:00:00"), JSON.stringify(two.map((x) => x.time)));
  }
  ok("an order with no time is left alone", prov([order("o-nt", "MP", "BUY", 100, 40, 0, "x")], []).length === 0);
  ok("an order with no price is left alone", prov([order("o-np", "MP", "BUY", 100, 0, et(23, "10:00:00"), "x")], []).length === 0);
  const yesterdays = [fill("MP", "BUY", 212, 43.65, 1.06, et(22, "05:21:23"), undefined, "")];
  ok("yesterday's fills cover nothing today", prov([ORDERS[4]], yesterdays).length === 1);

  // A provisional row fed back in must not hide its own order.
  const first = prov([ORDERS[4]], []);
  ok("its own earlier output is not an execution", prov([ORDERS[4]], first).length === 1);

  // A part-filled order that is still working has traded what it has traded.
  const working = prov([order("o-w", "MP", "BUY", 80, 43.5, et(23, "10:00:00"), "auto-MP-9", "Working")], []);
  ok("a part-fill counts while the rest still works", working.length === 1 && working[0].quantity === 80);

  // Buys never cover sells — also when the purchase was made after the sale was sent.
  const cross = prov([order("o-s", "MP", "SELL", 100, 44, et(23, "10:00:00"), "nova-s")], [fill("MP", "BUY", 100, 44, 0, et(23, "10:00:30"), undefined, "")]);
  ok("a buy does not cover a sale", cross.length === 1 && cross[0].side === "SELL");
  const bothSides = prov(
    [order("o-b", "MP", "BUY", 100, 43, et(23, "10:00:00"), ""), order("o-s", "MP", "SELL", 100, 44, et(23, "10:05:00"), "")],
    [fill("MP", "BUY", 100, 43, 0.5, et(23, "10:06:00"), undefined, "")],
  );
  ok("an unnamed purchase goes to the buy order, not to the sale sent after it", bothSides.length === 1 && bothSides[0].executionId === "ord-o-s", JSON.stringify(bothSides));

  // The order id is on the execution for a reason: it settles the matter even
  // where the stock is not the order's (which the broker would never send).
  const wrongBook = prov([order("o-X", "MP", "BUY", 100, 43, et(23, "10:00:00"), "")], [fill("USAR", "BUY", 100, 6, 0.5, et(23, "10:00:05"), "o-X", "")]);
  ok("an execution in another stock covers nothing, whatever id it carries", wrongBook.length === 1 && wrongBook[0].quantity === 100, JSON.stringify(wrongBook));

  // Executions are stamped to the whole second, orders to the millisecond: a
  // fill in the same second as its order reads as "before" it.
  const sameSecond = prov(
    [order("o-ms", "MP", "BUY", 100, 40, et(23, "10:00:00") + 700, "")],
    [fill("MP", "BUY", 100, 40, 0.5, et(23, "10:00:00"), undefined, "")],
  );
  ok("an execution stamped to the second its order was sent in is that order's", sameSecond.length === 0, JSON.stringify(sameSecond));

  // Float dust: 1.1 - 1.0 - 0.1 is 8e-17, not nothing.
  const dust = prov([order("o-d", "MP", "BUY", 1.1, 44, et(23, "10:00:00"), "r")], [
    fill("MP", "BUY", 1.0, 44, 0, et(23, "10:00:01"), "o-d", "r"),
    fill("MP", "BUY", 0.1, 44, 0, et(23, "10:00:02"), "o-d", "r"),
  ]);
  ok("a rounding remainder is not a fill", dust.length === 0, JSON.stringify(dust));

  // The reference decides, not the order of arrival: the execution belongs to
  // the NEWER of two orders, so it is the older one that is still unreported.
  const two = [
    order("o-A", "MP", "BUY", 100, 40, et(23, "10:00:00"), "auto-MP-A"),
    order("o-B", "MP", "BUY", 100, 41, et(23, "10:05:00"), "auto-MP-B"),
  ];
  const byRef = prov(two, [fill("MP", "BUY", 100, 41, 0.5, et(23, "10:05:01"), undefined, "auto-MP-B")]);
  ok("the execution goes to the order whose reference it carries", byRef.length === 1 && byRef[0].executionId === "ord-o-A", JSON.stringify(byRef));
  // And the other way about, where "the order sent last" would be the wrong guess:
  // the older order rested and is the one that traded, after the newer was sent.
  const byRefOld = prov(two, [fill("MP", "BUY", 100, 40, 0.5, et(23, "10:06:00"), undefined, "auto-MP-A")]);
  ok("carrying the older order's reference, it is the older order's", byRefOld.length === 1 && byRefOld[0].executionId === "ord-o-B", JSON.stringify(byRefOld));
  const byIdOld = prov(two, [fill("MP", "BUY", 100, 40, 0.5, et(23, "10:06:00"), "o-A", "")]);
  ok("naming the older order by id, it is the older order's", byIdOld.length === 1 && byIdOld[0].executionId === "ord-o-B", JSON.stringify(byIdOld));
  {
    // A reference is looked for among the orders of that stock and side only:
    // the same tag on a sale says nothing about a purchase.
    const tagged = [
      order("o-A1", "MP", "BUY", 100, 40, et(23, "10:00:00"), "x"),
      order("o-S", "MP", "SELL", 100, 41, et(23, "10:01:00"), "x"),
      order("o-A2", "MP", "BUY", 100, 40.5, et(23, "10:05:00"), "y"),
    ];
    const t = prov(tagged, [fill("MP", "BUY", 100, 40, 0.5, et(23, "10:06:00"), undefined, "x")]);
    ok("a tag shared with a sale still finds its one purchase", t.length === 2 && t.some((x) => x.executionId === "ord-o-A2") && t.some((x) => x.executionId === "ord-o-S"), JSON.stringify(t.map((x) => x.executionId)));
  }

  // A reference two orders share says nothing about which: share it out instead.
  const shared = [
    order("o-A", "MP", "BUY", 100, 40, et(23, "10:00:00"), "dup"),
    order("o-B", "MP", "BUY", 100, 41, et(23, "10:05:00"), "dup"),
  ];
  const sh = prov(shared, [fill("MP", "BUY", 150, 40.5, 0.5, et(23, "10:05:01"), undefined, "dup")]);
  ok("150 reported against two orders of 100: the newer is covered first, 50 of the older left", sh.length === 1 && sh[0].executionId === "ord-o-A" && sh[0].quantity === 50, JSON.stringify(sh));

  // The price a fill is shown at is what it filled at, not the limit it was given.
  const lim = prov([{ ...order("o-L", "MP", "BUY", 100, 43.65, et(23, "10:00:00"), "x"), price: 44 }], []);
  ok("filled at 43.65 on a 44 limit: 43.65", lim.length === 1 && lim[0].price === 43.65 && lim[0].netAmount === 4365);
  const noAvg = prov([{ ...order("o-L", "MP", "BUY", 100, 0, et(23, "10:00:00"), "x"), price: 44 }], []);
  ok("no fill price reported: the order's own", noAvg.length === 1 && noAvg[0].price === 44);
}

// ------------------------------------------------- 6. reading a table to the end

section("6. The archive is read to its last row");
{
  const table = Array.from({ length: 2300 }, (_, i) => ({ execution_id: `e${i}` }));
  const server = (cap, withTotal = true) => {
    const calls = [];
    const page = async (from, to) => {
      calls.push([from, to]);
      return { rows: table.slice(from, Math.min(to + 1, from + cap)), total: withTotal ? table.length : null };
    };
    return { page, calls };
  };

  const a = server(1000);
  const all = await readAllRows(a.page);
  ok("2,300 rows through a 1,000-row limit", all.length === 2300 && a.calls.length === 3, `${all.length} rows, ${a.calls.length} calls`);
  ok("in order, none twice", all[0].execution_id === "e0" && all[2299].execution_id === "e2299" && new Set(all.map((r) => r.execution_id)).size === 2300);

  const b = server(500);
  ok("a limit smaller than the page asked for", (await readAllRows(b.page)).length === 2300 && b.calls.length === 5);

  const c = server(1000, false);
  ok("no total given: stop at the short page", (await readAllRows(c.page)).length === 2300 && c.calls.length === 3);

  const small = { page: async () => ({ rows: table.slice(0, 7), total: 7 }) };
  ok("a small table is one request", (await readAllRows(small.page)).length === 7);
  ok("an empty table is one request", (await readAllRows(async () => ({ rows: [], total: 0 }))).length === 0);

  // A row written between two pages pushes the rest down by one.
  let n = 0;
  const shifting = async (from, to) => {
    n += 1;
    const now = n === 1 ? table : [{ execution_id: "new" }, ...table];
    return { rows: now.slice(from, to + 1), total: now.length };
  };
  const s = await readAllRows(shifting);
  ok("the row that came round again is counted once", new Set(s.map((r) => r.execution_id)).size === s.length && s.length === 2300, `${s.length} rows`);

  let calls = 0;
  const endless = async () => {
    calls += 1;
    return { rows: [{ execution_id: `z${calls}` }], total: 1e9 };
  };
  await readAllRows(endless, 1000, 5);
  ok("a table that never ends is given up on", calls === 5);

  await readAllRows(async () => { throw new Error("no such table"); }).then(
    () => ok("a failed read is a failure", false),
    (e) => ok("a failed read is a failure", e.message === "no such table"),
  );
}

// ------------------------------------------------- 7. the whole path

section("7. Archive, live answer and order list together");
{
  // The archive as it stood on 23 Dec: IBKR's own rows (with the references
  // the web saved), yesterday's included, plus what the mailer added.
  const archiveRows = [
    ...[...DEC22, ...DEC23.slice(0, 9)].map((t) => ({ execution_id: t.executionId, broker: "ibkr", t: { ...t, orderId: undefined } })),
    { execution_id: "etrade:211", broker: "etrade", t: fill("NUAI", "BUY", 5000, 1.0, 0, et(23, "04:00:00"), undefined, "") },
    { execution_id: "etrade:212", broker: "etrade", t: fill("NUAI", "SELL", 5000, 1.7, 0, et(23, "07:00:00"), undefined, "") },
  ];
  const archived = archiveRows.filter((row) => keepArchivedRow(row, "ibkr")).map((row) => row.t);
  // IBKR has reported everything except the last buy and the last sale.
  const live = DEC23.filter((t) => t.orderId !== "o-m5");
  const merged = mergeHistory(archived, live);
  ok("each execution once", merged.length === DEC22.length + live.length, `${merged.length} rows`);
  const orders = [...ORDERS.slice(0, 5), order("o-m6", "MP", "SELL", 212, 43.8, et(23, "08:51:41"), "nova-m6")];
  const p = provisionalFills(orders, merged, NOW23, dayKey);
  ok("the two unreported fills, and only those", p.length === 2 && p.every((x) => x.quantity === 212), JSON.stringify(p));
  const r = computeRealized([...p, ...merged]);
  ok("flat at the end, as the account is", [...r.leftovers.values()].every((q) => q === 0));
  // Until IBKR reports them, the last round trip has no commission: 2.31 high.
  near("the day, with the last trip's costs still to come", r.byDayKey.get(D23), 366.34 + 2.31);
  near("yesterday untouched", r.byDayKey.get(D22), 203.42);
  // And once IBKR has reported them.
  const settled = computeRealized(mergeHistory(archived, [...DEC23, LAST_SALE]));
  near("settled: IBKR's figure", settled.byDayKey.get(D23), 366.34);
  ok("no E*TRADE name in IBKR's book", !settled.symbols.some((s) => s.symbol === "NUAI"));
}

// ------------------------------------------------- 8. a part fill's fees

section("8. An order that ended short owes fees on what traded");
{
  // E*TRADE, 23 Dec 2026, order 199: 7,789 USAR offered at 6.00, 2,761 sold,
  // the rest cancelled. The order carries the fee for all 7,789.
  near("order 199: 0.9627 carried, 0.3413 owed", feesForFilled(0.9627, 2761, 7789), 0.3413, 0.00005);
  near("  which is the 20.60 per million every full sale pays", (feesForFilled(0.9627, 2761, 7789) / (2761 * 6)) * 1e6, 20.6, 0.01);
  near("order 10: 300 of 589 SH", feesForFilled(0.413, 300, 589), 0.2104, 0.00005);
  ok("a full fill owes all of it", feesForFilled(0.32, 100, 100) === 0.32);
  ok("more filled than asked for is still one fee", feesForFilled(0.32, 120, 100) === 0.32);
  ok("nothing filled, nothing owed", feesForFilled(0.32, 0, 100) === 0);
  ok("no ordered quantity to share by: the fee as given", feesForFilled(0.32, 50, 0) === 0.32 && feesForFilled(0.32, 50, undefined) === 0.32);
  ok("no fee is no fee", feesForFilled(0, 50, 100) === 0 && feesForFilled(undefined, 50, 100) === 0 && feesForFilled(Number.NaN, 50, 100) === 0);
  ok("a fee is never negative", feesForFilled(-1, 50, 100) === 0);
}

// ------------------------------------------------- 9. one desk, summed up

section("9. A desk's figures, and whether its own positions bear them out");
{
  // 14:04 UTC on 23 Dec: 212 MP still open at IBKR, and IBKR says so.
  const open = summarizeDesk([...DEC22, ...DEC23], [{ symbol: "MP", quantity: 212 }], D23);
  near("today is the day's realized", open.today, 336.85);
  near("the total is both days", open.realized.total, 336.85 + 203.42);
  ok("the history starts with its first fill", open.firstMs === et(22, "02:31:49"));
  ok("walk and broker agree: nothing flagged", open.mismatched.length === 0, open.mismatched.join());
  // The same fills against a broker that says it is flat: the walk cannot be right.
  const flat = summarizeDesk([...DEC22, ...DEC23], [], D23);
  ok("212 MP the broker does not hold are flagged", flat.mismatched.join() === "MP", flat.mismatched.join());
  // The other way round: the broker holds something the fills never bought.
  const extra = summarizeDesk([...DEC22, ...DEC23, LAST_SALE], [{ symbol: "NVDA", quantity: -200 }], D23);
  ok("a holding with no fills behind it is flagged", extra.mismatched.join() === "NVDA", extra.mismatched.join());
  // A wrong size is as wrong as a missing position.
  const size = summarizeDesk([...DEC22, ...DEC23], [{ symbol: "MP", quantity: 213 }], D23);
  ok("one share out is flagged", size.mismatched.join() === "MP", size.mismatched.join());
  const sign = summarizeDesk([...DEC22, ...DEC23], [{ symbol: "MP", quantity: -212 }], D23);
  ok("long against short is flagged", sign.mismatched.join() === "MP", sign.mismatched.join());
  // Positions that could not be read cannot contradict anything.
  const unread = summarizeDesk([...DEC22, ...DEC23], null, D23);
  ok("no positions to check against: nothing flagged", unread.mismatched.length === 0);
  near("  and the figures are still worked out", unread.today, 336.85);
  // A day with nothing closed is zero, not missing; an empty history has no start.
  near("a day with no fills reads zero", summarizeDesk([...DEC22], [], D23).today, 0);
  const none = summarizeDesk([], [], D23);
  ok("no fills: no start, no total, nothing flagged", none.firstMs === null && none.realized.total === 0 && none.today === 0 && none.mismatched.length === 0);
  ok("a fill with no time is not the start of the history", summarizeDesk([{ ...DEC22[0], time: 0 }, DEC22[1]], null, D22).firstMs === DEC22[1].time);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
