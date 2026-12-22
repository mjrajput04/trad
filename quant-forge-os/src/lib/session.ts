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

/** Does an outside-RTH LIMIT order trade at this broker right now? Default for the ticket checkbox. */
export function extendedSessionNow(broker: BrokerId, now: Date = new Date()): boolean {
  const s = usSession(now);
  if (broker === "ibkr") return s === "PRE" || s === "AFTER" || s === "OVERNIGHT";
  return s === "PRE" || s === "AFTER";
}

export const EXTENDED_HINT: Record<BrokerId, string> = {
  ibkr:
    "23 kalak: Sun 9 PM – Fri 8 PM ET (roj 8–9 PM break) — pre-market, after-hours ane raat nu session. " +
    "LIMIT only; raate liquidity bahu patli ane spread pahodo, limit price dhyan thi mukvo. " +
    "Bracket no target raate pan fill thai shake; stop-loss fakt 9:30–4:00 ma trigger thay.",
  etrade: "pre-market 4:00–9:30 / after-hours 16:00–20:00 ET. LIMIT only; liquidity patlu, limit price barabar mukvo.",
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
