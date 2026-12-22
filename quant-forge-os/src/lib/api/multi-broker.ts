// Both brokers at once.
//
// broker.ts picks ONE desk and routes every call there. That is right for
// anything that acts — an order goes to one broker or the other, never to
// "both" — but wrong for anything that reports. A trader with money at IBKR
// and at E*TRADE wants one Positions page, one Orders page, one P&L, with
// each row saying where it lives.
//
// So this module sits beside the facade rather than inside it: it calls both
// implementations directly, tags every row with the broker that answered, and
// merges. The active-broker switch is untouched and still decides where a new
// order goes.
//
// Three rules hold everywhere below:
//
//  1. ONE BROKER DOWN IS NOT A BLANK PAGE. Every fan-out is allSettled, never
//     all. If E*TRADE's token expired at midnight ET, IBKR's positions still
//     render and the failure is reported per broker.
//  2. EVERY ROW CARRIES ITS BROKER. Not a page-level heading — the tag rides
//     on the row, because the rows are interleaved once sorted.
//  3. SYNTHETIC CONIDS ARE NOT UNIQUE ACROSS BROKERS. etrade.ts mints its own
//     conids from a local registry, so an IBKR conid and an E*TRADE conid can
//     collide. React keys and lookups must use rowKey(), never conid alone.

import type { BrokerId } from "@/lib/broker";
import { BROKERS, brokerInfo } from "@/lib/broker";
import * as ibkr from "./ibkr";
import * as etrade from "./etrade";
import type { OrderStatus, Position, Trade } from "./ibkr";

/** A row plus the desk it came from. */
export type WithBroker<T> = T & { broker: BrokerId };

export type AccountSummary = Awaited<ReturnType<typeof ibkr.getAccountSummary>>;

/** What one broker answered, or why it could not. */
export interface BrokerResult<T> {
  broker: BrokerId;
  /** Short badge text — "IBKR" / "E*TRADE". */
  label: string;
  ok: boolean;
  data: T | null;
  error: string | null;
}

const IMPLS: Record<BrokerId, typeof ibkr> = {
  ibkr,
  etrade: etrade as unknown as typeof ibkr,
};

const ORDER: readonly BrokerId[] = BROKERS.map((b) => b.id);

/**
 * The implementation for ONE named broker.
 *
 * This is what makes a merged table safe to act on. The facade in broker.ts
 * routes to whichever desk is selected, which is correct when the whole screen
 * is that desk — and badly wrong in a table holding both, where pressing Close
 * on an E*TRADE row while IBKR is selected would send the order to IBKR. Rows
 * carry their broker, so actions must take it from the row.
 */
export const apiFor = (broker: BrokerId): typeof ibkr => IMPLS[broker];

const reason = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "request failed";

/**
 * Run one read against every broker. Never rejects: a broker that throws comes
 * back as ok:false so the page can show the rest and say what is missing.
 */
export async function fromAllBrokers<T>(
  read: (api: typeof ibkr, broker: BrokerId) => Promise<T>,
): Promise<BrokerResult<T>[]> {
  const settled = await Promise.allSettled(
    ORDER.map((id) => read(IMPLS[id], id)),
  );
  return settled.map((r, i) => {
    const broker = ORDER[i];
    const label = brokerInfo(broker).short;
    return r.status === "fulfilled"
      ? { broker, label, ok: true, data: r.value, error: null }
      : { broker, label, ok: false, data: null, error: reason(r.reason) };
  });
}

/** Flatten a per-broker list result into one tagged array. */
function merge<T>(results: BrokerResult<T[]>[]): WithBroker<T>[] {
  return results.flatMap((r) =>
    (r.data ?? []).map((row) => ({ ...row, broker: r.broker })),
  );
}

/** Which brokers failed, for a one-line notice above a merged table. */
export const failures = <T,>(results: BrokerResult<T>[]) =>
  results.filter((r) => !r.ok);

/**
 * A key that stays unique when two brokers are on screen together. E*TRADE's
 * conids are synthetic and can equal a real IBKR conid, so neither conid nor
 * symbol alone is safe as a React key.
 */
export const rowKey = (broker: BrokerId, ...parts: (string | number)[]) =>
  `${broker}:${parts.join(":")}`;

/* ------------------------------------------------------------ positions */

export interface AllPositions {
  rows: WithBroker<Position>[];
  results: BrokerResult<Position[]>[];
}

export async function getAllPositions(): Promise<AllPositions> {
  const results = await fromAllBrokers((api) => api.getPositions());
  const rows = merge(results).sort(
    (a, b) => Math.abs(b.marketValue) - Math.abs(a.marketValue),
  );
  return { rows, results };
}

/* --------------------------------------------------------------- orders */

export type AnyOrder = Awaited<ReturnType<typeof ibkr.getOrders>>[number];

export interface AllOrders {
  rows: WithBroker<AnyOrder>[];
  results: BrokerResult<AnyOrder[]>[];
}

export async function getAllOrders(): Promise<AllOrders> {
  const results = await fromAllBrokers((api) => api.getOrders());
  // Newest first. An order's `time` is a broker-formatted string, not an epoch,
  // and the two brokers do not format it the same way — so parse defensively
  // and leave rows we cannot date in the order the broker returned them.
  const stamp = (o: unknown): number => {
    const t = (o as { time?: unknown }).time;
    if (typeof t === "number") return t;
    if (typeof t !== "string" || !t) return 0;
    const parsed = Date.parse(t);
    return Number.isNaN(parsed) ? 0 : parsed;
  };
  const rows = merge(results).sort((a, b) => stamp(b) - stamp(a));
  return { rows, results };
}

/* --------------------------------------------------------------- trades */

export interface AllTrades {
  rows: WithBroker<Trade>[];
  results: BrokerResult<Trade[]>[];
}

export async function getAllTrades(days = 6): Promise<AllTrades> {
  const results = await fromAllBrokers((api) => api.getTrades(days));
  const rows = merge(results).sort((a, b) => b.time - a.time);
  return { rows, results };
}

/* -------------------------------------------------------------- balances */

export interface AllBalances {
  results: BrokerResult<AccountSummary>[];
  /** Every broker's figures added up. Only the brokers that answered. */
  combined: AccountSummary;
  /** True when at least one broker failed, so a total is understated. */
  partial: boolean;
}

const ZERO: AccountSummary = {
  netLiquidation: 0,
  buyingPower: 0,
  availableFunds: 0,
  initMarginReq: 0,
  maintMarginReq: 0,
  excessLiquidity: 0,
  totalCash: 0,
  unrealizedPnl: 0,
  realizedPnl: 0,
};

export async function getAllBalances(): Promise<AllBalances> {
  const results = await fromAllBrokers((api) => api.getAccountSummary());
  const combined = { ...ZERO };
  for (const r of results) {
    if (!r.ok || !r.data) continue;
    for (const k of Object.keys(ZERO) as (keyof AccountSummary)[]) {
      combined[k] += Number(r.data[k]) || 0;
    }
  }
  return { results, combined, partial: results.some((r) => !r.ok) };
}

/* ------------------------------------------------------------- sessions */

export type AnyAuthStatus = Awaited<ReturnType<typeof ibkr.getAuthStatus>>;

/** Who is connected right now — drives the header pills and the Broker page. */
export async function getAllAuthStatus(): Promise<BrokerResult<AnyAuthStatus>[]> {
  return fromAllBrokers((api) => api.getAuthStatus());
}

/** Brokers that are actually usable this moment. */
export const connectedBrokers = (
  statuses: BrokerResult<AnyAuthStatus>[],
): BrokerId[] =>
  statuses
    .filter((s) => s.ok && (s.data as { authenticated?: boolean } | null)?.authenticated)
    .map((s) => s.broker);
