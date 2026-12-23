// The parts of the trade history that are plain arithmetic over rows: which
// desk an archived row belongs to, how the archive and a broker's live answer
// are put together, and which filled orders are not yet covered by a reported
// execution. Kept apart from trade-store.ts so they can be run and tested
// without a database or a broker behind them (scripts/test-pnl.mjs).
//
// Type-only imports, deliberately: this file must load in plain node.

import type { Trade } from "./api/broker";
import type { BrokerId } from "./broker";

/** A row of a trade archive table, as far as this file cares. */
export interface ArchiveRowLike {
  execution_id?: unknown;
  /** Present once the mailer has added it (see nova-mailer.cjs, ensureSchema). */
  broker?: unknown;
}

/**
 * Does this archived row belong in `desk`'s history?
 *
 * It used to be enough to read the whole table: ibkr_trades held IBKR's
 * executions and nothing else. Since 23 Dec 2026 the mailer writes BOTH desks
 * into it, told apart by a `broker` column, so that its statements can count
 * E*TRADE too — and this page went on reading every row as IBKR's. That
 * same day the mailer recorded thirty E*TRADE fills. Walked as IBKR's, they
 * take IBKR's realized for the day from a true +391.68 to +4,157.18, and
 * because E*TRADE's own book is then added on top, the same +3,765.50 is in
 * the day's total twice. Worse than a wrong sum: the two books are walked as
 * one, so an E*TRADE sale can close an IBKR purchase of the same name.
 *
 * Two markers, the id and the column, because either can be missing or
 * wrong. The column does not exist on a table the mailer has never touched (a
 * second instance archives elsewhere); a row written while the column could
 * not be added carries only its id; and the column was added with a default
 * of 'ibkr', which labels every row already in the table as IBKR's whatever
 * it was. So the id is believed first.
 *
 * E*TRADE's desk takes "etord-<orderId>" rows and nothing else. That is the
 * only shape this app has for an E*TRADE fill: one filled order from the
 * order book, with the time it executed and what it cost. The mailer's
 * rendering of the same order ("etrade:<orderId>": the time it was PLACED, no
 * fees) would count every order a second time, and so would anything left
 * over from when fills were read off the transactions feed.
 */
export function keepArchivedRow(row: ArchiveRowLike, desk: BrokerId): boolean {
  const id = String(row.execution_id ?? "");
  if (/^etord-/i.test(id)) return desk === "etrade";
  if (desk === "etrade") return false;
  if (/^etrade:/i.test(id)) return false;
  const said = typeof row.broker === "string" ? row.broker.trim().toLowerCase() : "";
  return said ? said === desk : true;
}

/**
 * The archive and the broker's live answer as one list, newest first.
 *
 * Where both hold a row, the LIVE one stands. The archive is written once and
 * never updated, and a row is not always final when it is first seen: an
 * E*TRADE "execution" here is an order, and an order caught while it was still
 * filling is archived with the quantity filled so far. With the archive
 * winning, that part-fill would stand for good — the rest of the order never
 * counted, the position never closed. The archive is for what the broker no
 * longer returns, not for overruling what it does.
 */
export function mergeHistory(archived: Trade[], live: Trade[]): Trade[] {
  const fresh = new Set(live.map((t) => t.executionId));
  return [...live, ...archived.filter((t) => !fresh.has(t.executionId))].sort((a, b) => b.time - a.time);
}

/**
 * Read a table to the end, a page at a time.
 *
 * `page(from, to)` returns the rows in that range and, if it knows it, how
 * many rows there are in all. The database decides how many rows one request
 * may return (a thousand, here) whatever the request asks for, so the offset
 * moves on by what actually came back, not by what was asked for.
 *
 * Rows are de-duplicated by execution id: a row written while the pages are
 * being read shifts everything after it down by one, and the last row of one
 * page comes round again as the first of the next.
 */
export async function readAllRows<T extends ArchiveRowLike>(
  page: (from: number, to: number) => Promise<{ rows: T[]; total: number | null }>,
  pageSize = 1000,
  maxPages = 50,
): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let offset = 0;
  for (let i = 0; i < maxPages; i++) {
    const { rows, total } = await page(offset, offset + pageSize - 1);
    for (const r of rows) {
      const id = String(r.execution_id ?? "");
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(r);
    }
    offset += rows.length;
    if (!rows.length) break;
    // Without a total, a short page is the only sign of the end there is.
    if (total === null ? rows.length < pageSize : offset >= total) break;
  }
  return out;
}

/** An order as the provisional layer needs it. */
export interface FilledOrderLike {
  orderId: string | number;
  symbol: string;
  side: string;
  /** Quantity filled so far. */
  filled: number;
  avgPrice?: number;
  price?: number;
  /** When the broker last touched it. 0 when it did not say. */
  timeMs: number;
  /** The reference this app (or the auto-trader) put on the order, if any. */
  orderRef?: string;
}

/**
 * Filled orders the broker has not yet reported as executions, as provisional
 * fills — so a trade shows within seconds instead of minutes.
 *
 * `real` is every execution already known for this desk (archive and live).
 * Each order is reduced by the executions that belong to IT, and a provisional
 * row is made for whatever is left.
 *
 * "Belong to it" is the point. This used to subtract every execution of the
 * symbol and side that day from EACH order. With one order a day in a name
 * that is the same thing; the auto-trader goes back into the same name several
 * times a morning. 23 Dec 2026 had three MP buys — 218, 213 and 212 shares.
 * By that rule, once the first two are reported the third comes to
 * "212 − 431", less than nothing, and is left out until IBKR reports it too:
 * the walk ends flat in a name the account holds 212 shares of.
 *
 * So an execution is given to an order in three steps, most certain first:
 * by the broker's order id when the execution carries one (live rows do), by
 * the order reference when exactly one of the day's orders in that name and
 * side has it, and only what is left is shared out, oldest order first.
 */
export function provisionalFills(
  orders: FilledOrderLike[],
  real: Trade[],
  today: string,
  dayOf: (t: number) => string,
): Trade[] {
  // STRICT: only orders with a REAL timestamp, and only TODAY's. (A missing
  // timestamp used to default to "now", which dodged the dedup window and
  // duplicated old trades in the day's numbers.)
  const cand = orders
    .map((o) => ({
      o,
      id: String(o.orderId),
      t: Number(o.timeMs) || 0,
      px: Number(o.avgPrice) > 0 ? Number(o.avgPrice) : Number(o.price) || 0,
      left: Number(o.filled) || 0,
    }))
    .filter((c) => c.left > 0 && c.t > 0 && dayOf(c.t) === today && c.px > 0 && (c.o.side === "BUY" || c.o.side === "SELL"))
    .sort((a, b) => a.t - b.t);
  if (!cand.length) return [];

  const book = (symbol: string, side: string) => `${symbol}|${side}`;
  const byId = new Map(cand.map((c) => [c.id, c]));
  const pool = new Map<string, number>(); // executions no order could be named for

  for (const r of real) {
    if (r.orderRef === "provisional" || !(r.quantity > 0) || dayOf(r.time) !== today) continue;
    const k = book(r.symbol, r.side);
    const named = r.orderId ? byId.get(String(r.orderId)) : undefined;
    if (r.orderId) {
      // It names its order. If that order is not in the list (the order list
      // is a snapshot and can be short), it still must not be spent on another.
      if (named && book(named.o.symbol, named.o.side) === k) named.left -= r.quantity;
      continue;
    }
    const sameRef = r.orderRef ? cand.filter((c) => c.o.orderRef === r.orderRef && book(c.o.symbol, c.o.side) === k) : [];
    if (sameRef.length === 1) sameRef[0].left -= r.quantity;
    else pool.set(k, (pool.get(k) ?? 0) + r.quantity);
  }

  const out: Trade[] = [];
  for (const c of cand) {
    const k = book(c.o.symbol, c.o.side);
    const spare = pool.get(k) ?? 0;
    if (c.left > 0 && spare > 0) {
      const used = Math.min(c.left, spare);
      c.left -= used;
      pool.set(k, spare - used);
    }
    // a hair of floating-point residue is not a fill
    if (!(c.left > 1e-6)) continue;
    out.push({
      executionId: `ord-${c.id}`,
      symbol: c.o.symbol,
      side: c.o.side as Trade["side"],
      quantity: c.left,
      price: c.px,
      time: c.t,
      // Not known until the execution itself arrives. The page says so.
      commission: 0,
      netAmount: c.px * c.left,
      orderRef: "provisional",
    });
  }
  return out;
}

/**
 * The part of an order's fees that belongs to what actually traded.
 *
 * E*TRADE's `estimatedFees` is worked out on the quantity ORDERED, and it
 * does not come down when the order ends short. 23 Dec 2026, order 199: 7,789
 * USAR offered at 6.00, 2,761 sold, the rest cancelled. The order carries
 * $0.9627, which is the fee on all 7,789; on the 2,761 that traded it is
 * $0.3413. Order 10 (589 SH offered, 300 sold, expired) is the same: $0.413
 * carried, $0.210 owed. Every fully filled sale in that book comes to the
 * same $20.60 per million, and these two do as well once the fee is shared
 * out by quantity.
 */
export function feesForFilled(fees: number, filled: number, ordered: number): number {
  if (!(fees > 0)) return 0;
  if (!(ordered > 0)) return fees;
  return fees * Math.min(1, Math.max(0, filled / ordered));
}
