import { supabase } from "@/integrations/supabase/client";

// Client for the server-side NOVA Engine (VPS service, nginx /engine-api/).
// The engine itself checks that the token belongs to the control account, so
// hiding the page is not the only lock.

export type EngineMode = "off" | "paper" | "live";

export interface EngineConfig {
  riskUsd: number;
  targetUsd: number;
  topN: number;
  side: "both" | "long";
  maxNotional: number;
  dailyLossLimit: number;
  minRv: number;
  minGapPct: number;
  minPrice: number;
  minAtr: number;
}

export interface EngineCandidate {
  conid: number;
  symbol: string;
  name: string;
  scans: string[];
  rv: number;
  gapPct: number;
  atr: number;
  status: "watch" | "filtered" | "qualified" | "picked" | "entered" | "error";
  reason: string;
  dir?: number;
  orH?: number;
  orL?: number;
  move15?: number;
}

export interface EnginePosition {
  id: string;
  kind: "paper" | "live";
  symbol: string;
  conid: number;
  dir: 1 | -1;
  qty: number;
  entry: number | null;
  ref: number;
  stop: number;
  target: number;
  riskUsd: number;
  status: "pending" | "open" | "closed" | "cancelled";
  opened: number;
  closed: number | null;
  exit: number | null;
  why: string;
  pnl: number;
  last: number;
}

/** The no-stop auto-trader: one position at a time, held until the target. */
export interface AutoPosition {
  id: string;
  kind: "paper" | "live";
  /** The desk it lives at. Missing on positions from before E*TRADE support: IBKR. */
  broker?: "ibkr" | "etrade";
  symbol: string;
  conid: number;
  dir: 1 | -1;
  qty: number;
  entry: number | null;
  exit: number | null;
  ref: number;
  /** Null: there is no fixed take-profit any more, the winner runs. */
  target: number | null;
  /** Best unrealized profit the trade has reached, in dollars. */
  peakPnl?: number;
  /** True once the protective profit stop is resting at the broker. */
  trailArmed?: boolean;
  /** The price that stop currently sits at. */
  trailStop?: number | null;
  /** The dollar profit that stop locks in. */
  trailLevelUsd?: number;
  /** Which session it was opened in. Decides MKT vs marketable limit. */
  session?: "pre" | "rth" | "post";
  /** The move, in %, that got it picked. */
  chgPct?: number;
  /** The worst price the entry was willing to pay. The order, outside RTH. */
  limit?: number;
  /** Always null. This mode never places a LOSS stop — see nova-engine.cjs AUTO. */
  stop: null;
  notional: number;
  /** A close order is away but the broker has not confirmed the fill yet. */
  closing?: boolean;
  status: "pending" | "open" | "closed";
  opened: number;
  closed: number | null;
  why: string;
  pnl: number;
  last: number;
  heldDays?: number;
  downPct?: number;
  /** Where a closed trade's figure came from: the broker's own fills, the
   *  engine's last quote (an ESTIMATE, to be corrected), or a practice trade.
   *  Absent on a trade the engine has not yet asked the broker about. */
  settled?: "broker" | "estimate" | "paper";
  /** What the broker charged for it, when the figure is the broker's. */
  fees?: number;
  /** Shares that joined the position by hand after the engine's own entry.
   *  The result covers them: the broker keeps one average for the symbol. */
  addedQty?: number;
  /** When the last share was sold, by the broker's clock. */
  exitAt?: number;
}

export interface AutoStatus {
  enabled: boolean;
  disarmedOnBoot: boolean;
  /** % of a broker's AVAILABLE CASH committed to one trade. Never buying power. */
  fundsPct: number;
  /** Hard ceiling per position, whatever the account holds. */
  maxNotionalUsd: number;
  /** The trail arms here, and the trade can never exit below it. */
  minProfitUsd: number;
  /** Dollars handed back from the peak while the profit is small. */
  giveBackUsd: number;
  /** Past this peak the trail widens to a percentage. */
  bigProfitUsd: number;
  /** Percent of peak profit given back once past bigProfitUsd. */
  bigTrailPct: number;
  /** Which money the engine sizes from, in its own word. See `useMargin`. */
  sizing?: "cash-only" | "margin";
  /** The desk NEW trades go to. An open position keeps its own (position.broker). */
  broker?: "ibkr" | "etrade";
  /** E*TRADE as the engine sees it: session state, and whether its server token is installed. */
  etrade?: { state: string; connected: boolean; engineAccess: boolean };
  /** True when AUTO only simulates. Armed means real money unless this is set. */
  paper?: boolean;
  /** Size of a practice trade, in dollars (there is no balance to size from). */
  paperNotionalUsd?: number;
  /** The inverse of paper, as the engine reports it. */
  live?: boolean;
  longOnly: boolean;
  /**
   * The two sides, each its own switch. An engine from before they existed
   * sends neither, and there `longOnly` is the whole answer — hence the
   * optional types and the fallbacks at the call sites.
   */
  allowLongs?: boolean;
  allowShorts?: boolean;
  /**
   * Shorting can be ON and still standing down, because something is held
   * long: a short never opens beside a long. Two different facts, and a page
   * that showed only the switch would say "short ON" through an afternoon in
   * which no short could be opened.
   */
  shortReady?: boolean;
  /**
   * Whose money a trade spends. False (the default) means sizing comes from
   * settled cash, and a margin call on the resulting position is impossible:
   * there is no loan to call. True means it comes from buying power — and
   * since nothing here sets a stop loss, a forced liquidation becomes the only
   * stop a losing position would ever have. An engine from before the switch
   * existed sends nothing, which reads as off, which is what it was.
   */
  useMargin?: boolean;
  reentryMinutes: number;
  /**
  * When the switch was last turned on, as epoch ms. Null while it is off — and
  * after a restart, which always disarms. The page runs a clock on it.
  */
  armedAt?: number | null;
  /** Every desk: whether it is switched on, flat, what it holds, what it is doing. */
  desks?: {
    id: "ibkr" | "etrade";
    name: string;
    enabled: boolean;
    flat: boolean;
    /**
     * THIS DESK'S OWN CLOCK, which is not the market's. IBKR runs the 23x5
     * night and opens pre-market at 04:00; E*TRADE does neither, so from
     * 20:00 to 07:00 one desk is trading and the other is shut. Never show a
     * desk the market-wide session: for nine hours a night it is wrong.
     */
    session?: "night" | "pre" | "rth" | "post" | null;
    /** "HH:MM" while THIS desk is shut, else null. */
    opens?: string | null;
    /** This desk's whole week, e.g. "07:00–20:00 ET". */
    hours?: string;
    /** Open at this desk AND that session is switched on for the auto-trader. */
    tradable?: boolean;
    position: AutoPosition | null;
    /** One line in plain words, and when the engine started saying it. */
    note?: { text: string; at: number } | null;
  }[];
  /** The open position at each desk. Both can be filled at once. */
  positions?: Partial<Record<"ibkr" | "etrade", AutoPosition | null>>;
  /** Trade the 04:00–09:30 ET session. */
  premarket?: boolean;
  /** Trade the 16:00–20:00 ET session. */
  afterHours?: boolean;
  /** Trade IBKR's night session (21:00–04:00 ET). E*TRADE never does. */
  overnight?: boolean;
  /** % from the previous close before a name is worth a look. */
  minMovePct?: number;
  /** Widest bid/ask it will touch, as % of mid. */
  maxSpreadPct?: number;
  /** How far through the quote a marketable limit may reach, %. */
  limitSlipPct?: number;
  /** The last pass of the auto-trader's own scan. */
  lastScan?: {
    at: number;
    /**
     * The trading day it belongs to. A scan survives a restart, so compare it
     * with `day.key`: when they differ this is a previous session's list and
     * must not be shown as what the auto-trader is looking at now.
     */
    key?: string;
    session: "pre" | "rth" | "post";
    scanned: number;
    /** What the last pass left out, and why. */
    skipped?: { funds: number; fading: number; quiet: number };
    /** Best first. rvol: today's volume vs normal for the time of day (regular hours only). */
    rows: {
      symbol: string; chgPct: number; spreadPct: number; last: number; dir: 1 | -1;
      rvol?: number | null; score?: number; industry?: string;
    }[];
  } | null;
  stopLoss: null;
  flat: boolean;
  /** A close order is sent but IBKR has not confirmed the fill: the shares
   *  may still be held and the take-profit has already been cancelled. */
  closing?: boolean;
  position: AutoPosition | null;
  closed: AutoPosition[];
  trades: number;
  wins: number;
  losses: number;
  realized: number;
  /** How many of those results are the engine's estimate, not the broker's
   *  fills. Absent on an engine that predates the books. */
  estimated?: number;
}

export interface EngineStatus {
  now: number;
  mode: EngineMode;
  config: EngineConfig;
  auto: AutoStatus;
  gateway: { authenticated: boolean; ok: boolean; checked: number; account: string | null };
  day: {
    key: string;
    phase: string;
    scanned: boolean;
    decided: boolean;
    halted: boolean;
    haltReason: string;
    universe: number;
    scanAt: number;
    decideAt: number;
    spy: { dir: number; chgPct: number } | null;
    entryMode: EngineMode | null;
    candidates: EngineCandidate[];
    positions: EnginePosition[];
    realized: number;
    unrealized: number;
    wins: number;
    losses: number;
  };
  log: { t: number; level: string; msg: string }[];
  /** The opening-bell engine's old clock. Dormant — kept for the journal. */
  schedule: { scan: string; entry: string; flatten: string };
  /** What the auto-trader is actually bound by: which session is open. */
  session: {
    now: "night" | "pre" | "rth" | "post" | null;
    label: string;
    /** Open AND enabled for the auto-trader. */
    tradable: boolean;
    premarket: boolean;
    afterHours: boolean;
    /** IBKR's 23x5 night session, 21:00-04:00 ET. E*TRADE never trades it. */
    overnight?: boolean;
    /** "HH:MM" when nothing is open, else null. */
    opens: string | null;
    hours: { night?: string; pre: string; rth: string; post: string };
  };
}

export interface EngineDay {
  key: string;
  mode: EngineMode | null;
  trades: number;
  wins: number;
  pnl: number;
  haltReason: string;
  positions: Pick<EnginePosition, "symbol" | "dir" | "qty" | "entry" | "exit" | "why" | "pnl" | "kind">[];
}

/** Said when the engine will not take this browser's sign-in, even renewed. */
export const SIGN_IN_ENDED = "Sign-in on this browser has ended. Sign out, then sign in again.";

async function engineFetch<T>(path: string, body?: unknown): Promise<T> {
  const { data } = await supabase.auth.getSession();
  let token = data.session?.access_token;
  if (!token) throw new Error("Not signed in");
  const ask = (t: string) =>
    fetch(`/engine-api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await ask(token);
  if (res.status === 401) {
    // The engine checks every token with the sign-in service, and that
    // refuses one whose session has ended — signed out on another device,
    // say — while this browser still holds it. Renew it once and ask again;
    // if that fails too, the engine is fine and it is the sign-in that is not.
    const renewed = await supabase.auth.refreshSession().catch(() => null);
    token = renewed?.data.session?.access_token;
    if (!token) throw new Error(SIGN_IN_ENDED);
    res = await ask(token);
    if (res.status === 401) throw new Error(SIGN_IN_ENDED);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Engine request failed (${res.status})`);
  return json as T;
}

export const getEngineStatus = () => engineFetch<EngineStatus>("/status");
export const getEngineHistory = () => engineFetch<EngineDay[]>("/history");
export const setEngineMode = (mode: EngineMode, confirm?: string) =>
  engineFetch<EngineStatus>("/mode", { mode, confirm });
export const setEngineConfig = (cfg: Partial<EngineConfig>) => engineFetch<EngineStatus>("/config", cfg);
export const killEngine = () => engineFetch<EngineStatus>("/kill", {});

/**
 * The auto-trader's own settings, as the engine's /config accepts them.
 *
 * autoPaper is the practice switch: the engine refuses it while a trade is
 * open, and going from practice to real money turns the auto-trader OFF so
 * that real orders always need a fresh, typed arm.
 */
export interface AutoSettings {
  autoPaper: boolean;
  autoPaperNotionalUsd: number;
  autoMaxNotionalUsd: number;
  autoMinProfitUsd: number;
  autoMaxSpreadPct: number;
  autoPremarket: boolean;
  autoAfterHours: boolean;
  autoOvernight: boolean;
}
export const setEngineAutoSettings = (cfg: Partial<AutoSettings>) =>
  engineFetch<EngineStatus>("/config", cfg);

/** Arm or disarm the auto-trader. Arming requires confirm: "AUTO". */
export const setEngineAuto = (enabled: boolean, confirm?: string) =>
  engineFetch<EngineStatus>("/auto", { enabled, confirm });

/** Which desk the auto-trader sends NEW trades to. An open position stays where it is. */
/**
 * Turn one desk on or off, leaving the other alone.
 *
 * This replaced setEngineAutoBroker, which sent a single autoBroker value —
 * so switching a desk on switched the other off, and only one account could
 * ever be working. The engine refuses to have both off: that is the auto
 * trader switched off while still claiming to be armed.
 */
export const setEngineAutoDesk = (broker: "ibkr" | "etrade", enabled: boolean) =>
  engineFetch<EngineStatus>("/config", {
    [broker === "ibkr" ? "autoDeskIbkr" : "autoDeskEtrade"]: enabled,
  });

/**
 * Switch one SIDE on or off. Long and short are independent: either can be
 * off, and both off means "look after what is open, start nothing new".
 *
 * The engine decides what happens when both are on — risers are tried first
 * and a faller only when none of them could be traded, and never while
 * anything is held long. None of that belongs in the browser; this sends one
 * flag and shows back what the engine says it now is.
 */
export const setEngineAutoSide = (side: "long" | "short", enabled: boolean) =>
  engineFetch<EngineStatus>("/config", {
    [side === "long" ? "autoAllowLongs" : "autoAllowShorts"]: enabled,
  });

/**
 * Switch borrowing on or off.
 *
 * Off, every trade is sized from cash the account actually holds. On, it is
 * sized from the broker's buying power, which is the leveraged figure, and the
 * difference is borrowed. The engine holds a loser for as long as it takes and
 * sets no stop loss, so a borrowed position is the one shape here that a
 * broker can close by force, at its own moment and its own price.
 *
 * Open positions are not touched either way: this changes the size of the NEXT
 * trade, nothing already on the books.
 */
export const setEngineAutoMargin = (enabled: boolean) =>
  engineFetch<EngineStatus>("/config", { autoUseMargin: enabled });

/** Close the auto position at market — with no stop, the only exit from a loser. */
/**
 * Close one desk's auto position. The desk is optional only while a single
 * position is open; with two the engine refuses to guess which one was meant.
 */
export const closeEngineAuto = (broker?: "ibkr" | "etrade") =>
  engineFetch<EngineStatus>("/auto/close", broker ? { broker } : {});
export const closeEnginePosition = (id: string) => engineFetch<EngineStatus>("/close", { id });

/** What a test push did, and when it did nothing, why. */
export type PushTestResult = {
  ok: boolean;
  sent: number;
  devices: number;
  dead: number;
  why: string[];
};

/**
 * Ring the owner's phones from here, by the same route a real alert takes.
 *
 * Not engineFetch: the engine answers 503 with the diagnosis in the body when
 * nothing was sent, and engineFetch turns every non-2xx into an Error holding
 * only `error`. The diagnosis is the entire point of the call, so throwing it
 * away would leave the button no more useful than no button.
 */
export async function testEnginePush(): Promise<PushTestResult> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Not signed in");
  const res = await fetch("/engine-api/push/test", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const json = (await res.json().catch(() => ({}))) as Partial<PushTestResult> & { error?: string };
  // 401/403 carry `error` and no `why`: the session lapsed, or this is not the
  // control account. Either is worth saying in those words.
  if (!json.why && json.error) {
    return { ok: false, sent: 0, devices: 0, dead: 0, why: [json.error] };
  }
  return {
    ok: json.ok === true,
    sent: Number(json.sent) || 0,
    devices: Number(json.devices) || 0,
    dead: Number(json.dead) || 0,
    why: Array.isArray(json.why) ? json.why.map(String) : [],
  };
}
