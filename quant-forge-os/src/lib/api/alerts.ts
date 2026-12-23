// Client for the TradeScope alerts engine (Express on the VPS, port 3100).
// nginx exposes it same-origin at nassphx.com/ts-api → 127.0.0.1:3100/api,
// and vite proxies /ts-api → https://nassphx.com in dev. Same-origin means no
// CORS and no cross-domain cookie issues. Data source: Yahoo Finance + Finnhub;
// news sentiment via Claude. The engine re-scans the whole market every ~10 min.

const TS_BASE = "/ts-api";

async function ts<T>(path: string): Promise<T> {
  const res = await fetch(`${TS_BASE}${path}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`TradeScope ${path} failed (${res.status})`);
  return res.json() as Promise<T>;
}

export interface AlertNews {
  sentiment: "Bullish" | "Bearish" | "Neutral" | string;
  engine: string;
  reason: string;
  score: number;
  headline: string;
  source: string;
  url: string;
  when: string;
  count: number;
}

export type AlertSide = "LONG" | "SHORT";

export interface TsAlert {
  id: number;
  symbol: string;
  timeframe: string;
  score: number;
  rsi: number;
  adx: number;
  relVol: number;
  atrPct: number;
  reasons: string[];
  /**
   * Direction of the setup. Absent on payloads from engine builds before the
   * short side existed, which were long-only, so absent means LONG.
   */
  side?: AlertSide;
  /** Signal entry price (buy for a LONG, sell-short for a SHORT). */
  entry: number;
  /** Profit target. Above entry for a LONG, below for a SHORT; targetPct is negative for a SHORT. */
  target: number;
  /** Current (possibly trailed) stop. Below entry for a LONG, above for a SHORT; stopPct is positive for a SHORT. */
  stop: number;
  /** Original stop at signal time — the right one for a fresh bracket. */
  stop0?: number;
  targetPct: number;
  stopPct: number;
  riskReward: number;
  news?: AlertNews;
  status: string;
  openedAt: string;
  // present only on closed alerts:
  closedAt?: string;
  closePrice?: number;
  /** Signed profit %: positive is a win on BOTH sides (engine flips the sign for shorts). */
  resultPct?: number;
}

export interface TsAlertsResponse {
  updated: string;
  minScore: number;
  scanned: number;
  marketOpen: boolean;
  stats: { wins: number; losses: number; scratches: number };
  bestTrade: TsAlert | null;
  alerts: TsAlert[];
  closed: TsAlert[];
  /**
   * SPY regime on completed daily bars (close > EMA50 = ok; strong = also EMA20 >
   * EMA50; strongDown = the mirror). Engines from 2026-12-22 (mode "daily-swing")
   * gate on it: LONG only when strong, SHORT only when strongDown, nothing while
   * mixed. Optional: older engine builds do not send it.
   */
  regime?: { ok: boolean; strong: boolean; strongDown?: boolean; checkedAt?: string | null };
  /** "daily-swing" from 2026-12-22: completed daily bars, positions held up to holdSessions sessions. */
  mode?: string;
  holdSessions?: number;
  regimeGate?: { long: string; short: string };
  /**
   * Which session the live prices belong to: pre-market, regular hours,
   * after-hours, or null when the market is shut. Absent on engines older than
   * 2026-12-23 — fall back to `marketOpen`, which only knows regular hours.
   */
  session?: "pre" | "rth" | "post" | null;
  /**
   * Whether the engine is issuing NEW alerts right now. It issues only inside
   * `issueWindow` — "04:00-20:00 ET" since 2026-12-23 (every session the market
   * trades in), "09:45-15:45 ET" on older builds. Open alerts are managed
   * whenever a session is open. Absent on engines older than 2026-12-03 (treat
   * as unknown, not false).
   */
  issuing?: boolean;
  issueWindow?: string;
  /** Most open alerts per side (3 → up to 3 long + 3 short). */
  maxPerSide?: number;
}

export interface TsQuote {
  symbol: string;
  name: string;
  price: number;
  changePct: number;
  live: boolean;
  /** "PRE" | "REGULAR" | "POST" — which session `price` belongs to. */
  session?: string;
}

export interface TsBacktest {
  trades: number;
  winRate: number;
  profitFactor: number;
  expectancyR: number;
  avgWinR: number;
  avgLossR: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  maxConsecLosses: number;
  riskPerTrade: number;
  symbols: number;
  updated: string;
}

export interface TsIndexBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface TsIndex {
  symbol: string;
  name: string;
  timeframe: string;
  price: number;
  changePct: string | number;
  series: TsIndexBar[];
}

export interface TsAdhocQuote {
  symbol: string;
  price: number | null;
  changePct: number | null;
  session: string | null;
}

/** On-demand quotes for symbols outside the scanner universe (held ETFs etc). */
export const getTsSymbolQuotes = (symbols: string[]) =>
  ts<{ updated: string; quotes: TsAdhocQuote[] }>(
    `/quote?symbols=${encodeURIComponent(symbols.join(","))}`
  );

export const getTsAlerts = () => ts<TsAlertsResponse>("/alerts");
export const getTsQuotes = () => ts<{ updated: string; quotes: TsQuote[] }>("/quotes");
export const getTsBacktest = () => ts<TsBacktest>("/backtest");
export const getTsCharts = () => ts<{ updated: string; indices: TsIndex[] }>("/charts");

/** Side of an alert; absent = LONG (pre-short engine builds were long-only). */
export const alertSide = (a: Pick<TsAlert, "side">): AlertSide => (a.side === "SHORT" ? "SHORT" : "LONG");
/** +1 for a LONG, -1 for a SHORT: multiplies a price move into "move in the trade's favour". */
export const alertDir = (a: Pick<TsAlert, "side">): 1 | -1 => (alertSide(a) === "SHORT" ? -1 : 1);

/**
 * The stop to use when opening a fresh bracket from an alert. The live `stop`
 * may have trailed PAST entry on a winning trade (above entry for a long, below
 * for a short), which is invalid as an initial stop-loss, so prefer the
 * original `stop0` when present.
 */
export function bracketStop(a: TsAlert): number {
  const s = a.stop0 && a.stop0 > 0 ? a.stop0 : a.stop;
  if (!(s > 0) || !(a.entry > 0)) return 0;
  // A long's protective stop sits below entry, a short's above; anything else
  // is bad data and must not become a live order.
  return alertSide(a) === "SHORT" ? (s > a.entry ? s : 0) : (s < a.entry ? s : 0);
}

/**
 * The silent quality gate: a setup is WORKING while the live price is at or
 * beyond entry in the trade's direction, or has retraced less than 15% of the
 * entry→stop distance against it. Unknown price counts as working. Mirrored
 * exactly for a short: "beyond entry" means at/below it, and the retrace is
 * measured upward toward the stop above.
 */
export function isWorking(a: TsAlert, now?: number | null): boolean {
  if (now == null || now <= 0) return true;
  const dir = alertDir(a);
  if (dir * (now - a.entry) >= 0) return true;
  const span = dir * (a.entry - a.stop); // entry→stop distance, positive for either side
  if (span <= 0) return true;
  return (dir * (a.entry - now)) / span < 0.15;
}

/** Signed progress of the live price in the trade's favour, as a fraction of entry. Used to rank cards. */
export const alertProgress = (a: TsAlert, now?: number | null): number =>
  (alertDir(a) * ((now ?? a.entry) - a.entry)) / a.entry;

/** The issue window as a person reads it. Unknown strings are shown as sent. */
export const issueWindowText = (w?: string): string =>
  !w || w === "09:45-15:45 ET" ? "9:45 AM – 3:45 PM ET"
    : w === "04:00-20:00 ET" ? "4:00 AM – 8:00 PM ET"
      : w;

/** Which session is live, for a badge. Older engines only report regular hours. */
export function sessionState(d: Pick<TsAlertsResponse, "session" | "marketOpen">):
  { label: string; live: boolean; tone: "bull" | "info" | "off" } {
  const s = d.session;
  if (s === "pre") return { label: "Pre-market", live: true, tone: "info" };
  if (s === "post") return { label: "After-hours", live: true, tone: "info" };
  if (s === "rth") return { label: "Market Open", live: true, tone: "bull" };
  if (s === null) return { label: "Market Closed", live: false, tone: "off" };
  return d.marketOpen
    ? { label: "Market Open", live: true, tone: "bull" }
    : { label: "Market Closed", live: false, tone: "off" };
}
