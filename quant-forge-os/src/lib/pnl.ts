// Round-trip P&L from raw executions.
//
// Lifted out of the Analysis page so the per-broker view and the combined view
// cannot drift apart. Two pages each carrying their own copy of this is two
// pages that eventually disagree about the same account, and a trader who has
// to work out which one to believe.

import type { Trade } from "./api/broker";

// Trading days are US/Eastern days — an 11pm ET fill must NOT roll into the
// next day just because the viewer is in IST.
export const dayKey = (t: number): string =>
  new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // YYYY-MM-DD

// Month and day: a chart that runs past four weeks has two 23rds in it.
export const dayLabel = (t: number): string =>
  new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

/** The New York time of day, to the second: "09:34:12". */
export const clockET = (t: number): string =>
  new Date(t).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone: "America/New_York",
  });

export interface SymbolPnl {
  symbol: string;
  /**
   * What closing made AFTER costs — the figure a broker calls realized. See
   * the note in computeRealized: this is `gross` less `costs`.
   */
  realized: number;
  /** Price differences alone, before any commission or fee. */
  gross: number;
  /** Commissions and fees charged against the quantity that closed, both ways. */
  costs: number;
  qtyClosed: number;
  trips: number;
  wins: number;
  losses: number;
  /**
   * Signed quantity still open at the end of the walk. It should equal the
   * position the broker actually reports; where it does not, fills are missing
   * from the front of the history and every figure for that symbol is wrong.
   * See `leftovers` on the result.
   */
  leftover: number;
}

export interface Realized {
  symbols: SymbolPnl[];
  daily: Array<{ label: string; pnl: number }>;
  wins: number;
  losses: number;
  /** Realized after costs, per US/Eastern day (YYYY-MM-DD). */
  byDayKey: Map<string, number>;
  /** The same days before costs. */
  grossByDayKey: Map<string, number>;
  /** Realized after costs. Always `gross - costs`. */
  total: number;
  /** Realized before costs. */
  gross: number;
  /** Commissions and fees charged against closed quantity. */
  costs: number;
  /**
   * Costs paid on fills whose quantity is still open. They are not in `costs`
   * and not in `total`: they sit in the cost of the open position, exactly as
   * at the broker, and are charged when it closes.
   */
  openCosts: number;
  /**
   * Where the walk thinks each symbol ended up, including symbols that closed
   * flat and so carry no trips. Compare it against the broker's own positions:
   * a disagreement means the fill history given to this function did not reach
   * back far enough, and the realized figures are not to be trusted.
   *
   * This is not hypothetical. E*TRADE's order endpoint caps a page at 100, and
   * once an account passed 104 orders the four oldest dropped off — the four
   * that opened an NVDA short. Every later NVDA fill was then matched against a
   * long 200 that had never existed, inventing $983 of loss and showing a
   * +$803 day as -$180. Nothing on screen suggested the number was unsafe.
   */
  leftovers: Map<string, number>;
}

/** Which way a fill moves the position: +1 for a buy, -1 for a sale. */
const dirOf = (f: Trade): 1 | -1 => (f.side === "BUY" ? 1 : -1);

/**
 * One symbol's fills in the order they are walked: oldest first.
 *
 * Time alone does not settle that. IBKR stamps an execution to the second and
 * does not list them in time order, so fills can share an instant, and the
 * answer must not hang on which of them the broker happened to list first —
 * this page asks again every fifteen seconds.
 *
 * Fills on ONE side can go in any order; the total is the same. A sale and a
 * purchase in the same second cannot. On 23 Dec 2026 this account sold 213 MP
 * at 43.60, bought at 43.42, and bought 212 back at 43.65 ten seconds later.
 * Had both carried one second, walking the purchase first would have averaged
 * it into the shares being sold: +13.90 on that sale instead of +38.34. The
 * difference is not lost, it waits in the cost of the new shares, but the day
 * reads $24 short.
 *
 * So inside one instant, whatever takes the open position down goes first —
 * out, then back in, as on that morning — and beyond that by execution id, so
 * that the same fills are walked the same way on every load.
 */
export function inWalkOrder(fills: Trade[]): Trade[] {
  const sorted = [...fills].sort(
    (a, b) => a.time - b.time || (a.executionId < b.executionId ? -1 : a.executionId > b.executionId ? 1 : 0),
  );
  const out: Trade[] = [];
  let qty = 0;
  for (let i = 0; i < sorted.length; ) {
    let j = i + 1;
    while (j < sorted.length && sorted[j].time === sorted[i].time) j++;
    const group = sorted.slice(i, j);
    const held = Math.sign(qty);
    const ordered =
      held === 0 || group.length === 1
        ? group
        : [...group.filter((f) => dirOf(f) !== held), ...group.filter((f) => dirOf(f) === held)];
    for (const f of ordered) {
      out.push(f);
      qty += dirOf(f) * f.quantity;
    }
    i = j;
  }
  return out;
}

/**
 * Round-trip matcher over the raw executions. Only quantity that was BOTH
 * opened and closed inside the data given counts — no guessed cost basis. What
 * each closing fill made is attributed to the day it closed; closing fills
 * that belong together are counted as one "trip" (see below).
 *
 * ONE DESK AT A TIME. The fills handed in must all come from the same account
 * at the same broker: the same ticker can be open at IBKR and at E*TRADE at
 * once, and walking the two books as one pairs a sale at one firm with a
 * purchase at the other and reports a profit neither account made.
 */
export function computeRealized(trades: Trade[]): Realized {
  const bySym = new Map<string, Trade[]>();
  for (const t of trades) {
    if (!t.symbol || !t.quantity || !t.price) continue;
    if (!bySym.has(t.symbol)) bySym.set(t.symbol, []);
    bySym.get(t.symbol)!.push(t);
  }

  const symbols: SymbolPnl[] = [];
  const leftovers = new Map<string, number>();
  const byDay = new Map<string, { t: number; pnl: number; gross: number }>();
  let wins = 0;
  let losses = 0;
  let openCosts = 0;

  for (const [symbol, unordered] of bySym) {
    const fills = inWalkOrder(unordered);
    // Realized against the position's AVERAGE cost — the way IBKR reports it.
    //
    // This used to match fills first-in-first-out. Over a whole round trip FIFO
    // and average cost come to the SAME total, but they split it across days
    // very differently, and this page is read next to the broker. QCOM, Nov
    // 2026: six buys from 164.43 to 177.52, then IBKR force-sold 81 shares on
    // the 4th and the rest went out at 172 on the 9th.
    //
    //            FIFO (what this page said)   average cost (what IBKR says)
    //   Nov 4            -549.02                        +18.13
    //   Nov 9          +1,339.89                       +772.73
    //   total            +790.86                       +790.87
    //
    // FIFO paired the forced sale with the oldest, dearest lots, booked the
    // loss on the 4th, and left today reading +1,339 beside a broker screen
    // saying +780. Same money, wrong day — so follow the broker.
    //
    // AFTER COSTS, for the same reason. A broker's realized figure is what the
    // trade made once it has been paid for: the commission on the way in is
    // part of what the position cost, and the commission and fees on the way
    // out come off what it sold for. This page left them out, and so read
    // above the broker on every single trade. 23 Dec 2026, IBKR, three names
    // bought and sold the same morning:
    //
    //            price differences     IBKR's own realized     costs
    //   PANW          +200.88               +198.47             2.41
    //   MP            +126.54               +121.85             4.69
    //   USAR           +32.46                +16.53            15.93
    //   total         +359.88               +336.85            23.03
    //
    // (USAR was 1,573 shares at half a cent a share each way: the commission
    // was half of what the trade made.) Carried the way IBKR carries it, the
    // figures below come out at IBKR's to the cent. E*TRADE charges no
    // commission on stocks, but takes the regulatory fees out of every sale;
    // the same rule covers those.
    //
    // qty is signed: + long, - short. avg is the cost of whatever is open,
    // on price alone; feeOpen is what was paid in costs to open it.
    let qty = 0;
    let avg = 0;
    let feeOpen = 0;
    const s: SymbolPnl = { symbol, realized: 0, gross: 0, costs: 0, qtyClosed: 0, trips: 0, wins: 0, losses: 0, leftover: 0 };

    // A trip is one closing ORDER, not one closing row. IBKR reports a row per
    // execution and fills an order in pieces: the 40 PANW sold on 23 Dec 2026
    // came back as 36 and 4 in the same second, and two more of that morning's
    // five sales were split the same way. Counted per row, that week read nine
    // trips; it was six sales. So closing fills on one side at one instant are
    // gathered into a single trip and judged on what they made together.
    // (IBKR's instants are whole seconds. E*TRADE's rows are whole orders
    // already, timed to the millisecond. The money is not touched by this,
    // only the count of trips and of wins.)
    let tripKey = "";
    let tripNet = 0;
    const countTrip = (net: number) => {
      s.trips += 1;
      // Counted on what the trade made after it was paid for: a scratch that
      // cost two dollars in commission is a losing trade.
      if (net >= 0) {
        s.wins += 1;
        wins += 1;
      } else {
        s.losses += 1;
        losses += 1;
      }
    };

    for (const f of fills) {
      const dir = f.side === "BUY" ? 1 : -1;
      const n = f.quantity;
      const fee = Math.abs(Number(f.commission) || 0);
      let gross = 0;
      let cost = 0;
      let closed = 0;

      if (qty !== 0 && Math.sign(qty) !== dir) {
        closed = Math.min(n, Math.abs(qty));
        // A long closed by a sell earns (sell - avg); a short covered by a buy
        // earns (avg - buy). The sign of the position does both at once.
        gross = (f.price - avg) * closed * Math.sign(qty);
        // The share of the opening costs that belongs to what just closed,
        // plus this fill's own cost for the part of it that did the closing.
        const opened = feeOpen * (closed / Math.abs(qty));
        feeOpen -= opened;
        cost = opened + fee * (closed / n);
        s.gross += gross;
        s.costs += cost;
        s.realized += gross - cost;
        s.qtyClosed += closed;
      }

      const held = Math.abs(qty);
      const opening = n - closed; // the part of this fill that closes nothing
      qty += dir * n;

      if (closed === 0) {
        // Adding to the position (or starting one): blend this fill in.
        avg = held + n > 0 ? (avg * held + f.price * n) / (held + n) : f.price;
        feeOpen += fee;
      } else if (opening > 0) {
        // The position flipped; what is left over is a new one at this price,
        // and it carries the rest of this fill's cost.
        avg = f.price;
        feeOpen = fee * (opening / n);
      } else if (qty === 0) {
        avg = 0;
        feeOpen = 0;
      }
      // A partial close leaves `avg` alone — that is the whole point.

      if (closed > 0) {
        const net = gross - cost;
        const key = `${f.time}:${f.side}`;
        if (key !== tripKey) {
          if (tripKey) countTrip(tripNet);
          tripKey = key;
          tripNet = 0;
        }
        tripNet += net;
        const k = dayKey(f.time);
        const cur = byDay.get(k) ?? { t: f.time, pnl: 0, gross: 0 };
        cur.pnl += net;
        cur.gross += gross;
        byDay.set(k, cur);
      }
    }
    if (tripKey) countTrip(tripNet);
    // Every symbol, not just the ones with trips: a symbol that only ever
    // opened still has to agree with the broker.
    s.leftover = qty;
    leftovers.set(symbol, qty);
    openCosts += feeOpen;
    if (s.trips > 0) symbols.push(s);
  }

  const daily = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => ({ label: dayLabel(v.t), pnl: Number(v.pnl.toFixed(2)) }));
  symbols.sort((a, b) => b.realized - a.realized);
  // realized P&L per calendar day, keyed by YYYY-MM-DD (for "today" views)
  const byDayKey = new Map([...byDay.entries()].map(([k, v]) => [k, v.pnl]));
  const grossByDayKey = new Map([...byDay.entries()].map(([k, v]) => [k, v.gross]));
  const gross = symbols.reduce((a, s) => a + s.gross, 0);
  const costs = symbols.reduce((a, s) => a + s.costs, 0);

  return {
    symbols,
    daily,
    wins,
    losses,
    byDayKey,
    grossByDayKey,
    leftovers,
    total: gross - costs,
    gross,
    costs,
    openCosts,
  };
}

export interface DeskSummary {
  realized: Realized;
  /** Realized after costs on the day `todayKey` names. */
  today: number;
  /** The earliest fill in the history, or null when it is empty. */
  firstMs: number | null;
  /**
   * Symbols where the walk ends on a position the broker does not report
   * holding (or the other way round). Empty when no positions were given,
   * because then there is nothing to check against.
   */
  mismatched: string[];
  /**
   * Symbols the broker holds that the history has no fill for at all: bought
   * before the history begins, or moved in without a trade. No figure here is
   * wrong because of them — nothing is realized on a symbol that has never
   * traded here — so they are named apart, and not as a mismatch.
   */
  untracked: string[];
}

/**
 * Everything a page needs to know about one desk's realized P&L.
 *
 * Analysis and Combined both show a desk's total, its figure for today and
 * the date its history starts, and both must refuse to vouch for a figure
 * the broker's own positions contradict. Worked out once, here, so the two
 * pages cannot give two answers for the same account.
 *
 * The check: these figures come from walking the fills in order and carrying
 * the running position. If the history does not reach back far enough, the
 * walk starts mid-position — a cover with no short in front of it reads as
 * opening a long — and every number after it is wrong, confidently and
 * silently. Where the walk ends up must match what the broker says is open.
 * It did not on 24 Nov 2026, when four fills past E*TRADE's 100-order page
 * invented $983 of loss and showed a +$803 day as -$180.
 */
export function summarizeDesk(
  trades: Trade[],
  positions: ReadonlyArray<{ symbol: string; quantity: number }> | null,
  todayKey: string,
): DeskSummary {
  const realized = computeRealized(trades);
  const first = trades.reduce((a, t) => (t.time > 0 && t.time < a ? t.time : a), Infinity);
  const mismatched: string[] = [];
  const untracked: string[] = [];
  if (positions) {
    const held = new Map(positions.map((p) => [p.symbol, p.quantity]));
    for (const sym of new Set([...realized.leftovers.keys(), ...held.keys()])) {
      if (Math.round((realized.leftovers.get(sym) ?? 0) - (held.get(sym) ?? 0)) === 0) continue;
      (realized.leftovers.has(sym) ? mismatched : untracked).push(sym);
    }
  }
  return {
    realized,
    today: realized.byDayKey.get(todayKey) ?? 0,
    firstMs: Number.isFinite(first) ? first : null,
    mismatched,
    untracked,
  };
}
