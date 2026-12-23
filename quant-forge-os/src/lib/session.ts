// US equity session clock in New York time.
//
// Since 2026-12-06 IBKR routes US stocks 23x5: an order flagged outside-RTH can execute from
// 9:00 PM to 8:00 PM ET the next day, Sunday 9 PM through Friday 8 PM, with a daily 8-9 PM
// pause (IBKR release notes, TWS 4.2 "23x5 US Stock Exchange Hours"; the old OVERNIGHT
// destination was retired the same day and SMART routing carries the night session).
// E*TRADE keeps the classic pre-market / after-hours window.
// Exchange holidays and half days are not modelled.

import type { BrokerId } from "./broker";

export type UsSession = "OVERNIGHT" | "PRE" | "OPEN" | "AFTER" | "PAUSE" | "CLOSED";

/** New York weekday (0 = Sunday) and minutes since midnight. */
export function etClock(now: Date = new Date()): { day: number; mins: number } {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  let hh = parseInt(get("hour"), 10);
  if (hh === 24) hh = 0;
  return { day, mins: hh * 60 + parseInt(get("minute"), 10) };
}

export function usSession(now: Date = new Date()): UsSession {
  const { day, mins } = etClock(now);
  const weekday = day >= 1 && day <= 5;
  if (weekday && mins >= 9 * 60 + 30 && mins < 16 * 60) return "OPEN";
  if (weekday && mins >= 4 * 60 && mins < 9 * 60 + 30) return "PRE";
  if (weekday && mins >= 16 * 60 && mins < 20 * 60) return "AFTER";
  // night session: 9 PM-midnight Sunday..Thursday, then midnight-4 AM Monday..Friday
  if ((mins >= 21 * 60 && day >= 0 && day <= 4) || (mins < 4 * 60 && weekday)) return "OVERNIGHT";
  if (mins >= 20 * 60 && mins < 21 * 60 && day >= 1 && day <= 4) return "PAUSE";
  return "CLOSED";
}

/**
 * Both desks open their pre-market at 04:00 ET. What still separates them is
 * the night: only IBKR routes the 23x5 overnight session, so between 20:00
 * and 04:00 one desk is trading and the other is shut.
 *
 * This was 07:00 until it was checked against E*TRADE's current pages. 07:00
 * is their OLD extended-hours disclosure; when the exchanges moved to 23/5 on
 * 2026-12-06 E*TRADE widened its pre-market to 04:00–09:30. See the longer
 * note in nova-engine.cjs.
 */
export const ETRADE_PRE_OPEN_MIN = 4 * 60;

/**
 * Which session is running AT ONE BROKER — not the same question as
 * usSession(), which answers for the market.
 *
 * Nine hours of every weekday night the two answers differ, and a screen that
 * shows a desk the market-wide session tells it that it is open when it cannot
 * take an order. Ask this one whenever a broker is in hand.
 */
export function brokerSession(broker: BrokerId, now: Date = new Date()): UsSession {
  const s = usSession(now);
  if (broker === "ibkr") return s;
  // E*TRADE matches IBKR through the day and sits out the night. Its own
  // overnight session carries ETFs only, which is no use to a stock ticket.
  if (s === "OPEN" || s === "AFTER") return s;
  if (s === "PRE" && etClock(now).mins >= ETRADE_PRE_OPEN_MIN) return "PRE";
  return "CLOSED";
}

/**
 * When this broker next opens, "HH:MM", or null while it is open.
 *
 * One constant each, and that is not a shortcut: every closed stretch of
 * IBKR's week — the 8-9 PM pause, the weekend, a holiday — ends at the next
 * 9 PM, and every one of E*TRADE's ends at the next 4 AM.
 */
export function brokerOpensAt(broker: BrokerId, now: Date = new Date()): string | null {
  const s = brokerSession(broker, now);
  if (s !== "CLOSED" && s !== "PAUSE") return null;
  return broker === "ibkr" ? "21:00" : "04:00";
}

/** Does an outside-RTH LIMIT order trade at this broker right now? Default for the ticket checkbox. */
export function extendedSessionNow(broker: BrokerId, now: Date = new Date()): boolean {
  const s = brokerSession(broker, now);
  return s === "PRE" || s === "AFTER" || s === "OVERNIGHT";
}

export const EXTENDED_HINT: Record<BrokerId, string> = {
  ibkr:
    "23 kalak: Sun 9 PM – Fri 8 PM ET (roj 8–9 PM break) — pre-market, after-hours ane raat nu session. " +
    "LIMIT only; raate liquidity bahu patli ane spread pahodo, limit price dhyan thi mukvo. " +
    "Bracket no target raate pan fill thai shake; stop-loss fakt 9:30–4:00 ma trigger thay.",
  etrade:
    "pre-market 4:00–9:30 / after-hours 16:00–20:00 ET — banne desk 4:00 thi chalu thay. " +
    "Raat nu 23x5 session (21:00–4:00) ahiya nathi, e fakt IBKR ma: E*TRADE nu overnight " +
    "fakt ETF nu chhe, stock nu nathi. " +
    "LIMIT only; liquidity patlu, limit price barabar mukvo.",
};

export const SESSION_LABEL: Record<UsSession, string> = {
  OPEN: "Market Open",
  PRE: "Pre-market",
  AFTER: "After-hours",
  OVERNIGHT: "Overnight",
  PAUSE: "Break 8–9 PM",
  CLOSED: "Market Closed",
};
export const SESSION_SHORT: Record<UsSession, string> = {
  OPEN: "Open", PRE: "Pre", AFTER: "AH", OVERNIGHT: "Night", PAUSE: "Break", CLOSED: "Closed",
};
