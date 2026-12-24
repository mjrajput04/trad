// Checks for the arithmetic behind the Analysis and Combined pages.
//
//   node scripts/test-pnl.mjs          (Node 23.6 or newer: it reads the .ts files as they are)
//
// The fixture is a real morning — 22 and 23 Dec 2026 at IBKR, with the account
// details left out — because the figures to hit are IBKR's own: what the
// account itself reported as realized for PANW, MP and USAR that day. If this
// file agrees with the broker to the cent, so does the page.

import { clockET, computeRealized, dayKey, inWalkOrder, summarizeDesk } from "../src/lib/pnl.ts";
import {
  bookIsShort,
  COMMISSION_WAIT_MS,
  feesForFilled,
  fillsAreCurrent,
  fillsUnreadNote,
  fillsWithoutCost,
  keepArchivedRow,
  keptOrderList,
  mergeHistory,
  nothingRead,
  orderListCounts,
  orderListOnlyNote,
  orderListUnread,
  provisionalFills,
  READ_STALE_MS,
  readAllRows,
  readIsStale,
  readWholeArchive,
  readyToSave,
  savedFillsOffNote,
  standingBook,
  todayIsKnown,
} from "../src/lib/trade-merge.ts";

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
  const IB2 = "0000e0d5.6769a1b2.01.02";
  ok("a row labelled E*TRADE is not IBKR's whatever its id", !keep({ execution_id: IB2, broker: "etrade" }, "ibkr"));
  ok("the label is read loosely", !keep({ execution_id: IB2, broker: " ETrade " }, "ibkr") && keep({ execution_id: IB2, broker: " IBKR " }, "ibkr"));
  ok("a desk nobody has heard of is not IBKR either", !keep({ execution_id: IB2, broker: "schwab" }, "ibkr"));
  ok("an empty label says nothing", keep({ execution_id: IB2, broker: "" }, "ibkr") && keep({ execution_id: IB2, broker: null }, "ibkr"));
  // A bare number is E*TRADE's transaction id, left from the day both desks
  // wrote to one table. The column that came later calls it IBKR's.
  ok("a bare number is not an IBKR execution", !keep({ execution_id: "24345000012345" }, "ibkr"));
  ok("…whatever the column's default calls it", !keep({ execution_id: "24345000012345", broker: "ibkr" }, "ibkr") && !keep({ execution_id: "7", broker: " IBKR " }, "ibkr"));
  ok("…and it is not this app's E*TRADE fill either", !keep({ execution_id: "24345000012345", broker: "etrade" }, "etrade"));
  ok("an id with digits in it is still an id", keep({ execution_id: "12345.01" }, "ibkr") && keep({ execution_id: "a12345" }, "ibkr") && keep({ execution_id: "12345a" }, "ibkr"));
  ok("a row with no id at all goes by its label", keep({ broker: "ibkr" }, "ibkr") && keep({}, "ibkr") && !keep({ broker: "etrade" }, "ibkr"));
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

  // A saved zero has two meanings. Beside a charge on the same order it is
  // the zero IBKR listed; with no charge anywhere on the order it was saved
  // after IBKR had dropped the field, and is nobody's knowledge of anything.
  const savedLate = DEC22.map((t, i) => (i === 0 ? t : { ...t, commission: 0 }));
  const late = mergeHistory(savedLate, live22);
  ok(
    "saved a day late, at zero: those four fills go on saying their commission is unknown",
    late.filter((x) => x.commissionUnknown).length === 4 && late.find((x) => x.orderId === "o-p0").commissionUnknown === undefined,
    late.map((x) => `${x.orderId}:${x.commissionUnknown}`).join(),
  );
  near("…which is why they read 205.84", computeRealized(late).total, 205.84);
  // The 14 and the 20 were listed at 0.0 and saved so; the 6 beside them was charged.
  const only14and20 = DEC22.map((t, i) => (i === 1 || i === 3 ? { ...t, commission: 0, commissionUnknown: true } : t));
  ok("a saved zero beside a charge IBKR still lists on the same order is a zero", mergeHistory(DEC22, only14and20).every((x) => !x.commissionUnknown));
  ok("…and beside a charge that only the saved copy of that order's other fill has", m.filter((x) => x.orderId === "o-p1").every((x) => !x.commissionUnknown));
  ok(
    "a charge on some other order settles nothing",
    mergeHistory(savedLate, live22).filter((x) => x.orderId === "o-p1").every((x) => x.commissionUnknown === true),
  );
  ok(
    "a row that names no order has only its own saved copy to go by",
    mergeHistory([{ ...sale, commission: 0 }, DEC22[0]], [{ ...sale, orderId: undefined, commission: 0, commissionUnknown: true }, DEC22[0]]).find((x) => x.executionId === sale.executionId).commissionUnknown === true,
  );
  const noOrder = mergeHistory([sale], [{ ...sale, orderId: undefined, commission: 0, commissionUnknown: true }])[0];
  ok("…and a saved copy that was charged settles it", noOrder.commission === 1.42 && noOrder.commissionUnknown === undefined);
  // However a saved copy writes a cost, it is a cost.
  const minus = mergeHistory([{ ...sale, commission: -1.42 }], [{ ...sale, orderId: undefined, commission: 0, commissionUnknown: true }])[0];
  ok("a saved cost written as a negative number is still a cost", minus.commission === -1.42 && minus.commissionUnknown === undefined);
  const savedPair = (cost) => [
    { ...DEC22[1], commission: cost },
    { ...DEC22[3], commission: 0 },
  ];
  const unknownPair = [DEC22[1], DEC22[3]].map((t) => ({ ...t, commission: 0, commissionUnknown: true }));
  ok("…and it vouches for the zero beside it on the same order", mergeHistory(savedPair(-1), unknownPair).every((x) => !x.commissionUnknown));
  ok(
    "an order id of nothing is no order: its rows do not vouch for one another",
    mergeHistory(savedPair(1), unknownPair.map((t) => ({ ...t, orderId: "" }))).filter((x) => x.commissionUnknown).length === 1,
  );

  // What the page is told, so that it can say so.
  const noon = et(23, "12:00:00");
  ok("the fills counted without their cost are named", fillsWithoutCost(late, noon).length === 4 && fillsWithoutCost(late, noon).every((x) => x.commission === 0));
  ok("none, when the saved copies answer", fillsWithoutCost(m, noon).length === 0);
  const young = { ...sale, time: noon - 60_000, commission: 0, commissionUnknown: true };
  ok("a fill in its first minutes is not one: its commission is on its way", fillsWithoutCost([young, DEC22[0]], noon).length === 0);
  ok("…ten minutes on, it is", fillsWithoutCost([{ ...young, time: noon - COMMISSION_WAIT_MS }, DEC22[0]], noon).length === 1);
  // Free is something only a fill whose cost is known can say.
  const listedFree = { ...DEC22[0], commission: 0 };
  ok(
    "on a desk that is never charged, a fill without a commission is just a fill",
    fillsWithoutCost([listedFree, ...live22.slice(1)], noon).length === 0 && fillsWithoutCost(live22, noon).length === 4,
  );
  ok("where no fill's cost is known at all, nothing says the desk is free: they are named", fillsWithoutCost(live22.slice(1), noon).length === 4);
  ok(
    "one listed zero beside a listed charge: the desk is charged, and the four are named",
    fillsWithoutCost([{ ...DEC23[0], commission: 0 }, ...live22], noon).length === 4,
  );
  ok(
    "a fill known from the order list alone does not say so either",
    fillsWithoutCost([{ ...listedFree, orderRef: "provisional" }, ...live22.slice(1)], noon).length === 4,
  );
  ok(
    "a desk whose costs are written as negative numbers is a desk that is charged",
    fillsWithoutCost([{ ...DEC22[0], commission: -1 }, ...live22.slice(1)], noon).length === 4,
  );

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
  // …even one that traded after the newest order here was sent, in its stock and on its side.
  const goneLate = prov(ORDERS, [fill("MP", "BUY", 212, 43.65, 1, et(23, "05:21:30"), "o-gone", "")]);
  ok("an execution naming an order that is not listed is not spent on a listed one", goneLate.length === 5, `${goneLate.length} rows`);
  // What a cancelled order filled before it was cancelled did trade.
  const cancelled = prov([order("o-c", "MP", "SELL", 40, 43.9, et(23, "09:40:00"), "nova-c", "Canceled")], []);
  ok("a cancelled order's part fill counts", cancelled.length === 1 && cancelled[0].quantity === 40 && cancelled[0].price === 43.9, JSON.stringify(cancelled));
  // An execution that names nobody is only guessed to an order it could have come from.
  const early = prov([order("o-e", "MP", "BUY", 100, 40, et(23, "10:00:00"), "")], [fill("MP", "BUY", 100, 40, 0.5, et(23, "09:59:30"), undefined, "")]);
  ok("an unnamed execution half a minute older than the order is not its fill", early.length === 1 && early[0].quantity === 100, JSON.stringify(early));
  const justBefore = prov([order("o-e", "MP", "BUY", 100, 40, et(23, "10:00:00"), "")], [fill("MP", "BUY", 100, 40, 0.5, et(23, "09:59:57"), undefined, "")]);
  ok("…one stamped three seconds before it is (executions are stamped to the second)", justBefore.length === 0, JSON.stringify(justBefore));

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
  // …and then the rest of a part-reported order is not worked back from it: a limit is not an average.
  const noAvgPart = prov(
    [{ ...order("o-q", "MP", "SELL", 100, 0, et(23, "10:00:00"), "nova-q"), price: 44 }],
    [fill("MP", "SELL", 50, 43.65, 0.5, et(23, "10:00:05"), "o-q", "nova-q")],
  );
  ok(
    "no fill price on a part-reported order: the rest stands at the order's own price, not above it",
    noAvgPart.length === 1 && noAvgPart[0].quantity === 50 && noAvgPart[0].price === 44 && noAvgPart[0].netAmount === 2200,
    JSON.stringify(noAvgPart),
  );

  // What is left of a part-reported order traded at whatever makes the order's
  // average come out — not at the average.
  const oR = [order("o-R", "ZZZ", "SELL", 200, 10.25, et(23, "10:00:00"), "nova-r")];
  const half = prov(oR, [fill("ZZZ", "SELL", 100, 10.0, 1, et(23, "10:00:05"), "o-R", "nova-r")]);
  ok(
    "100 of 200 reported at 10.00, the order averaging 10.25: the rest is 100 at 10.50",
    half.length === 1 && half[0].quantity === 100 && Math.abs(half[0].price - 10.5) < 1e-9 && Math.abs(half[0].netAmount - 1050) < 1e-6,
    JSON.stringify(half),
  );
  const halfRef = prov(oR, [fill("ZZZ", "SELL", 100, 10.0, 1, et(23, "10:00:05"), undefined, "nova-r")]);
  ok("…the same when the execution names its order by reference", halfRef.length === 1 && Math.abs(halfRef[0].price - 10.5) < 1e-9, JSON.stringify(halfRef));
  // PANW, 23 Dec: 2 at 492.45 reported, 1 and 37 at 492.49 still to come; the order says 492.488.
  const panw = prov([order("o-a1", "PANW", "BUY", 40, 492.488, et(23, "00:45:30"), "nova-a1")], DEC23.filter((t) => t.orderId === "o-a1").slice(0, 1));
  ok("PANW with its first execution reported: 38 left", panw.length === 1 && panw[0].quantity === 38);
  near("  at 492.49, not at the order's 492.488", panw[0].price, 492.49, 1e-6);
  near("  which is the $18,714.62 they cost", panw[0].netAmount, 18714.62, 0.005);
  const guessed = prov(oR, [fill("ZZZ", "SELL", 100, 10.0, 1, et(23, "10:00:05"), undefined, undefined)]);
  ok("an execution given to the order on a guess does not price the rest", guessed.length === 1 && guessed[0].quantity === 100 && guessed[0].price === 10.25, JSON.stringify(guessed));
  const wild = prov(oR, [fill("ZZZ", "SELL", 100, 5.0, 1, et(23, "10:00:05"), "o-R", "nova-r")]);
  ok("a rest that could not have traded beside the order's average stays at the average", wild.length === 1 && wild[0].price === 10.25 && wild[0].netAmount === 1025, JSON.stringify(wild));
  const edge = prov(oR, [fill("ZZZ", "SELL", 100, 8.5, 1, et(23, "10:00:05"), "o-R", "nova-r")]);
  ok("…and one just inside a fifth of it is taken", edge.length === 1 && Math.abs(edge[0].price - 12.0) < 1e-9, JSON.stringify(edge));
  const mixed = prov([order("o-R", "ZZZ", "SELL", 1000, 10.0, et(23, "10:00:00"), "nova-r")], [
    fill("ZZZ", "SELL", 100, 9.0, 1, et(23, "10:00:05"), "o-R", "nova-r"),
    fill("ZZZ", "SELL", 50, 10.0, 1, et(23, "10:00:06"), undefined, undefined),
  ]);
  ok(
    "one execution known to be the order's and one given to it on a guess: the rest stays at the average",
    mixed.length === 1 && mixed[0].quantity === 850 && mixed[0].price === 10.0,
    JSON.stringify(mixed),
  );
  const none = prov(oR, []);
  ok("nothing reported: the order's average", none.length === 1 && none[0].price === 10.25 && none[0].netAmount === 2050);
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

  // ---- the whole table, or an error: never the newest thousand passed off as all
  const noTableErr = Object.assign(new Error("no such table"), { code: "PGRST205" });
  const missing = (e) => e?.code === "PGRST205";
  /** A paged reader whose page starting at `from` fails the given number of times first. */
  const flaky = (failures, cap = 1000) => {
    const calls = [];
    const left = new Map(failures);
    const page = async (from, to) => {
      calls.push(from);
      const n = left.get(from) ?? 0;
      if (n > 0) {
        left.set(from, n - 1);
        throw new Error("timeout");
      }
      return { rows: table.slice(from, Math.min(to + 1, from + cap)), total: table.length };
    };
    return { page, calls };
  };
  /** The plain read: the database cuts it at its own limit whatever is asked, and may say how many rows there are. */
  const plain = (rows, cut = 1000, counted = true) => {
    const asked = [];
    return { asked, read: async (limit) => (asked.push(limit), { rows: rows.slice(0, Math.min(limit, cut)), total: counted ? rows.length : null }) };
  };

  const f1 = flaky([[1000, 1]]);
  const p1 = plain(table);
  const w1 = await readWholeArchive(f1.page, p1.read, missing);
  ok("a page that fails once is asked for again: every row, and no plain read", w1.length === 2300 && p1.asked.length === 0 && f1.calls.join() === "0,1000,1000,2000", f1.calls.join());

  const f2 = flaky([[1000, 2]]);
  const p2 = plain(table);
  await readWholeArchive(f2.page, p2.read, missing).then(
    (rows) => ok("a page that fails twice and a plain read that comes back full: an error, not 1,000 rows", false, `${rows.length} rows`),
    (e) => ok("a page that fails twice and a plain read that comes back full: an error, not 1,000 rows", e.message === "timeout" && p2.asked.join() === "1000", `${e.message} / ${p2.asked.join()}`),
  );

  const p3 = plain(table.slice(0, 400));
  const w3 = await readWholeArchive(flaky([[0, 2]]).page, p3.read, missing);
  ok("the paged read refused, the plain read gives every row the table has: that is the whole table", w3.length === 400 && p3.asked.length === 1);

  // The database says how many rows there are: all of them, or an error.
  const p3b = plain(table.slice(0, 400), 100);
  await readWholeArchive(flaky([[0, 2]]).page, p3b.read, missing).then(
    (rows) => ok("a database that cuts at a hundred: 100 of 400 rows is not the table", false, `${rows.length} rows`),
    (e) => ok("a database that cuts at a hundred: 100 of 400 rows is not the table", e.message === "timeout"),
  );
  const p3c = plain(table.slice(0, 1000));
  ok("a thousand rows of a thousand is all of them", (await readWholeArchive(flaky([[0, 2]]).page, p3c.read, missing)).length === 1000);

  // It does not say: fewer than a full page, or an error.
  const p4 = plain(table.slice(0, 1000), 1000, false);
  await readWholeArchive(flaky([[0, 2]]).page, p4.read, missing).then(
    () => ok("with no count, exactly a thousand rows is not known to be all", false),
    (e) => ok("with no count, exactly a thousand rows is not known to be all", e.message === "timeout"),
  );
  const p4b = plain(table.slice(0, 999), 1000, false);
  ok("…and 999 is", (await readWholeArchive(flaky([[0, 2]]).page, p4b.read, missing)).length === 999);

  let asks = 0;
  const p5 = plain(table);
  await readWholeArchive(async () => { asks += 1; throw noTableErr; }, p5.read, missing).then(
    () => ok("a table that is not there is asked for once, and not by the plain read", false),
    (e) => ok("a table that is not there is asked for once, and not by the plain read", e === noTableErr && asks === 1 && p5.asked.length === 0, `${asks} asks, ${p5.asked.length} plain`),
  );

  await readWholeArchive(flaky([[0, 2]]).page, async () => { throw new Error("plain read failed"); }, missing).then(
    () => ok("both reads failing is a failure", false),
    (e) => ok("both reads failing is a failure", e.message === "plain read failed"),
  );

  const fine = flaky([]);
  const p6 = plain(table);
  ok("a read with nothing wrong is the paged read alone", (await readWholeArchive(fine.page, p6.read, missing)).length === 2300 && fine.calls.join() === "0,1000,2000" && p6.asked.length === 0);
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

// ------------------------------------------------- 8b. the two-year order book

section("8b. The two-year order book is not taken on trust");
{
  const o = (orderId, daysAgo) => ({ orderId: String(orderId), timeMs: NOW23 - daysAgo * 86_400_000 });
  const whole = [o(1, 35), o(2, 20), o(3, 2)];
  const grown = [...whole, o(4, 0)];
  ok("the first answer is the book", standingBook(null, whole)?.orders === whole && standingBook(null, whole)?.fresh === true);
  ok("a later answer replaces it", standingBook(whole, grown)?.orders === grown && standingBook(whole, grown)?.fresh === true);
  ok("a failed read leaves the kept book standing, to be asked for again", standingBook(whole, null)?.orders === whole && standingBook(whole, null)?.fresh === false);
  ok("an empty answer does not empty a book that had orders", standingBook(whole, [])?.orders === whole && standingBook(whole, [])?.fresh === false);
  ok("an account with no orders has an empty book", standingBook(null, [])?.orders.length === 0 && standingBook(null, [])?.fresh === true);
  ok("…and goes on having one", standingBook([], [])?.fresh === true && standingBook([], whole)?.orders === whole);
  ok("nothing kept and nothing read: nothing to stand on", standingBook(null, null) === null);
  ok("an empty book kept and a failed read: the empty book stands", standingBook([], null)?.orders.length === 0 && standingBook([], null)?.fresh === false);

  // IBKR's order list, kept for the fills it shows first: what may stand in for a failed read.
  const keptAt = { at: 1_000_000, account: "U1", rows: whole };
  const emptyKept = { ...keptAt, rows: [] };
  ok("a kept list with orders stands in, for this account and for a while", keptOrderList(keptAt, "U1", 1_000_000 + 119_999, 120_000) === whole);
  ok("…a list of one order as well", keptOrderList({ ...keptAt, rows: [whole[0]] }, "U1", 1_000_001, 120_000)?.length === 1);
  ok("…not once it is as old as it may get", keptOrderList(keptAt, "U1", 1_000_000 + 120_000, 120_000) === null);
  ok("…and not for another account", keptOrderList(keptAt, "U2", 1_000_001, 120_000) === null);
  ok("an EMPTY kept list is nothing to stand on", keptOrderList(emptyKept, "U1", 1_000_001, 120_000) === null);
  ok("…so a failed read after 'no orders' is a failed read", standingBook(keptOrderList(emptyKept, "U1", 1_000_001, 120_000), null) === null);
  ok("…and 'no orders' again is still an answer", standingBook(keptOrderList(emptyKept, "U1", 1_000_001, 120_000), [])?.fresh === true);
  ok("nothing kept: nothing", keptOrderList(null, "U1", 1_000_001, 120_000) === null);

  const readAt = NOW23;
  ok("the plain read holds nothing the book lacks: not short", !bookIsShort(whole, [o(2, 20), o(3, 2)], readAt));
  ok("an order from weeks ago that the book lacks: the book stopped early", bookIsShort([o(3, 2)], [o(2, 20), o(3, 2)], readAt));
  ok("an empty book beside a month of orders is short", bookIsShort([], [o(2, 20)], readAt));
  ok("an order placed after the book was read is not the book's to hold", !bookIsShort(whole, [o(9, -0.01)], readAt));
  ok(
    "…nor one placed in its last moments",
    !bookIsShort(whole, [{ orderId: "9", timeMs: readAt - 30_000 }], readAt) && bookIsShort(whole, [{ orderId: "9", timeMs: readAt - 90_000 }], readAt),
  );
  ok(
    "how long 'its last moments' are is the caller's to say",
    !bookIsShort(whole, [{ orderId: "9", timeMs: readAt - 90_000 }], readAt, 600_000) && bookIsShort(whole, [{ orderId: "9", timeMs: readAt - 700_000 }], readAt, 600_000),
  );
  ok("an order with no time on it proves nothing", !bookIsShort(whole, [{ orderId: "9", timeMs: 0 }], readAt));
  ok("ids are the same id as a number or as text", !bookIsShort([{ orderId: 7, timeMs: readAt - 1e9 }], [{ orderId: "7", timeMs: readAt - 1e9 }], readAt));
  ok("an empty plain read says nothing against the book", !bookIsShort(whole, [], readAt));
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
  ok(
    "a holding with no fill behind it is named apart: no figure here includes it, so none is wrong",
    extra.mismatched.length === 0 && extra.untracked.join() === "NVDA",
    `${extra.mismatched.join()} / ${extra.untracked.join()}`,
  );
  const reheld = summarizeDesk([...DEC22], [{ symbol: "PANW", quantity: 10 }], D22);
  ok("a holding in a stock the walk has seen and ends flat on is a mismatch", reheld.mismatched.join() === "PANW" && reheld.untracked.length === 0);
  ok("a row for nothing held is not a holding", summarizeDesk([...DEC22], [{ symbol: "NVDA", quantity: 0 }], D22).untracked.length === 0);
  ok("what agrees is named in neither list", open.untracked.length === 0 && flat.untracked.length === 0);
  // A wrong size is as wrong as a missing position.
  const size = summarizeDesk([...DEC22, ...DEC23], [{ symbol: "MP", quantity: 213 }], D23);
  ok("one share out is flagged", size.mismatched.join() === "MP", size.mismatched.join());
  const sign = summarizeDesk([...DEC22, ...DEC23], [{ symbol: "MP", quantity: -212 }], D23);
  ok("long against short is flagged", sign.mismatched.join() === "MP", sign.mismatched.join());
  // Positions that could not be read cannot contradict anything.
  const unread = summarizeDesk([...DEC22, ...DEC23], null, D23);
  ok("no positions to check against: nothing flagged", unread.mismatched.length === 0 && unread.untracked.length === 0);
  near("  and the figures are still worked out", unread.today, 336.85);
  // A day with nothing closed is zero, not missing; an empty history has no start.
  near("a day with no fills reads zero", summarizeDesk([...DEC22], [], D23).today, 0);
  const none = summarizeDesk([], [], D23);
  ok("no fills: no start, no total, nothing flagged", none.firstMs === null && none.realized.total === 0 && none.today === 0 && none.mismatched.length === 0);
  ok("a fill with no time is not the start of the history", summarizeDesk([{ ...DEC22[0], time: 0 }, DEC22[1]], null, D22).firstMs === DEC22[1].time);
}

// ------------------------------------------------- 10. a desk whose fills could not be read

section("10. What is said about a desk whose list of fills could not be read");
{
  const say = (o = {}) =>
    fillsUnreadNote({ short: "IBKR", reason: "IBKR /iserver/account/trades?days=7 → 503.", unread: false, ordersOk: false, positionsRead: false, ...o });
  const all = say({ unread: true, ordersOk: true });
  ok("nothing to go on, the saved history included: nothing is counted, reconnect", all === "IBKR — IBKR /iserver/account/trades?days=7 → 503, and its saved history has nothing to stand in. Nothing from it is counted. Reconnect it and this page will add it in.", all);
  const held = say({ unread: true, ordersOk: true, positionsRead: true });
  ok("…but its open positions answered: those are counted, and it is said", held === "IBKR — IBKR /iserver/account/trades?days=7 → 503, and its saved history has nothing to stand in. None of its fills are counted; its open positions were read and are counted.", held);
  ok("…and the same when its order list did not answer, or was not asked", say({ unread: true, ordersOk: false, positionsRead: true }) === held);
  const plain = say();
  ok("no session, saved history only: what was traded since it was saved and what is open are not counted, reconnect", plain === "IBKR — IBKR /iserver/account/trades?days=7 → 503. Its saved history is counted; anything traded since it was last saved, and what is open, is not. Reconnect it and this page will add them in.", plain);
  const only = say({ ordersOk: true, positionsRead: true });
  ok("only the list of fills failed: the order list stands in, the positions were read", only.endsWith("its fills could not be read (IBKR /iserver/account/trades?days=7 → 503). The saved history and the order list stand in for them, and its open positions were read."), only);
  ok("…and nobody is told to reconnect a desk that is connected", !only.includes("Reconnect") && !held.includes("Reconnect") && !say({ positionsRead: true }).includes("Reconnect") && !say({ ordersOk: true }).includes("Reconnect"));
  const noList = say({ positionsRead: true });
  ok("fills and order list failed, positions read: it says what is missing", noList.endsWith("Only the saved history stands in for them, so anything traded since it was last saved is missing. Its open positions were read."), noList);
  const noPos = say({ ordersOk: true });
  ok("fills and positions failed, order list read: today's fills are in, what is open is not", noPos.includes("its fills and its open positions could not be read (") && noPos.endsWith("The saved history and the order list stand in for the fills; what is open is not counted."), noPos);
  ok("the reason's own full stop is not printed twice", [all, held, plain, only, noList, noPos].every((s) => !s.includes("..") && !s.includes(".)")));
  ok("…however many it ends with", !say({ reason: "timed out..." }).includes("..") && say({ reason: "timed out..." }).startsWith("IBKR — timed out. "));
  const bare = fillsUnreadNote({ short: "E*TRADE", reason: null, unread: false, ordersOk: false, positionsRead: false });
  ok("no reason given: no session", bare.startsWith("E*TRADE — no session. Its saved history is counted"), bare);

  // Unknown is not zero.
  const h = (o) => ({ liveOk: false, archiveOk: true, trades: [], ...o });
  ok("no session and no saved history: nothing read", nothingRead(h({ archiveOk: false, trades: DEC22 })));
  ok("no session and a saved history that answers with nothing: nothing read", nothingRead(h({})));
  ok("no session, but a saved history with fills in it: read", !nothingRead(h({ trades: DEC22 })));
  ok("a broker that answers with no fills has been read: an empty desk, not an unknown one", !nothingRead(h({ liveOk: true })) && !nothingRead(h({ liveOk: true, archiveOk: false })));
  // …and a desk that is called unread carries nothing into a total.
  ok("fills and saved history both unread: the order list's fills are not laid on", !orderListCounts({ liveOk: false, archiveOk: false }));
  ok(
    "either one read: they are",
    orderListCounts({ liveOk: true, archiveOk: false }) && orderListCounts({ liveOk: false, archiveOk: true }) && orderListCounts({ liveOk: true, archiveOk: true }),
  );
  ok(
    "so no desk is both called unread and holding fills from its order list",
    [false, true].every((liveOk) =>
      [false, true].every((archiveOk) => {
        const laid = orderListCounts({ liveOk, archiveOk }) ? DEC23 : [];
        return !(nothingRead({ liveOk, archiveOk, trades: laid }) && laid.length > 0);
      }),
    ),
  );
  ok("the broker answered: today is known, fills or none", todayIsKnown(h({ liveOk: true }), D23, dayKey));
  ok("no session and nothing of today in the saved history: today is not known", !todayIsKnown(h({ trades: DEC22 }), D23, dayKey));
  ok("…with some of today's fills saved, there is a figure", todayIsKnown(h({ trades: [...DEC22, DEC23[0]] }), D23, dayKey));
  ok("the order list answered: today is known", todayIsKnown(h({ ordersOk: true, trades: DEC22 }), D23, dayKey) && !todayIsKnown(h({ ordersOk: false, trades: DEC22 }), D23, dayKey));

  // Fills that stop where the saving stopped do not get the warning a desk with all its fills gets.
  ok("the broker's own list answered: the fills run up to now", fillsAreCurrent({ liveOk: true }) && fillsAreCurrent({ liveOk: true, ordersOk: false }));
  ok("only the order list answered: they still do", fillsAreCurrent({ liveOk: false, ordersOk: true }));
  ok("neither answered: they stop where the saving stopped", !fillsAreCurrent({ liveOk: false }) && !fillsAreCurrent({ liveOk: false, ordersOk: false }));
  const off1 = savedFillsOffNote("IBKR", ["MP"]);
  ok(
    "such a desk's saved fills do not end on what it holds: fills are missing, and the figure may be wrong as well as short",
    off1 === "IBKR's saved fills for MP do not end on what it holds: fills are missing from the saved history, so realized for that symbol may be wrong as well as short.",
    off1,
  );
  const off2 = savedFillsOffNote("E*TRADE", ["NUAI", "USAR"]);
  ok("…for several symbols", off2.startsWith("E*TRADE's saved fills for NUAI, USAR do not end on what it holds:") && off2.endsWith("so realized for those symbols may be wrong as well as short."), off2);

  // The fills were read, the order list was not: the newest fills may be missing.
  ok("fills read, order list not: said", orderListUnread({ liveOk: true, ordersOk: false }));
  ok("…not when the order list answered, and not for a desk that has none", !orderListUnread({ liveOk: true, ordersOk: true }) && !orderListUnread({ liveOk: true }));
  ok("…and with the fills unread as well, the other note carries it", !orderListUnread({ liveOk: false, ordersOk: false }));

  // Why a fill is known from the order list only decides what is said about it.
  const soon = orderListOnlyNote(1, true, "today's figure");
  ok(
    "not listed by the broker yet: it will be, within minutes",
    soon === "One of today's fills is known from the order list only — the broker has not reported its exact price, time and commission yet, so today's figure can change once it does, usually within a few minutes.",
    soon,
  );
  const soon3 = orderListOnlyNote(3, true, "today's realized");
  ok(
    "…several of them, and the figure under the page's own name",
    soon3 === "3 of today's fills are known from the order list only — the broker has not reported their exact price, time and commission yet, so today's realized can change once it does, usually within a few minutes.",
    soon3,
  );
  const unreadNote = orderListOnlyNote(3, false, "today's figure");
  ok(
    "the list of fills could not be read: the broker is not said to be behind",
    unreadNote === "3 of today's fills are known from the order list only — their exact price, time and commission could not be read, so today's figure can change once they are.",
    unreadNote,
  );
  const unread1 = orderListOnlyNote(1, false, "today's realized");
  ok(
    "…one of them",
    unread1 === "One of today's fills is known from the order list only — its exact price, time and commission could not be read, so today's realized can change once they are.",
    unread1,
  );

  // How old the figures on screen are.
  const T0 = et(23, "09:34:12");
  ok("when a read came in: New York time, to the second", clockET(T0) === "09:34:12", clockET(T0));
  ok("…midnight is 00, not 24", clockET(et(23, "00:00:05")) === "00:00:05", clockET(et(23, "00:00:05")));
  ok("…and the afternoon is not counted from noon again", clockET(et(23, "15:59:59")) === "15:59:59", clockET(et(23, "15:59:59")));
  ok("a read a minute and a half old is still the last read", !readIsStale(T0, T0 + READ_STALE_MS));
  ok("…a moment older and the page says so", readIsStale(T0, T0 + READ_STALE_MS + 1));
  ok("…which is six reads missed, not one slow one", READ_STALE_MS === 90_000);
  ok("no read yet is not an old read", !readIsStale(0, T0));
  ok("a clock a few seconds behind the read does not make it old", !readIsStale(T0, T0 - 4000));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
