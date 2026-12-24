// All-time trade archive. IBKR's Client Portal only exposes ~7 days of
// executions, so every time the app sees trades it UPSERTS them into our own
// Supabase table (ibkr_trades, keyed by execution_id — idempotent). History
// and Analysis then read the full archive instead of just the last week.

import { supabase } from "@/integrations/supabase/client";
import { activeBroker, BROKERS, type BrokerId } from "./broker";
import { keepArchivedRow, mergeHistory, nothingRead, orderListCounts, provisionalFills, readWholeArchive, readyToSave, todayIsKnown } from "./trade-merge";
import { dayKey, summarizeDesk } from "./pnl";

const BROKER_IDS: readonly BrokerId[] = BROKERS.map((b) => b.id);
import { getTrades, type Position, type Trade } from "./api/broker";

/**
 * Ask each broker for everything it has, and let the broker layer clamp to
 * what its own source can reach — IBKR stops at a week, E*TRADE's order book
 * goes back two years.
 *
 * This used to ask for 7 days flat, on the assumption that the archive held
 * the rest. Where the archive does not exist, that assumption quietly deletes
 * history: on 27 Nov the window started at the 23rd, dropping 38 fills from
 * the 18th, 19th and 20th and reporting +5,762.42 of realized profit against
 * an actual +8,974.29. Not an error, not a gap on the page — just $3,211.87
 * less than the truth, with every symbol still closing flat so even the
 * leftover check had nothing to object to.
 *
 * (Asking for more days was half of that fix. The other half is in etrade.ts:
 * the order book itself only answers with a month unless it is given dates,
 * and the same 38 fills went missing again as soon as they were a month old.)
 */
const FULL_HISTORY_DAYS = 730;
// The combined view reads BOTH brokers at once, so it cannot go through the
// facade — that one follows whichever broker is selected. Each module keeps its
// own account and session, so asking both is safe whichever one is on screen.
import * as ibkrApi from "./api/ibkr";
import * as etradeApi from "./api/etrade";

// The generated Database types predate this table — keep the cast contained here.
// Each deployed instance archives into its own table (VITE_TRADES_TABLE), so a
// second client's executions never mix with the owner's.
// One table per broker. These are different accounts at different firms, so a
// shared archive would mix two sets of executions into one P&L and one history
// — and the IBKR rows carry IBKR execution ids, which would collide on nothing
// and merge on nothing. Each deployed instance can still override its own
// table name (a second client archives into ibkr_trades_c1, for example).
const tableFor = (broker: BrokerId): string =>
  broker === "etrade"
    ? import.meta.env.VITE_ETRADE_TRADES_TABLE || "etrade_trades"
    : import.meta.env.VITE_TRADES_TABLE || "ibkr_trades";

const TRADES_TABLE = (): string => tableFor(activeBroker());

const tradesTable = () => (supabase as any).from(TRADES_TABLE());

/** Archive IBKR executions (idempotent — duplicates are ignored). */
export async function syncTrades(trades: Trade[]): Promise<number> {
  const now = Date.now();
  const rows = trades
    // Only what is a trade, and only once it is final (see readyToSave).
    .filter((t) => readyToSave(t, now))
    .map((t) => ({
      execution_id: t.executionId,
      symbol: t.symbol,
      side: t.side,
      quantity: t.quantity,
      price: t.price,
      commission: t.commission ?? 0,
      net_amount: t.netAmount ?? 0,
      order_ref: t.orderRef ?? "",
      traded_at: new Date(t.time).toISOString(),
    }));
  if (!rows.length) return 0;
  const { error } = await tradesTable().upsert(rows, {
    onConflict: "execution_id",
    ignoreDuplicates: true,
  });
  if (error) throw error;
  return rows.length;
}

const rowToTrade = (r: any): Trade => ({
  executionId: r.execution_id,
  symbol: r.symbol,
  side: r.side as Trade["side"],
  quantity: Number(r.quantity),
  price: Number(r.price),
  commission: Number(r.commission ?? 0),
  netAmount: Number(r.net_amount ?? 0),
  orderRef: r.order_ref ?? "",
  time: +new Date(r.traded_at),
});

/**
 * One named broker's saved archive, newest first — and only that broker's.
 *
 * The table is read whole and sorted out here (see keepArchivedRow for why a
 * table can hold rows that are not this desk's). Whole means paged: the
 * database hands back a thousand rows a request however many are asked for,
 * so a single read would stop at the newest thousand and the walk would start
 * mid-position without anything on the page saying so. Whole, or an error:
 * see readWholeArchive for what happens when a page of it cannot be read.
 */
async function archivedFor(broker: BrokerId): Promise<Trade[]> {
  const table = tableFor(broker);
  const rows = await readWholeArchive<any>(
    async (from, to) => {
      const { data, error, count } = await (supabase as any)
        .from(table)
        .select("*", { count: "exact" })
        .order("traded_at", { ascending: false })
        .order("execution_id", { ascending: true })
        .range(from, to);
      if (error) throw error;
      return { rows: data ?? [], total: typeof count === "number" ? count : null };
    },
    async (limit) => {
      const { data, error, count } = await (supabase as any)
        .from(table)
        .select("*", { count: "exact" })
        .order("traded_at", { ascending: false })
        .limit(limit);
      if (error) throw error;
      return { rows: data ?? [], total: typeof count === "number" ? count : null };
    },
    isNoTable,
  );
  return rows.filter((r) => keepArchivedRow(r, broker)).map(rowToTrade);
}

/** The full saved archive, newest first. */
export async function getArchivedTrades(): Promise<Trade[]> {
  return archivedFor(activeBroker());
}

/**
 * IBKR's /iserver/account/trades LAGS several minutes behind reality, but a
 * FILLED order shows up in /iserver/account/orders within seconds. Surface
 * filled orders as provisional executions until the real records land — a
 * provisional row shrinks/disappears as matching real executions arrive.
 */
const etDay = (t: number) =>
  new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

async function provisionalLayer(real: Trade[], broker: BrokerId): Promise<{ rows: Trade[]; ordersOk?: boolean }> {
  // E*TRADE needs none of this: its executions are BUILT from the order book
  // (see getTrades there), so an order can never be ahead of its own trade.
  // Running it anyway only risks counting the same fill twice.
  if (broker === "etrade") return { rows: [] };
  let orders: Awaited<ReturnType<typeof ibkrApi.getOrders>>;
  try {
    // The last list that had orders in it stands in for a read that failed
    // or came back empty, for a couple of minutes: see getOrdersForFills.
    orders = await ibkrApi.getOrdersForFills();
  } catch {
    return { rows: [], ordersOk: false };
  }
  // Which order each known execution belongs to is worked out in trade-merge.
  return { rows: provisionalFills(orders, real, Date.now(), etDay), ordersOk: true };
}

async function getProvisionalFills(real: Trade[], broker: BrokerId = activeBroker()): Promise<Trade[]> {
  return (await provisionalLayer(real, broker)).rows;
}

/**
 * Fetch IBKR's recent executions, archive them, and return the FULL history
 * (archive ∪ live ∪ provisional fills, deduped, newest first). Falls back to
 * whatever side is reachable so the page still renders.
 */
export async function getTradesAllTime(): Promise<Trade[]> {
  const recent = await getTrades(FULL_HISTORY_DAYS).catch(() => [] as Trade[]);
  if (recent.length) await syncTrades(recent).catch(() => 0);
  const archived = await getArchivedTrades().catch(() => [] as Trade[]);
  const merged = mergeHistory(archived, recent);
  // instant-visibility layer: filled orders IBKR hasn't reported as trades yet
  const provisional = await getProvisionalFills(merged).catch(() => [] as Trade[]);
  return [...provisional, ...merged].sort((a, b) => b.time - a.time);
}

// ---------------------------------------------------------------------------
// Both brokers at once
// ---------------------------------------------------------------------------

/** A fill, plus the desk it was executed at. */
export type TradeWithBroker = Trade & { broker: BrokerId };

export interface AllTimeHistory {
  trades: TradeWithBroker[];
  /** Per broker, so a page can name which desk came up short. */
  sources: BrokerHistory[];
  /** True when any broker failed: the list below is not the whole story. */
  partial: boolean;
}

/**
 * Every fill from every broker, newest first, each tagged with its desk.
 *
 * Built on getBrokerHistory so the archive-plus-live merge and the dedupe by
 * execution id stay in one place. Execution ids are only unique WITHIN a
 * broker, so nothing here dedupes across them — two firms can legitimately
 * issue the same id for different trades.
 */
export async function getAllTimeHistoryAllBrokers(): Promise<AllTimeHistory> {
  const sources = await Promise.all(
    BROKER_IDS.map((b) => getBrokerHistory(b).catch((e): BrokerHistory => ({
      broker: b,
      trades: [],
      liveOk: false,
      archiveOk: false,
      saveError: null,
      error: e instanceof Error ? e.message : "history failed",
    }))),
  );
  const trades = sources
    .flatMap((s) => s.trades.map((t) => ({ ...t, broker: s.broker })))
    .sort((a, b) => b.time - a.time);
  return { trades, sources, partial: sources.some((s) => s.error) };
}

export interface BrokerHistory {
  broker: BrokerId;
  /** Archive ∪ the broker's live window, deduped by execution id, newest first. */
  trades: Trade[];
  /** The broker answered. False means no session — what is here is archive only. */
  liveOk: boolean;
  /**
   * The saved history answered — or was not needed, because the broker's own
   * answer already holds this account's whole history. False means fills
   * older than the broker itself still returns are missing from `trades`.
   */
  archiveOk: boolean;
  /**
   * Set when the fills just read could not be SAVED. Nothing is missing from
   * `trades` because of it. It will be, once the broker stops returning them.
   */
  saveError: string | null;
  /** Whichever side failed, in words, for a page that must not imply a total is whole. */
  error: string | null;
  /**
   * IBKR, read through getBrokerHistoryLive: the order list answered, so what
   * filled today is in `trades` even where the list of fills is not. Absent
   * where there is no such layer.
   */
  ordersOk?: boolean;
}

// A table that is not there will not appear between two polls. Asking for it
// again every fifteen seconds, to write and then to read, is only noise.
const NO_TABLE_TTL_MS = 10 * 60_000;
const noTable = new Map<string, { at: number; message: string }>();
const isNoTable = (e: any): boolean => e?.code === "PGRST205" || e?.code === "42P01";
const knownMissing = (table: string): string | null => {
  const m = noTable.get(table);
  if (!m) return null;
  if (Date.now() - m.at > NO_TABLE_TTL_MS) {
    noTable.delete(table);
    return null;
  }
  return m.message;
};

/**
 * One named broker's full history, regardless of which broker is on screen.
 *
 * Reports what it could not reach rather than returning a short list quietly.
 * A combined total built from one broker because the other had no session is
 * not a smaller total — it is a wrong one, and the page needs to be able to
 * say so.
 *
 * It reports only what actually takes something off the page, though. Three
 * things used to be one flag: the saved history could not be read, the fills
 * just read could not be saved, and the saved history does not exist. Only the
 * first leaves a hole, and only where the broker's own answer does not already
 * reach back to the first fill. E*TRADE's does (two years of orders), so for
 * that desk a missing table is not a missing fill — and a warning that says
 * "this total is not complete" every day, over a total that is complete,
 * teaches the reader to ignore the day it is true.
 */
export async function getBrokerHistory(broker: BrokerId): Promise<BrokerHistory> {
  const api = broker === "etrade" ? etradeApi : ibkrApi;
  const table = tableFor(broker);
  let liveOk = true;
  let liveError: string | null = null;
  let archiveError: string | null = knownMissing(table);
  let saveError: string | null = null;

  let recent: Trade[] = [];
  try {
    recent = await api.getTrades(FULL_HISTORY_DAYS);
  } catch (e: any) {
    liveOk = false;
    liveError = e?.message ?? "the broker could not be reached";
  }

  if (recent.length && !archiveError) {
    const now = Date.now();
    const rows = recent
      // A row is saved once and never corrected, so only a finished one is
      // saved. An E*TRADE order caught mid-fill would stand in the archive at
      // the quantity it had that second — and be all there is to go on the
      // next morning, before the day's sign-in, when the broker cannot be asked.
      // An IBKR execution saved before its commission is listed would stand
      // without it, and the saved copy is where the commission is read from
      // once IBKR drops it.
      .filter((t) => readyToSave(t, now))
      .map((t) => ({
        execution_id: t.executionId,
        symbol: t.symbol,
        side: t.side,
        quantity: t.quantity,
        price: t.price,
        commission: t.commission ?? 0,
        net_amount: t.netAmount ?? 0,
        order_ref: t.orderRef ?? "",
        traded_at: new Date(t.time).toISOString(),
      }));
    if (rows.length) {
      const { error: upsertError } = await (supabase as any)
        .from(table)
        .upsert(rows, { onConflict: "execution_id", ignoreDuplicates: true });
      // A refused write is fills not saved, whatever reason it gives. Whether
      // there is a saved history to READ is for the read below to say: a write
      // can be turned away (by a rule, by a trigger) from a table that reads
      // perfectly well, and taking its word for "no table" left that table
      // unread for as long as the page stayed open.
      if (upsertError) saveError = upsertError.message ?? "the saved history refused the write";
    }
  }

  let archived: Trade[] = [];
  if (!archiveError) {
    try {
      archived = await archivedFor(broker);
    } catch (e: any) {
      const message: string = e?.message ?? "the saved history could not be read";
      archiveError = message;
      if (isNoTable(e)) {
        noTable.set(table, { at: Date.now(), message });
        // No table: that is why the write failed too. One fact, said once.
        saveError = null;
      }
    }
  }

  // What a saved history adds is what the broker no longer returns.
  const liveIsWhole = liveOk && broker === "etrade" && etradeApi.historyBookIsWhole();
  const archiveOk = !archiveError || liveIsWhole;
  if (liveIsWhole) saveError = null; // nothing to lose: the broker keeps it

  return {
    broker,
    // Where both hold a row the broker's own stands: the archive is written
    // once, and what it caught is not always what the row became.
    trades: mergeHistory(archived, recent),
    liveOk,
    archiveOk,
    saveError,
    error: liveError ?? (archiveOk ? null : archiveError),
  };
}

/**
 * getBrokerHistory plus IBKR's filled-but-not-yet-reported orders — the same
 * trades getTradesAllTime gives the selected broker, for any named one. The
 * Analysis page reads both brokers through this, so today's fills show up in
 * seconds there for each desk.
 */
export async function getBrokerHistoryLive(broker: BrokerId): Promise<BrokerHistory> {
  const h = await getBrokerHistory(broker);
  // Not on a desk whose fills and saved history both went unread: the page
  // prints no figure for it, so nothing of it may be in a total either (see
  // orderListCounts).
  if (!orderListCounts(h)) return h;
  // Also when the list of fills could not be read. The order list is another
  // question to the gateway, and when only the first one fails (the fills
  // endpoint is paced, and refuses for minutes at a time) the second still
  // holds everything that filled today. With no session it fails as well, and
  // adds nothing.
  const layer = await provisionalLayer(h.trades, broker).catch(() => ({ rows: [] as Trade[], ordersOk: false }));
  const trades = layer.rows.length ? [...layer.rows, ...h.trades].sort((a, b) => b.time - a.time) : h.trades;
  return { ...h, trades, ordersOk: layer.ordersOk };
}

/**
 * Open positions at one named broker, or null if it could not be asked.
 *
 * `fresh` asks IBKR's gateway to drop its copy first. It keeps positions for
 * up to a minute, which is a minute in which a lot that has just been sold is
 * still "open": counted in the open P&L beside its own realized profit, and
 * contradicting a walk that already knows about the sale.
 */
export async function getBrokerPositions(broker: BrokerId, fresh = false) {
  const api = broker === "etrade" ? etradeApi : ibkrApi;
  try {
    if (fresh && broker === "ibkr") await ibkrApi.invalidatePositionsCache();
    return await api.getPositions();
  } catch {
    return null;
  }
}

/** How long after a fill the gateway's copy of the positions is not to be trusted. */
const RECENT_FILL_MS = 2 * 60_000;
/** How long to give the gateway before asking for positions a second time. */
const POSITIONS_SETTLE_MS = 1500;

/** One desk as the profit pages read it. */
export interface DeskData {
  broker: BrokerId;
  history: BrokerHistory;
  /** null, not []: "could not ask" and "nothing open" are different answers. */
  positions: Position[] | null;
  /** The broker's own realized P&L for today, where it publishes one. */
  ownRealized: number | null;
  /**
   * Realized after costs over every fill, those before the desk's counting
   * start included, and when the first of them was. null when nothing was
   * left out, so the desk's own total already is this.
   */
  whole: { realized: number; firstMs: number | null } | null;
}

/**
 * Where a desk's profit count starts, when that is not its first trade.
 *
 * The owner sets this per desk. A start must fall where the desk held
 * nothing, or the walk would open on a sale with no purchase behind it.
 * Midnight New York. The History page still lists every fill.
 */
export const COUNT_FROM_MS: Partial<Record<BrokerId, number>> = { ibkr: Date.UTC(2026, 10, 11, 5) };

/** A desk's history with the fills before its counting start left out. */
export function countedFrom(broker: BrokerId, h: BrokerHistory): BrokerHistory {
  const from = COUNT_FROM_MS[broker];
  return from === undefined ? h : { ...h, trades: h.trades.filter((t) => t.time >= from) };
}

/**
 * History, open positions and the broker's own figure for one desk.
 *
 * Analysis and Combined both read through this, and through one query, so the
 * two pages are looking at the same answer and not at two reads a few seconds
 * apart.
 */
export async function loadDesk(broker: BrokerId): Promise<DeskData> {
  const read = await getBrokerHistoryLive(broker);
  const history = countedFrom(broker, read);
  const all = history.trades.length === read.trades.length ? null : summarizeDesk(read.trades, null, "");
  const whole = all && { realized: all.realized.total, firstMs: all.firstMs };
  // A fill known from the order list alone is seconds old, and one IBKR has
  // only just listed is not much older: both are newer than anything the
  // gateway may still have cached about what is open. A desk whose fills went
  // unread altogether (see orderListCounts) has no fill in hand to say whether
  // it has just traded, and what it holds is still counted: so that is asked
  // for fresh on every read, or a lot sold a moment ago stays open for a minute.
  const now = Date.now();
  const justFilled = !orderListCounts(history) || history.trades.some((t) => t.orderRef === "provisional" || now - t.time < RECENT_FILL_MS);
  const [first, ownRealized] = await Promise.all([
    getBrokerPositions(broker, justFilled),
    // IBKR's own figure, to stand beside ours. E*TRADE's API publishes none.
    broker === "ibkr" ? ibkrApi.getRealizedToday().catch(() => null) : Promise.resolve(null),
  ]);
  let positions = first;
  // Straight after a fill, a list that does not square with the fills is more
  // likely a list the gateway has not finished rebuilding than a hole in the
  // history. Ask once more before the page calls its own figures unreliable.
  if (justFilled && broker === "ibkr" && positions && summarizeDesk(history.trades, positions, "").mismatched.length > 0) {
    await new Promise((r) => setTimeout(r, POSITIONS_SETTLE_MS));
    positions = (await getBrokerPositions(broker, true)) ?? positions;
  }
  return { broker, history, positions, ownRealized, whole };
}

/** A desk nothing could be read from: no broker session and nothing saved to stand in. */
export const deskUnread = (d: DeskData): boolean => nothingRead(d.history);

/** Whether this desk's figure for the day `todayKey` names is known at all: see todayIsKnown. */
export const deskTodayKnown = (d: DeskData, todayKey: string): boolean => todayIsKnown(d.history, todayKey, dayKey);

/**
 * Every desk, for the profit pages.
 *
 * When neither a broker nor a saved history answered anywhere, that is not a
 * day with no trades — it is no answer, and a page handed it would print
 * "+$0.00" over the figures it had a moment ago. So it fails instead: the page
 * keeps what it was showing while the read is tried again, and says it could
 * not load if that fails too.
 */
export async function loadDesks(): Promise<DeskData[]> {
  const desks = await Promise.all(BROKER_IDS.map(loadDesk));
  if (desks.length > 0 && desks.every(deskUnread)) {
    throw new Error(desks.find((d) => d.history.error)?.history.error ?? "Neither the brokers nor the saved history could be read");
  }
  return desks;
}
