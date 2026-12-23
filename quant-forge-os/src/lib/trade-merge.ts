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
 *
 * Those leftovers have a shape of their own: a bare number, E*TRADE's
 * transaction id. For one day in November both desks' rows went into
 * ibkr_trades under whatever id the broker gave, and the column that came
 * later calls every such row IBKR's. It is not: an IBKR execution id is
 * dotted hex ("0000e0d5.6767a8e2.01.01") and never a bare number.
 */
export function keepArchivedRow(row: ArchiveRowLike, desk: BrokerId): boolean {
  const id = String(row.execution_id ?? "");
  if (/^etord-/i.test(id)) return desk === "etrade";
  if (desk === "etrade") return false;
  if (/^etrade:/i.test(id)) return false;
  if (/^\d+$/.test(id)) return false;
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
 *
 * Which is exactly the case for one thing on a row the broker still returns:
 * its commission. IBKR stops listing it on executions of earlier days — the
 * field is simply gone — and a live row with no commission, standing over a
 * saved row that has one, made every such fill free: IBKR's 22 Dec read
 * +205.84 on the 23rd, against the +203.42 it had read the day before, and
 * each day's costs would have gone the same way a day later. So where the live
 * row does not say what it cost, the saved row does. A commission the broker
 * DOES list stands as before, a zero included.
 *
 * A saved row that says nothing is another matter, because a saved zero has
 * two meanings. IBKR charges an order on one or two of its executions and
 * lists the rest at "0.0": saved while listed, that zero is the truth. But a
 * fill first saved after IBKR had dropped the field is saved at zero as well
 * (the page was closed that day, the mailer missed it), and that zero is
 * nobody's knowledge of anything. They are told apart by the order: beside an
 * execution of the same order that was charged — by IBKR's own listing or by
 * its saved copy — a zero is a zero. With no charge anywhere on the order,
 * the row goes on saying its commission is unknown, so the page can say so
 * (fillsWithoutCost) rather than print a profit nothing was taken off.
 */
export function mergeHistory(archived: Trade[], live: Trade[]): Trade[] {
  const saved = new Map(archived.map((t) => [t.executionId, t]));
  const fresh = new Set(live.map((t) => t.executionId));
  const twinOf = (t: Trade) => (t.commissionUnknown ? saved.get(t.executionId) : undefined);
  /** Orders with an execution that is known to have been charged. */
  const charged = new Set<string>();
  for (const t of live) {
    const cost = t.commissionUnknown ? twinOf(t)?.commission : t.commission;
    if (t.orderId && Math.abs(cost ?? 0) > 0) charged.add(t.orderId);
  }
  const stand = live.map((t) => {
    const twin = twinOf(t);
    if (!twin) return t;
    const row = { ...t, commission: twin.commission };
    const known = Math.abs(twin.commission) > 0 || (t.orderId !== undefined && charged.has(t.orderId));
    if (!known) return row;
    const { commissionUnknown: _nowKnown, ...settled } = row;
    return settled;
  });
  return [...stand, ...archived.filter((t) => !fresh.has(t.executionId))].sort((a, b) => b.time - a.time);
}

/**
 * Fills that are counted with no commission because nobody knows what they
 * cost: the broker no longer lists it, and no saved copy has it (see
 * mergeHistory). Not a fill still in its first minutes, whose commission is on
 * its way. And only on a desk that is charged commissions at all: where the
 * fills whose cost IS known all cost nothing, a fill without one is just a
 * fill. Only a known cost says that, though. The zero an unknown commission
 * is counted at is not one, nor is a fill known from the order list alone —
 * so a desk with no known cost anywhere is not taken for a free one, and its
 * fills are named.
 */
export function fillsWithoutCost(trades: Trade[], now: number): Trade[] {
  const known = trades.filter((t) => !t.commissionUnknown && t.orderRef !== "provisional");
  if (known.length > 0 && !known.some((t) => Math.abs(t.commission) > 0)) return [];
  return trades.filter((t) => t.commissionUnknown === true && now - t.time >= COMMISSION_WAIT_MS);
}

/** How long a fill is given for the broker to put a commission on it. */
export const COMMISSION_WAIT_MS = 10 * 60_000;

/**
 * In words: what a page is standing on for a desk whose list of fills could
 * not be read. Which of the other reads did answer decides what is left, and
 * "not connected — reconnect it" is only one of the cases:
 *
 *  - nothing to go on, the saved history included: nothing from it is counted
 *    — except what it holds, when its positions did answer, and then there
 *    is nothing to reconnect either;
 *  - the order list answered (IBKR): everything that filled today is there,
 *    and there is nothing to reconnect;
 *  - the positions answered: the desk has its session, so again nothing to
 *    reconnect — but with no order list, today's fills are missing.
 */
export function fillsUnreadNote(d: {
  short: string;
  reason: string | null;
  /** No saved history either: see nothingRead. */
  unread: boolean;
  ordersOk: boolean;
  positionsRead: boolean;
}): string {
  const reason = (d.reason ?? "no session").replace(/\.+$/, "");
  if (d.unread)
    return d.positionsRead
      ? `${d.short} — ${reason}, and its saved history has nothing to stand in. None of its fills are counted; its open positions were read and are counted.`
      : `${d.short} — ${reason}, and its saved history has nothing to stand in. Nothing from it is counted. Reconnect it and this page will add it in.`;
  if (d.ordersOk)
    return d.positionsRead
      ? `${d.short} — its fills could not be read (${reason}). The saved history and the order list stand in for them, and its open positions were read.`
      : `${d.short} — its fills and its open positions could not be read (${reason}). The saved history and the order list stand in for the fills; what is open is not counted.`;
  return d.positionsRead
    ? `${d.short} — its fills could not be read (${reason}). Only the saved history stands in for them, so anything traded since it was last saved is missing. Its open positions were read.`
    : `${d.short} — ${reason}. Its saved history is counted; anything traded since it was last saved, and what is open, is not. Reconnect it and this page will add them in.`;
}

/**
 * A desk nothing is known about: the broker could not be asked, and the saved
 * history did not answer or holds nothing. Its figures are unknown, not zero —
 * an empty answer about a desk that cannot be asked says nothing about it.
 */
export const nothingRead = (h: { liveOk: boolean; archiveOk: boolean; trades: ReadonlyArray<unknown> }): boolean =>
  !h.liveOk && (!h.archiveOk || h.trades.length === 0);

/**
 * May the fills known from the order list alone be laid on this desk? Not
 * when neither its list of fills nor its saved history was read. The order
 * list holds today's orders only, at their average price and with no
 * commission: on its own it is part of one day, before costs, put forward as
 * the desk. The pages call such a desk unread (nothingRead) and print no
 * figure for it — so nothing of it may be inside a total either.
 */
export const orderListCounts = (h: { liveOk: boolean; archiveOk: boolean }): boolean => h.liveOk || h.archiveOk;

/**
 * Whether a desk's figure for today is known at all. It is not when the
 * broker could not be asked and nothing of today is in what was read
 * instead: that is not a day without trades, it is a day nobody could ask
 * about. (A saved history that holds some of today's fills gives a figure —
 * short of anything traded since, which the page says.)
 */
export const todayIsKnown = (
  h: { liveOk: boolean; ordersOk?: boolean; trades: ReadonlyArray<{ time: number }> },
  todayKey: string,
  dayOf: (ms: number) => string,
): boolean => fillsAreCurrent(h) || h.trades.some((t) => dayOf(t.time) === todayKey);

/**
 * Do the fills in hand run up to now? They do when the broker's own list
 * answered, or (IBKR) its order list did, which holds everything that filled
 * today. Fills read from the saved history alone stop where the saving
 * stopped — so they are not expected to end where the broker's positions are,
 * and checking them against those positions proves nothing. The page already
 * says, for such a desk, that whatever was traded since is missing; a second
 * warning that "the history does not reach back" would give the wrong reason.
 */
export const fillsAreCurrent = (h: { liveOk: boolean; ordersOk?: boolean }): boolean => h.liveOk || h.ordersOk === true;

/**
 * The fills were read but the order list was not (IBKR). The order list is
 * where a fill shows in the minutes before the broker lists its execution,
 * so without it the newest fills may be missing from today's figure — and
 * nothing else on the page would say so. (With the fills unread as well,
 * fillsUnreadNote covers it.)
 */
export const orderListUnread = (h: { liveOk: boolean; ordersOk?: boolean }): boolean => h.liveOk && h.ordersOk === false;

/**
 * In words: fills known from the order list alone (see provisionalFills).
 * Why they are known from there only decides the sentence. The broker has
 * not listed them yet — or it has, price, time and commission, and it was
 * this page that could not read its list of fills (`fillsRead` false).
 * `figure` is what the page calls the number that can still move.
 */
export function orderListOnlyNote(count: number, fillsRead: boolean, figure: string): string {
  const head = count === 1 ? "One of today's fills is" : `${count} of today's fills are`;
  const its = count === 1 ? "its" : "their";
  return fillsRead
    ? `${head} known from the order list only — the broker has not reported ${its} exact price, time and commission yet, so ${figure} can change once it does, usually within a few minutes.`
    : `${head} known from the order list only — ${its} exact price, time and commission could not be read, so ${figure} can change once they are.`;
}

/**
 * In words: the saved fills of a desk whose fills were NOT read from the
 * broker do not end on what it holds (which may be nothing at all). Fills
 * are missing from the saved history.
 * The newest ones, most likely, and then its figures are short; but one
 * missing from the middle makes them wrong, and nothing here can tell the two
 * apart. Said beside the note that the fills could not be read — not as the
 * warning a desk with all its fills in hand gets, whose reason ("the history
 * does not reach back") would be the wrong one.
 */
export function savedFillsOffNote(short: string, symbols: string[]): string {
  const these = symbols.length === 1 ? "that symbol" : "those symbols";
  return `${short}'s saved fills for ${symbols.join(", ")} do not end on what it holds: fills are missing from the saved history, so realized for ${these} may be wrong as well as short.`;
}

/** How long a page's figures may go without a fresh read before it says so. Reads are 15 s apart. */
export const READ_STALE_MS = 90_000;

/**
 * Has a page gone too long without a fresh read? A read that hangs, or a
 * browser that has gone offline, leaves the last figures on screen with
 * nothing to say they are old. `readAt` is when the last read came in (0:
 * none yet).
 */
export const readIsStale = (readAt: number, now: number): boolean => readAt > 0 && now - readAt > READ_STALE_MS;

/**
 * Is this row ready to be saved? A row is saved once and never corrected, so
 * it is saved when it is final:
 *
 *  - not while its order is still working (an E*TRADE "execution" is an order,
 *    and the quantity can still grow);
 *  - not in its first minutes if it has no commission yet. The saved copy is
 *    what the commission is read from once IBKR stops listing it (see
 *    mergeHistory), so a copy made a moment too early would lose it for good.
 *    A row still without one after ten minutes is not going to get one, and
 *    the fill is worth keeping without it: IBKR returns executions for a week.
 *
 * And never a row that is not a trade: the feed also carries transfers,
 * interest and adjustments, with no symbol and no quantity.
 */
export function readyToSave(t: Trade, now: number): boolean {
  if (!t.executionId || !(t.time > 0) || !t.symbol || !(t.quantity > 0) || !(t.price > 0)) return false;
  if (t.working) return false;
  if (t.commissionUnknown && now - t.time < COMMISSION_WAIT_MS) return false;
  return true;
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

/**
 * The whole saved history, or an error — never a part of it passed off as all.
 *
 * `page` reads one page; `single` is the plain read, which the database cuts
 * at its own limit (a thousand rows, here) whatever limit it is given. A page
 * that fails is asked for once more, since one dropped request is not a
 * history that cannot be read. If the paged read still fails, the plain read
 * stands in only when it is known to be everything: as many rows as the
 * database says the table has or, where it does not say, fewer than a full
 * page. A cut answer says nothing about what lies beyond it, and a walk begun
 * at the newest thousand rows starts in the middle of positions: a wrong
 * total, for as long as that poll is on screen, with the desk still marked as
 * read.
 */
export async function readWholeArchive<T extends ArchiveRowLike>(
  page: (from: number, to: number) => Promise<{ rows: T[]; total: number | null }>,
  single: (limit: number) => Promise<{ rows: T[]; total: number | null }>,
  isMissing: (e: unknown) => boolean,
  pageSize = 1000,
): Promise<T[]> {
  const twice = async (from: number, to: number) => {
    try {
      return await page(from, to);
    } catch (e) {
      // A table that is not there will not be there the second time either.
      if (isMissing(e)) throw e;
      return page(from, to);
    }
  };
  try {
    return await readAllRows(twice, pageSize);
  } catch (e) {
    if (isMissing(e)) throw e;
    const { rows, total } = await single(pageSize);
    if (total === null ? rows.length >= pageSize : rows.length < total) throw e;
    return rows;
  }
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

/** How far before its order's stamp an execution's whole-second time may fall. */
const SENT_SLACK_MS = 5000;
/** How far from its order's average the unreported rest of it may be priced. */
const REST_PRICE_BAND = 0.2;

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
 *
 *  1. by the broker's order id, when the execution carries one (live rows do);
 *  2. by the order reference, when exactly one listed order in that name and
 *     side has it;
 *  3. an execution with neither goes to the order sent most recently before
 *     it traded that still has quantity unaccounted for — never to an order
 *     that had not been sent yet.
 *
 * An execution that names an order which is not in the list (by id, or by a
 * reference no listed order carries) is not spent on some other order: it has
 * an owner, and the owner is not here.
 *
 * Every listed order that has filled anything is looked at, whatever day it
 * was sent. It used to be today's orders only, which lost exactly the fill
 * this layer exists for when an order rested across midnight: a sale sent at
 * 23:50 New York that fills at 00:20 was "yesterday's order" and stayed off
 * the page until IBKR listed the execution. The day test was there to stop
 * yesterday's executions being taken for today's orders in the same name;
 * step 3's "already sent" does that job without it — an execution from
 * yesterday morning cannot belong to an order sent this morning.
 *
 * "Most recently", not "oldest first": an order usually trades just after it
 * is sent, and the one that does not is the resting order, which was sent
 * first and fills last. Oldest first hands the resting order the executions of
 * every later order in the name, and what is then left looking unreported is
 * one of THOSE, at its price: a sale resting since the day before showed as
 * 212 MP at 43.60 when it had filled at 43.80.
 *
 * The time on the row: an order's stamp is when it was SENT (seen on every
 * resting order in the 23 Dec book: the sale sent at 00:54 that filled at
 * 03:14 is stamped 00:54). For an order sent today that is kept, since it puts
 * the fill in the right order among the others. For an order sent on an
 * earlier day it would date the fill to a day it did not happen on, so the row
 * is dated `now`: an execution IBKR has not listed yet is minutes old.
 */
export function provisionalFills(
  orders: FilledOrderLike[],
  real: Trade[],
  now: number,
  dayOf: (t: number) => string,
): Trade[] {
  // Only orders with a REAL timestamp. (A missing one used to default to
  // "now", which put old trades into the day's numbers a second time; and
  // without it there is no telling which executions came before the order.)
  const cand = orders
    .map((o) => ({
      o,
      id: String(o.orderId),
      t: Number(o.timeMs) || 0,
      px: Number(o.avgPrice) > 0 ? Number(o.avgPrice) : Number(o.price) || 0,
      /** `px` is what the order filled at, and not the limit it was given. */
      avg: Number(o.avgPrice) > 0,
      filled: Number(o.filled) || 0,
      left: Number(o.filled) || 0,
      /** What the executions known to be this order's came to. */
      paid: 0,
      /** An execution was given to this order on a guess (step 3). */
      guessed: false,
    }))
    .filter((c) => c.left > 0 && c.t > 0 && c.px > 0 && (c.o.side === "BUY" || c.o.side === "SELL"))
    .sort((a, b) => a.t - b.t);
  if (!cand.length) return [];

  const book = (symbol: string, side: string) => `${symbol}|${side}`;
  const byId = new Map(cand.map((c) => [c.id, c]));
  /** Executions that name no order at all. */
  const loose: Array<{ k: string; time: number; left: number }> = [];

  for (const r of real) {
    if (r.orderRef === "provisional" || !(r.quantity > 0)) continue;
    const k = book(r.symbol, r.side);
    if (r.orderId) {
      const named = byId.get(String(r.orderId));
      if (named && book(named.o.symbol, named.o.side) === k) {
        named.left -= r.quantity;
        named.paid += r.quantity * r.price;
      }
      continue;
    }
    if (r.orderRef) {
      const sameRef = cand.filter((c) => c.o.orderRef === r.orderRef && book(c.o.symbol, c.o.side) === k);
      if (sameRef.length === 1) {
        sameRef[0].left -= r.quantity;
        sameRef[0].paid += r.quantity * r.price;
        continue;
      }
      if (sameRef.length === 0) continue;
      // Two listed orders with one reference: it says nothing about which.
    }
    loose.push({ k, time: r.time, left: r.quantity });
  }
  loose.sort((a, b) => a.time - b.time);

  const newestFirst = [...cand].sort((a, b) => b.t - a.t);
  for (const r of loose) {
    for (const c of newestFirst) {
      if (!(r.left > 0)) break;
      if (!(c.left > 0) || book(c.o.symbol, c.o.side) !== r.k) continue;
      // Not this order's: it traded before this order existed. (Executions
      // are stamped to the whole second, so a few seconds of slack.)
      if (r.time < c.t - SENT_SLACK_MS) continue;
      const used = Math.min(r.left, c.left);
      r.left -= used;
      c.left -= used;
      c.guessed = true;
    }
  }

  const today = dayOf(now);
  const out: Trade[] = [];
  for (const c of cand) {
    // a hair of floating-point residue is not a fill
    if (!(c.left > 1e-6)) continue;
    // The order's price is the average over everything it has filled. Where
    // part of it is already reported, what is left traded at whatever makes
    // that average come out: 100 of 200 reported at 10.00 under an average of
    // 10.25 leaves 100 at 10.50, not at 10.25. Only where the reported part is
    // known to be this order's, only a price an order could have filled at
    // beside its own average — and only where the order says what it filled
    // at: worked back from a limit, the rest comes out at a price nothing
    // traded at (50 of 100 reported at 43.65 on a 44 limit would leave 44.35).
    const rest = c.avg && c.paid > 0 && !c.guessed ? (c.px * c.filled - c.paid) / c.left : 0;
    const price = rest > 0 && Math.abs(rest - c.px) <= c.px * REST_PRICE_BAND ? rest : c.px;
    out.push({
      executionId: `ord-${c.id}`,
      symbol: c.o.symbol,
      side: c.o.side as Trade["side"],
      quantity: c.left,
      price,
      time: dayOf(c.t) === today ? c.t : now,
      // Not known until the execution itself arrives. The page says so.
      commission: 0,
      netAmount: price * c.left,
      orderRef: "provisional",
    });
  }
  // Rows dated `now` keep the order their orders were sent in.
  const late = out.filter((row) => row.time === now);
  late.forEach((row, i) => {
    row.time = now - (late.length - 1 - i);
  });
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

/**
 * Which order book stands once the whole book has been asked for again.
 *
 * `answer` is null when the read failed. An order does not leave the book, so
 * a book that had orders is not replaced by a failure, nor by an empty answer
 * — E*TRADE says "no orders" with an empty reply, and that is also all it can
 * say when it has lost its place. The kept book stands and the question is put
 * again. Null: there is nothing to stand on.
 */
export function standingBook<O>(kept: O[] | null, answer: O[] | null): { orders: O[]; fresh: boolean } | null {
  if (answer && (answer.length > 0 || !kept || kept.length === 0)) return { orders: answer, fresh: true };
  return kept ? { orders: kept, fresh: false } : null;
}

/**
 * The order list kept from an earlier read, if it may stand in for a read
 * that failed or came back empty (IBKR, see getOrdersForFills): one that had
 * orders in it, of this account, and younger than `maxAgeMs`. An EMPTY kept
 * list is nothing to stand on. Standing on it reports "the order list was
 * read" for a desk nothing at all was read from, and the page then prints a
 * figure for a day it knows nothing about.
 */
export function keptOrderList<O>(
  last: { at: number; account: string; rows: O[] } | null,
  account: string,
  now: number,
  maxAgeMs: number,
): O[] | null {
  return last && last.rows.length > 0 && last.account === account && now - last.at < maxAgeMs ? last.rows : null;
}

/**
 * Has the two-year book come back short?
 *
 * It is read with dates and holds everything the plain read holds, which only
 * reaches back a month. So an order the plain read shows, old enough to have
 * been there when the book was read, and not in it, means the book stopped
 * early — and a history built on it starts partway through. (`settleMs`: an
 * order placed in the book's last moments may not have been listed yet.)
 */
export function bookIsShort<O extends { orderId: string | number; timeMs: number }>(
  whole: O[],
  recent: O[],
  wholeReadAt: number,
  settleMs = 60_000,
): boolean {
  const have = new Set(whole.map((o) => String(o.orderId)));
  return recent.some((o) => o.timeMs > 0 && o.timeMs < wholeReadAt - settleMs && !have.has(String(o.orderId)));
}
