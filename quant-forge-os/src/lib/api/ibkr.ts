import { isRuntimeTradingAllowed, TRADING_DISABLED_MESSAGE } from "@/lib/trade-guard";
import { keptOrderList, standingBook } from "@/lib/trade-merge";

// IBKR Client Portal Gateway API layer.
// Dev: requests go through the vite proxy at /ibkr (see vite.config.ts).
// Prod: requests go directly to the gateway proxy (backend.nassphx.com) with
// cross-site cookies (SameSite=None, rewritten by server-proxy.cjs on the VPS).

const GATEWAY_URL: string =
  import.meta.env.VITE_IBKR_GATEWAY_URL ?? "https://backend.nassphx.com";
const BASE = import.meta.env.DEV ? "/ibkr" : `${GATEWAY_URL}/v1/api`;

/**
 * Where the user logs into the IBKR gateway (opens in a new tab).
 *
 * The login path, not the bare host. The host answers with a 302 to exactly
 * this path, so following it costs a round trip and lands in the same place —
 * but the page it lands on builds its form in JavaScript and pulls that
 * JavaScript from a RELATIVE src, `lib/xyz.bundle.min.js`. Served from
 * /sso/Login that resolves to /sso/lib/… and returns the bundle; resolved
 * against the host root it becomes /lib/… , which the gateway answers with a
 * redirect. A login page that loaded its stylesheet and not its bundle renders
 * the shell with no form on it at all, which is a page that cannot be used and
 * does not say so. Naming the path leaves nothing to resolve.
 */
export const GATEWAY_LOGIN_URL = `${GATEWAY_URL}/sso/Login`;

// The account this instance trades. Pinned by VITE_IBKR_ACCOUNT_ID when set
// (the owner's build); otherwise auto-detected from /iserver/accounts, i.e.
// "whoever logged into THIS gateway" — which is what lets one build serve a
// different client on their own gateway/proxy instance.
const ENV_ACCOUNT: string = import.meta.env.VITE_IBKR_ACCOUNT_ID ?? "";
const ACCOUNT_KEY = "nova_ibkr_account";
let CURRENT_ACCOUNT = ENV_ACCOUNT;

// Restore the account this browser already learned, the way etrade.ts does.
//
// Without this the module starts blank on every reload and gets its account
// from exactly two places: adoptDetectedAccount(), which only fires when
// initBrokerage()'s own probe returned 200, and TradingProvider, which pushes
// the account through the ACTIVE-broker facade — so with E*TRADE selected the
// push lands in etrade.ts and IBKR is left with "". That was invisible while
// one desk was on screen at a time. Now both report side by side, and a blank
// account turns `/portfolio/{acct}/positions/0` into `/portfolio//positions/0`,
// which the gateway answers 400 — the trader's real shares vanish from the
// page while the same browser on another machine, where IBKR happened to be
// the selected desk, still shows them. Read it back here and IBKR stands up
// its own account whichever desk the trader last picked.
if (typeof window !== "undefined" && !CURRENT_ACCOUNT) {
  try { CURRENT_ACCOUNT = localStorage.getItem(ACCOUNT_KEY) ?? ""; } catch { /* private mode */ }
}

export function setIBKRAccount(id: string) {
  if (id) CURRENT_ACCOUNT = id;
}

/** Adopt the account the gateway reports (no-op when pinned by env). */
function adoptDetectedAccount(json: any) {
  if (ENV_ACCOUNT) return;
  const acct: string | undefined = json?.selectedAccount || json?.accounts?.[0];
  if (!acct || acct === CURRENT_ACCOUNT) return;
  CURRENT_ACCOUNT = acct;
  if (typeof window !== "undefined") {
    try { localStorage.setItem(ACCOUNT_KEY, acct); } catch { /* private mode */ }
    window.dispatchEvent(new CustomEvent("nova:ibkr-account", { detail: acct }));
  }
}

export function getIBKRAccount() {
  return CURRENT_ACCOUNT;
}

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

function rawFetch(path: string, options?: RequestInit) {
  return fetch(`${BASE}${path}`, {
    ...options,
    credentials: "include",
    mode: "cors",
    headers: {
      ...(options?.body ? { "Content-Type": "application/json" } : {}),
      ...options?.headers,
    },
  });
}

export interface AuthStatus {
  authenticated: boolean;
  connected: boolean;
  competing: boolean;
}

// IBKR CP has two subsystems that each need a one-time init call:
//   - /iserver/accounts  → REQUIRED before any /iserver/* market-data call.
//     Skip it and the gateway returns 400 on snapshot/history — even for a
//     fully authenticated session. This must run regardless of what
//     /iserver/auth/status reports (that flag can lag behind a working SSO
//     session, so we never gate the prime on it).
//   - /portfolio/accounts → primes /portfolio/* (summary, positions); best-effort.
let brokerageReady = false;
let brokeragePromise: Promise<void> | null = null;
let reauthTried = false;
async function initBrokerage() {
  if (brokerageReady) return;
  if (!brokeragePromise) {
    brokeragePromise = (async () => {
      try {
        let r = await rawFetch("/iserver/accounts");
        // After an SSO login the /portfolio/* session works, but the iserver
        // (trading + market-data) session is often NOT live yet — /iserver/accounts
        // and every /iserver/marketdata/* call then return 400. /iserver/reauthenticate
        // brings the brokerage session up; it comes up asynchronously, so poll
        // /iserver/accounts a few times (tickle in between) until it succeeds.
        if (!r.ok && !reauthTried) {
          reauthTried = true;
          // "no bridge" means the brokerage session was never INITIALIZED
          // (only the SSO + portfolio session exist). ssodh/init with
          // compete:true creates/takes-over the brokerage session; then
          // reauthenticate + tickle bring the market-data bridge up. Poll
          // /iserver/accounts until it succeeds (session comes up async).
          await rawFetch("/iserver/auth/ssodh/init", {
            method: "POST",
            body: JSON.stringify({ publish: true, compete: true }),
          }).catch(() => {});
          await rawFetch("/iserver/reauthenticate", { method: "POST" }).catch(() => {});
          for (let i = 0; i < 6 && !r.ok; i++) {
            await new Promise((res) => setTimeout(res, 2000));
            await rawFetch("/tickle", { method: "POST" }).catch(() => {});
            r = await rawFetch("/iserver/accounts");
          }
        }
        rawFetch("/portfolio/accounts").catch(() => {}); // best-effort prime
        if (r.ok) {
          brokerageReady = true;
          adoptDetectedAccount(await r.json().catch(() => null));
        }
      } catch {
        /* retried on next call */
      }
    })();
  }
  await brokeragePromise;
  brokeragePromise = null; // allow a retry next call if it didn't take
}

/**
 * Make sure we know the account number before anything that needs it goes out.
 *
 * initBrokerage() adopts the account as a side effect, but only when ITS probe
 * came back 200 — and it gives up after a handful of reauth attempts. Anything
 * that embeds the account then fails in a way that reads like a different
 * problem than it is: a path with an empty account segment is a flat 400 from
 * the gateway ("positions are not shown — IBKR did not answer"), and the order
 * calls refuse with "log in to the gateway" at a gateway that is already
 * logged in. One cheap re-ask fixes both, because /iserver/accounts answers
 * fine on a live session even when the brokerage bridge is still coming up.
 */
let accountPromise: Promise<void> | null = null;
async function resolveAccount(): Promise<void> {
  if (CURRENT_ACCOUNT) return;
  if (!accountPromise) {
    accountPromise = (async () => {
      const r = await rawFetch("/iserver/accounts").catch(() => null);
      if (r?.ok) adoptDetectedAccount(await r.json().catch(() => null));
    })();
  }
  try {
    await accountPromise;
  } finally {
    accountPromise = null; // allow a retry on the next call if it didn't take
  }
}

async function bootstrapSession(): Promise<boolean> {
  // 1. Existing session?
  try {
    const res = await rawFetch("/iserver/auth/status", { method: "POST" });
    if (res.ok) {
      const st = (await res.json()) as AuthStatus;
      if (st.authenticated) {
        await initBrokerage();
        return true;
      }
      // Session exists but idle → try to re-activate it.
      if (st.connected) {
        const init = await rawFetch("/iserver/auth/ssodh/init", {
          method: "POST",
          body: JSON.stringify({ publish: true, compete: true }),
        });
        if (init.ok) {
          const j = await init.json().catch(() => null);
          if (j?.authenticated) {
            await initBrokerage();
            return true;
          }
        }
      }
    }
  } catch {
    /* fall through */
  }
  return false;
}

let sessionPromise: Promise<boolean> | null = null;
let lastForcedBootstrapAt = 0;

/** Make sure we have an authenticated brokerage session. */
export async function ensureSession(force = false): Promise<boolean> {
  if (force) {
    // FLAP GUARD: with many pollers running (quotes every second, several
    // pages/devices), ONE transient 401 used to force an ssodh/init — which
    // itself bounces the session for a moment and 401s every other in-flight
    // call, which then also forced a re-init… a self-sustaining storm that
    // made the badge flip red seconds after connecting. Allow at most one
    // forced re-bootstrap per minute; everyone else rides the current session.
    const now = Date.now();
    if (now - lastForcedBootstrapAt < 60_000) {
      if (sessionPromise) return sessionPromise;
      // no in-flight bootstrap — fall through as a NON-forced ensure
    } else {
      lastForcedBootstrapAt = now;
      sessionPromise = null;
      brokerageReady = false;
      brokeragePromise = null;
      reauthTried = false;
    }
  }
  if (!sessionPromise) sessionPromise = bootstrapSession();
  const ok = await sessionPromise;
  if (!ok) sessionPromise = null; // allow a retry on the next call
  return ok;
}

/** Keepalive ping. The gateway drops idle sessions after a few minutes. */
export async function tickle() {
  const res = await rawFetch("/tickle", { method: "POST" });
  if (!res.ok) throw new Error(`Tickle failed: ${res.status}`);
  return res.json();
}

let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

// Tickle, and if the session went idle anyway, revive it in place
// (ssodh/init + reauthenticate) so the user never has to click reconnect.
// Two strikes before reviving — a single dropped tickle is normal noise.
let tickleFails = 0;
async function pingOrRevive(onRevived?: () => void) {
  try {
    await tickle();
    tickleFails = 0;
  } catch {
    tickleFails++;
    if (tickleFails < 2) return;
    const ok = await ensureSession(true).catch(() => false);
    if (ok) {
      tickleFails = 0;
      onRevived?.();
    }
  }
}

/** Start a background tickle every 60s. Safe to call multiple times. */
export function startSessionKeepalive(onRevived?: () => void) {
  if (keepaliveTimer || typeof window === "undefined") return;
  keepaliveTimer = setInterval(() => {
    pingOrRevive(onRevived);
  }, 60_000);
  // Browsers throttle background-tab timers to a crawl, so the interval above
  // effectively stops while the user is on another tab. The moment the tab is
  // foregrounded again, ping/revive immediately instead of waiting a minute.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") pingOrRevive(onRevived);
  });
}

// STICKY STATUS: during an ssodh/init the gateway reports unauthenticated for
// a few seconds even though the session is fine — flipping the whole UI red.
// Hold the last-known-good status through short blips; a REAL logout persists
// past the window and shows red ~90s later, which is an acceptable trade.
let lastAuthOkAt = 0;
export async function getAuthStatus(): Promise<AuthStatus> {
  const sticky = Date.now() - lastAuthOkAt < 90_000;
  let st: AuthStatus | null = null;
  try {
    const res = await rawFetch("/iserver/auth/status", { method: "POST" });
    if (res.ok) st = (await res.json()) as AuthStatus;
  } catch {
    /* transient network error — treat like a blip */
  }
  if (st?.authenticated) {
    lastAuthOkAt = Date.now();
    return st;
  }
  if (sticky) {
    return { ...(st ?? {}), authenticated: true, connected: true, competing: false } as AuthStatus;
  }
  return st ?? { authenticated: false, connected: false, competing: false };
}

// ---------------------------------------------------------------------------
// Core request helper
// ---------------------------------------------------------------------------

async function ibkr<T>(path: string, options?: RequestInit): Promise<T> {
  await ensureSession();
  // Prime /iserver/accounts before any data request. Runs once (guarded by
  // brokerageReady). Without this, /iserver/marketdata/* returns 400 even
  // though /portfolio/* works — which is why quotes/charts were blank while
  // the account summary loaded.
  await initBrokerage();

  // Callers build `/portfolio/${CURRENT_ACCOUNT}/…` BEFORE this runs; on the
  // very first call of an auto-detected instance the account was still "" and
  // the path has an empty segment ("//"). Patch it in now that we know it —
  // asking the gateway outright if initBrokerage() did not come back with one,
  // because sending the gap costs a 400 and the page then reports the whole
  // desk as down.
  if (path.includes("//")) {
    if (!CURRENT_ACCOUNT) await resolveAccount();
    if (CURRENT_ACCOUNT) path = path.replace("//", `/${CURRENT_ACCOUNT}/`);
  }

  let res = await rawFetch(path, options);

  // Auth expired mid-session → re-bootstrap once and retry.
  if (res.status === 401 || res.status === 403) {
    const ok = await ensureSession(true);
    if (!ok) {
      throw new Error(
        "Not logged in to IBKR. Open the gateway and log in first."
      );
    }
    res = await rawFetch(path, options);
  }

  if (!res.ok) {
    const text = await res.text();
    // After any session re-init the gateway forgets the SELECTED account and
    // order endpoints 400 with "accountId is not valid" until /iserver/accounts
    // is fetched again. Re-prime and retry once, invisibly.
    if (res.status === 400 && text.includes("accountId is not valid")) {
      const pr = await rawFetch("/iserver/accounts").catch(() => null);
      if (pr?.ok) adoptDetectedAccount(await pr.json().catch(() => null));
      res = await rawFetch(path, options);
      if (res.ok) return res.json();
    }
    if (res.status === 500 && text.includes("not logged in")) {
      sessionPromise = null;
      throw new Error("Not logged in to IBKR. Open the gateway and log in first.");
    }
    throw new Error(`IBKR ${path} → ${res.status}: ${text.slice(0, 300)}`);
  }

  return res.json();
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function parseIBKRNum(val: unknown): number {
  if (typeof val === "number") return val;
  if (!val || typeof val !== "string") return 0;
  // Strip change-direction prefixes like 'C', 'H', 'L' and thousands commas.
  const clean = val.replace(/^[A-Z]/, "").replace(/,/g, "");
  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
}

// Volume comes back formatted ("12.3M"); expand K/M/B suffixes.
function parseVolume(val: unknown): number {
  if (typeof val === "number") return val;
  if (!val || typeof val !== "string") return 0;
  const m = val.replace(/,/g, "").match(/^([\d.]+)\s*([KMB])?$/i);
  if (!m) return 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[m[2]?.toUpperCase() as "K" | "M" | "B"] ?? 1;
  return Math.round(parseFloat(m[1]) * mult);
}

// ---------------------------------------------------------------------------
// Contract-ID (conid) resolution — resolved live from IBKR, cached locally.
// ---------------------------------------------------------------------------

// Verified US-listing conids (from /iserver/secdef/search results saved in
// repo) used to seed the cache so the UI has data before the first resolve.
const VERIFIED_CONIDS: Record<string, number> = {
  AAPL: 265598,
  MSFT: 272093,
  NVDA: 4815747,
  GOOGL: 208813719,
  GOOG: 208813720,
  AMZN: 3691937,
  META: 107113386,
  TSLA: 76792991,
  NFLX: 15124833,
  AMD: 4391,
  V: 49462172,
  JPM: 1520593,
};

const CONID_CACHE_KEY = "nova_conids_v2";

const conidCache = new Map<string, number>(Object.entries(VERIFIED_CONIDS));

function loadConidCache() {
  if (typeof window === "undefined") return;
  try {
    const saved = JSON.parse(localStorage.getItem(CONID_CACHE_KEY) ?? "{}");
    for (const [sym, conid] of Object.entries(saved)) {
      if (typeof conid === "number") conidCache.set(sym, conid);
    }
  } catch {
    /* corrupt cache — ignore */
  }
}
loadConidCache();

function saveConidCache() {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      CONID_CACHE_KEY,
      JSON.stringify(Object.fromEntries(conidCache))
    );
  } catch {
    /* quota — ignore */
  }
}

/** Bulk-resolve symbols to their US-listing conid via /trsrv/stocks. */
export async function resolveConids(
  symbols: string[]
): Promise<Record<string, number>> {
  const unique = [...new Set(symbols.map((s) => s.toUpperCase()))];
  const missing = unique.filter((s) => !conidCache.has(s));

  if (missing.length > 0) {
    try {
      const data = await ibkr<Record<string, any[]>>(
        `/trsrv/stocks?symbols=${encodeURIComponent(missing.join(","))}`
      );
      for (const sym of missing) {
        for (const entry of data?.[sym] ?? []) {
          const us = (entry.contracts ?? []).find((c: any) => c.isUS);
          if (us?.conid) {
            conidCache.set(sym, us.conid);
            break;
          }
        }
      }
      saveConidCache();
    } catch (err) {
      console.warn("conid bulk resolve failed:", err);
    }
  }

  const out: Record<string, number> = {};
  for (const sym of unique) {
    const conid = conidCache.get(sym);
    if (conid) out[sym] = conid;
  }
  return out;
}

/** Resolve one symbol; falls back to /iserver/secdef/search. */
export async function getConid(symbol: string): Promise<number | null> {
  const sym = symbol.toUpperCase();
  const cached = conidCache.get(sym);
  if (cached) return cached;

  const bulk = await resolveConids([sym]);
  if (bulk[sym]) return bulk[sym];

  try {
    const search = await ibkr<any[]>(
      `/iserver/secdef/search?symbol=${encodeURIComponent(sym)}&name=false&secType=STK`
    );
    const hit = (search ?? []).find(
      (r) => r.symbol?.toUpperCase() === sym && Number(r.conid) > 0
    );
    if (hit) {
      const conid = Number(hit.conid);
      conidCache.set(sym, conid);
      saveConidCache();
      return conid;
    }
  } catch (err) {
    console.warn(`secdef search failed for ${sym}:`, err);
  }
  return null;
}

// US primary listing exchanges — used to keep search results to instruments
// the app can actually trade/quote (avoids foreign dupes like MEXI/EBS/TSE).
const US_EXCHANGES = /\b(NASDAQ|NYSE|ARCA|AMEX|BATS|IEX|PINK|NMS|NYSENAT)\b/i;

/** Free-text search for US symbols/companies (for the search bar). */
export async function searchSymbols(query: string) {
  const results = await ibkr<any[]>(
    `/iserver/secdef/search?symbol=${encodeURIComponent(query)}&name=true&secType=STK`
  );
  return (results ?? [])
    .filter((r) => Number(r.conid) > 0)
    .map((r) => ({
      conid: Number(r.conid),
      symbol: r.symbol as string,
      name: (r.companyName ?? r.companyHeader ?? r.symbol) as string,
      exchange: (r.companyHeader?.match(/\(([^)]+)\)\s*$/)?.[1] ?? "") as string,
    }))
    // Keep only US-listed matches (or ones with no exchange tag, e.g. exact
    // ticker hits), so a US ticker never resolves to a foreign instrument.
    .filter((r) => !r.exchange || US_EXCHANGES.test(r.exchange));
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export async function getAccountSummary() {
  const data = await ibkr<Record<string, { amount: number; currency: string }>>(
    `/portfolio/${CURRENT_ACCOUNT}/summary`
  );
  return {
    netLiquidation: parseIBKRNum(data["netliquidation"]?.amount),
    buyingPower: parseIBKRNum(data["buyingpower"]?.amount),
    availableFunds: parseIBKRNum(data["availablefunds"]?.amount),
    initMarginReq: parseIBKRNum(data["initmarginreq"]?.amount),
    maintMarginReq: parseIBKRNum(data["maintmarginreq"]?.amount),
    excessLiquidity: parseIBKRNum(data["excessliquidity"]?.amount),
    totalCash: parseIBKRNum(data["totalcashvalue"]?.amount),
    unrealizedPnl: parseIBKRNum(data["unrealizedpnl"]?.amount),
    realizedPnl: parseIBKRNum(data["realizedpnl"]?.amount),
  };
}

/**
 * What IBKR itself says this account has realized today, after commissions —
 * or null when it does not say.
 *
 * From the LEDGER, not the summary. `realizedPnl` above reads a `realizedpnl`
 * key that the summary does not have (133 keys on 23 Dec 2026, none of them a
 * P&L), so it is always 0 — and the Analysis page printed that 0 as "IBKR
 * account realized P&L (today, their number): +$0.00" on a morning the account
 * had made $336.85. The ledger carries the figure, per currency and in base.
 *
 * null rather than 0 when the key is missing, so a page can tell "IBKR says
 * nothing" from "IBKR says nothing was made".
 */
export async function getRealizedToday(): Promise<number | null> {
  const data = await ibkr<Record<string, { realizedpnl?: unknown } | undefined>>(
    `/portfolio/${CURRENT_ACCOUNT}/ledger`
  );
  const raw = data?.BASE?.realizedpnl ?? data?.USD?.realizedpnl;
  if (raw === undefined || raw === null || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseIBKRNum(raw);
  return Number.isFinite(n) ? n : null;
}

export interface Position {
  conid: number;
  symbol: string;
  name: string;
  quantity: number;
  entryPrice: number;
  currentPrice: number;
  marketValue: number;
  pnl: number;
  pnlPct: number;
  side: "LONG" | "SHORT";
  sector: string;
  assetClass: string;
}

let lastPosInvalidateAt = 0;

export async function getPositions(): Promise<Position[]> {
  // The gateway CACHES /portfolio positions — a limit order that fills minutes
  // after placement kept showing the stale lot (old qty/avg). Refresh the
  // gateway cache at most once a minute so fills propagate quickly.
  if (Date.now() - lastPosInvalidateAt > 60_000) {
    lastPosInvalidateAt = Date.now();
    await invalidatePositionsCache();
  }
  // The endpoint pages 30 positions at a time; walk pages until one is short.
  const raw: any[] = [];
  for (let page = 0; page < 20; page++) {
    const chunk = await ibkr<any[]>(
      `/portfolio/${CURRENT_ACCOUNT}/positions/${page}`
    );
    if (!chunk?.length) break;
    raw.push(...chunk);
    if (chunk.length < 30) break;
  }

  return raw
    .filter((p) => p.position !== 0)
    .map((p) => {
      const avgCost = parseIBKRNum(p.avgCost);
      const mktPrice = parseIBKRNum(p.mktPrice);
      const isLong = p.position > 0;
      // For shorts, a falling price is a GAIN — flip the sign so % matches P&L.
      const pnlPct =
        avgCost > 0 ? (isLong ? 1 : -1) * ((mktPrice - avgCost) / avgCost) * 100 : 0;
      return {
        conid: p.conid,
        symbol: p.ticker ?? p.contractDesc,
        name: p.contractDesc,
        quantity: p.position,
        entryPrice: avgCost,
        currentPrice: mktPrice,
        marketValue: parseIBKRNum(p.mktValue),
        pnl: parseIBKRNum(p.unrealizedPnl),
        pnlPct,
        side: isLong ? ("LONG" as const) : ("SHORT" as const),
        sector: p.sector ?? "",
        assetClass: p.assetClass ?? "STK",
      };
    });
}

/** The gateway caches /portfolio positions; call this after trading. */
export async function invalidatePositionsCache() {
  try {
    await ibkr(`/portfolio/${CURRENT_ACCOUNT}/positions/invalidate`, {
      method: "POST",
    });
  } catch {
    /* non-fatal — data is just up to ~1 min stale */
  }
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export type OrderStatus = "Working" | "Filled" | "Canceled" | "Rejected";

function mapStatus(s: string): OrderStatus {
  if (["Submitted", "PreSubmitted", "PendingSubmit"].includes(s)) return "Working";
  if (s === "Filled") return "Filled";
  if (["Cancelled", "PendingCancel"].includes(s)) return "Canceled";
  return "Rejected";
}

export async function getOrders() {
  const data = await ibkr<{ orders: any[] }>("/iserver/account/orders");
  return (data?.orders ?? []).map((o) => ({
    orderId: o.orderId,
    conid: Number(o.conid) || 0,
    symbol: o.ticker ?? o.symbol,
    side: o.side === "B" || o.side === "BUY" ? "BUY" : "SELL",
    type: o.orderType,
    quantity: parseIBKRNum(o.totalSize),
    filled: parseIBKRNum(o.filledQuantity),
    // Stop orders keep their trigger in auxPrice/stop_price, not price.
    price: parseIBKRNum(o.price ?? o.auxPrice ?? o.stop_price ?? o.stopPrice ?? o.avgPrice),
    status: mapStatus(o.status),
    rawStatus: o.status,
    tif: (o.timeInForce ?? o.tif ?? "") as string,
    avgPrice: parseIBKRNum(o.avgPrice),
    // The same three fields E*TRADE's layer carries, so one Orders page can
    // read both desks. IBKR does not label a sale as opening or closing — it
    // works that out from the position — so action mirrors side here rather
    // than inventing a distinction the broker never made.
    action: o.side === "B" || o.side === "BUY" ? "BUY" : "SELL",
    session: o.outsideRth ? "EXTENDED" : "REGULAR",
    // Commission arrives with the execution, not the order.
    fees: 0,
    // The reference this app (nova-…) or the auto-trader (auto-…) put on the
    // order. Its executions carry the same one, which is how a fill is traced
    // back to its order when the execution has not been seen live.
    orderRef: String(o.order_ref ?? ""),
    // NOT always when it filled: for an order that rested before trading this
    // is when it was submitted (a limit sale placed 00:54 ET and filled 03:14
    // says 00:54). Good enough to say which day, not to order fills by.
    timeMs: Number(o.lastExecutionTime_r) || 0,
    time: new Date(o.lastExecutionTime_r ?? Date.now()).toLocaleTimeString(
      "en-US",
      { hour: "2-digit", minute: "2-digit" }
    ),
  }));
}

// How long the last order list that had orders in it may stand in for a read
// that failed or came back empty (see getOrdersForFills).
const ORDERS_STAND_IN_MS = 120_000;

let ordersKept: { at: number; account: string; rows: Awaited<ReturnType<typeof getOrders>> } | null = null;

/**
 * The order list, for finding the fills the executions endpoint has not
 * listed yet — and for nothing else: what this returns may be two minutes
 * old, which an Orders page must never show.
 *
 * The gateway answers this endpoint with an empty list when it has only just
 * been woken, and refuses it when it is asked too often. Either way every
 * fill known from the order list alone dropped out of the day's figure for
 * that poll and came back on the next, with nothing on the page to say so.
 * What an order has filled does not go back down, so the last list that had
 * orders in it stands in for a couple of minutes. Throws when the read
 * failed and there is nothing to stand on.
 */
export async function getOrdersForFills(): Promise<Awaited<ReturnType<typeof getOrders>>> {
  let answer: Awaited<ReturnType<typeof getOrders>> | null = null;
  let failure: unknown = null;
  try {
    answer = await getOrders();
  } catch (e) {
    failure = e;
  }
  // Only a kept list that had orders in it: an empty one is nothing to stand on.
  const kept = keptOrderList(ordersKept, CURRENT_ACCOUNT, Date.now(), ORDERS_STAND_IN_MS);
  const stand = standingBook(kept, answer);
  if (!stand) throw failure ?? new Error("The order list could not be read");
  if (stand.fresh) ordersKept = { at: Date.now(), account: CURRENT_ACCOUNT, rows: stand.orders };
  return stand.orders;
}

// The gateway answers order submissions with one or more confirmation
// questions ("You are about to place a market order...", price-cap warnings,
// etc). Each must be confirmed via /iserver/reply/{id} or the order is
// silently dropped — without this loop NOTHING ever reaches IBKR.
async function submitOrders(orders: Record<string, unknown>[]) {
  let response: any = await ibkr(
    `/iserver/account/${CURRENT_ACCOUNT}/orders`,
    { method: "POST", body: JSON.stringify({ orders }) }
  );

  for (let i = 0; i < 8; i++) {
    const first = Array.isArray(response) ? response[0] : response;
    if (!first) throw new Error("Empty response from IBKR order endpoint");

    if (first.order_id) {
      return {
        orderId: String(first.order_id),
        status: (first.order_status ?? "Submitted") as string,
      };
    }
    if (first.error) throw new Error(String(first.error));
    if (first.id) {
      // Confirmation question → answer yes and re-inspect.
      response = await ibkr(`/iserver/reply/${first.id}`, {
        method: "POST",
        body: JSON.stringify({ confirmed: true }),
      });
      continue;
    }
    throw new Error(`Unexpected IBKR order response: ${JSON.stringify(first).slice(0, 200)}`);
  }
  throw new Error("Order not confirmed after 8 attempts");
}

export interface PlaceOrderParams {
  symbol: string;
  /** Trade this exact contract (e.g. an option conid) instead of resolving the stock symbol. */
  conid?: number;
  side: "BUY" | "SELL";
  quantity: number;
  /** MIT = Market-If-Touched: the moment the price touches `price`, a MARKET
   *  order fires — fill guaranteed (RTH only; IBKR has no MIT outside RTH). */
  orderType: "MKT" | "LMT" | "STP" | "MIT";
  /** Limit price (LMT) or trigger price (STP / MIT). */
  price?: number;
  /** Optional bracket: fixed stop-loss trigger for the opposite side: below
   *  entry for a BUY, above it for a SELL (short). */
  stopLoss?: number;
  /**
   * Optional bracket: TRAILING stop-loss as a percent. The stop follows the
   * price as it moves in your favor (locking in profit) and only triggers on a
   * pullback of this size. Takes precedence over the fixed stopLoss.
   */
  trailingStopPct?: number;
  /** Optional bracket: take-profit limit for the opposite side: above entry
   *  for a BUY, below it for a SELL (short). */
  takeProfit?: number;
  tif?: "DAY" | "GTC";
  /** Allow execution outside regular hours (pre/after-market). LMT only —
   *  IBKR does not accept MKT orders outside RTH. */
  outsideRth?: boolean;
}

export async function placeOrder(params: PlaceOrderParams) {
  const { symbol, side, quantity, orderType, price, stopLoss, trailingStopPct, takeProfit } = params;
  if (!quantity || quantity <= 0) throw new Error("Quantity must be positive");
  if (orderType !== "MKT" && !price) {
    throw new Error(`${orderType} orders need a price`);
  }

  // A bracket's children must sit on the correct sides of the entry: a buy's
  // stop below and target above, a short's stop above and target below. An
  // inverted pair would fill the "stop" immediately on entry. The children
  // below already take closeSide, so a SELL entry's TRAIL/STP child is a BUY
  // above the market and its LMT child a BUY below — a correct short bracket;
  // this guard is the last line before real money for any caller.
  {
    const ref = orderType !== "MKT" ? price ?? 0 : 0;
    const longSide = side === "BUY";
    if (stopLoss && takeProfit && (longSide ? stopLoss >= takeProfit : stopLoss <= takeProfit))
      throw new Error(`Bracket inverted for a ${longSide ? "buy" : "short"}: stop ${stopLoss} vs target ${takeProfit}`);
    if (ref > 0 && stopLoss && (longSide ? stopLoss >= ref : stopLoss <= ref))
      throw new Error(`Stop ${stopLoss} is on the wrong side of the ${longSide ? "buy" : "short"} entry ${ref}`);
    if (ref > 0 && takeProfit && (longSide ? takeProfit <= ref : takeProfit >= ref))
      throw new Error(`Target ${takeProfit} is on the wrong side of the ${longSide ? "buy" : "short"} entry ${ref}`);
  }

  if (!isRuntimeTradingAllowed()) throw new Error(TRADING_DISABLED_MESSAGE);
  // Ask before refusing. The account is not pushed into this module unless
  // IBKR is the selected desk, so a trader sending an IBKR order from a
  // browser set to E*TRADE used to be told to log into a gateway they were
  // already logged into. If /iserver/accounts still will not name one, the
  // session really is gone and the message below is the right one.
  await resolveAccount();
  if (!CURRENT_ACCOUNT) {
    throw new Error("IBKR account not detected yet — log in to the gateway, then retry.");
  }
  const conid = params.conid ?? (await getConid(symbol));
  if (!conid) throw new Error(`Symbol ${symbol} not found at IBKR`);

  const cOID = `nova-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const closeSide = side === "BUY" ? "SELL" : "BUY";

  const orders: Record<string, unknown>[] = [
    {
      acctId: CURRENT_ACCOUNT,
      conid,
      cOID,
      orderType,
      side,
      quantity,
      tif: params.tif ?? "DAY",
      // LMT: price = limit. STP/MIT: price = trigger.
      ...(orderType !== "MKT" ? { price } : {}),
      ...(params.outsideRth && orderType === "LMT" ? { outsideRTH: true } : {}),
    },
  ];

  // Bracket children reference the parent via parentId=cOID so they activate
  // only when the parent fills and cancel each other (OCA) at IBKR.
  if (trailingStopPct && trailingStopPct > 0) {
    // Trailing stop: follows the price by trailingStopPct% as it moves in the
    // position's favor, so profit gets locked in instead of round-tripping.
    orders.push({
      acctId: CURRENT_ACCOUNT,
      conid,
      parentId: cOID,
      orderType: "TRAIL",
      side: closeSide,
      quantity,
      trailingAmt: trailingStopPct,
      trailingType: "%",
      tif: "GTC",
    });
  } else if (stopLoss) {
    orders.push({
      acctId: CURRENT_ACCOUNT,
      conid,
      parentId: cOID,
      orderType: "STP",
      side: closeSide,
      quantity,
      price: stopLoss,
      tif: "GTC",
    });
  }
  if (takeProfit) {
    orders.push({
      acctId: CURRENT_ACCOUNT,
      conid,
      parentId: cOID,
      orderType: "LMT",
      side: closeSide,
      quantity,
      price: takeProfit,
      tif: "GTC",
      // An entry placed outside RTH lets its take-profit fill outside RTH too (IBKR 23x5:
      // 9 PM - 8 PM ET). The STP / TRAIL leg keeps IBKR's default of triggering in
      // regular hours only: a stop firing into a thin night book can fill far away.
      ...(params.outsideRth ? { outsideRTH: true } : {}),
    });
  }

  const result = await submitOrders(orders);
  invalidatePositionsCache();
  return result;
}

/**
 * The gateway can ACK an order and still silently drop it (dead bridge — it
 * happened live: "Submitted" reply, but the order never existed at IBKR).
 * After every submit, poll the real order book until the order shows up.
 * Returns its raw IBKR status, or null if it never appeared.
 */
export async function verifyOrderLive(orderId: string, tries = 6): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const orders = await getOrders().catch(() => [] as Awaited<ReturnType<typeof getOrders>>);
    const o = orders.find((x) => String(x.orderId) === String(orderId));
    if (o) return o.rawStatus as string;
  }
  return null;
}

/** Close an open position with a market order on the opposite side. */
/**
 * Cancel every WORKING order that matches the symbol and/or conid. Crucial
 * before manually closing a position: leftover GTC bracket children (stop /
 * take-profit) stay live at IBKR after the position is flat and would execute
 * later — flipping you into an unintended short.
 */
export async function cancelWorkingOrders(filter: { symbol?: string; conid?: number }) {
  const orders = await getOrders().catch(() => []);
  const targets = orders.filter(
    (o) =>
      o.status === "Working" &&
      ((filter.conid && o.conid === filter.conid) ||
        (filter.symbol && o.symbol?.toUpperCase() === filter.symbol.toUpperCase()))
  );
  let cancelled = 0;
  for (const o of targets) {
    try {
      await cancelOrder(String(o.orderId));
      cancelled++;
    } catch {
      /* keep going — closing the position matters more */
    }
  }
  return cancelled;
}

export async function closePosition(conid: number, quantity: number) {
  if (!quantity) throw new Error("Nothing to close");
  if (!isRuntimeTradingAllowed()) throw new Error(TRADING_DISABLED_MESSAGE);
  // Ask before refusing. The account is not pushed into this module unless
  // IBKR is the selected desk, so a trader sending an IBKR order from a
  // browser set to E*TRADE used to be told to log into a gateway they were
  // already logged into. If /iserver/accounts still will not name one, the
  // session really is gone and the message below is the right one.
  await resolveAccount();
  if (!CURRENT_ACCOUNT) {
    throw new Error("IBKR account not detected yet — log in to the gateway, then retry.");
  }
  // Kill any working orders on this contract first (see cancelWorkingOrders).
  await cancelWorkingOrders({ conid }).catch(() => {});
  const result = await submitOrders([
    {
      acctId: CURRENT_ACCOUNT,
      conid,
      orderType: "MKT",
      side: quantity > 0 ? "SELL" : "BUY",
      quantity: Math.abs(quantity),
      tif: "DAY",
    },
  ]);
  invalidatePositionsCache();
  return result;
}

/**
 * Where a trailing stop would first sit, and whether that locks in a profit.
 *
 * A trailing stop set too wide on a small gain puts its first stop BELOW the
 * entry, so the thing sold as protecting profit would bank a loss instead.
 * Worth knowing before the order goes in, not after it fills.
 */
export function trailPreview(entry: number, last: number, quantity: number, trailPct: number) {
  const long = quantity > 0;
  const stop = long ? last * (1 - trailPct / 100) : last * (1 + trailPct / 100);
  const locked = (long ? stop - entry : entry - stop) * Math.abs(quantity);
  // The widest trail whose first stop still sits at breakeven. Negative when
  // the position is under water, where no trail can lock anything in.
  const maxSafePct = last > 0 ? ((long ? last - entry : entry - last) / last) * 100 : 0;
  return { stop, locked, locksProfit: locked > 0, maxSafePct };
}

/**
 * Put a broker-held trailing stop on a position that is already open.
 *
 * Until now a trailing stop could only be attached at entry, as a bracket
 * child. Anything already running could be closed by hand and nothing else, so
 * a position that moved into profit had no way to keep it.
 *
 * TRAIL by percent, GTC, on the closing side. Broker-held matters: IBKR tracks
 * the high-water mark itself, so it survives this server, this browser and the
 * night, which a watcher of ours would not.
 */
export async function protectPosition(conid: number, quantity: number, trailPct: number) {
  if (!quantity) throw new Error("Nothing to protect");
  if (!(trailPct > 0)) throw new Error("Trail percent must be greater than zero");
  if (!isRuntimeTradingAllowed()) throw new Error(TRADING_DISABLED_MESSAGE);
  // Ask before refusing. The account is not pushed into this module unless
  // IBKR is the selected desk, so a trader sending an IBKR order from a
  // browser set to E*TRADE used to be told to log into a gateway they were
  // already logged into. If /iserver/accounts still will not name one, the
  // session really is gone and the message below is the right one.
  await resolveAccount();
  if (!CURRENT_ACCOUNT) {
    throw new Error("IBKR account not detected yet — log in to the gateway, then retry.");
  }
  // One protective order per position: a leftover stop beside this one would be
  // a second live exit for the same holding.
  await cancelWorkingOrders({ conid }).catch(() => {});
  const result = await submitOrders([
    {
      acctId: CURRENT_ACCOUNT,
      conid,
      orderType: "TRAIL",
      side: quantity > 0 ? "SELL" : "BUY",
      quantity: Math.abs(quantity),
      trailingAmt: trailPct,
      trailingType: "%",
      tif: "GTC",
    },
  ]);
  invalidatePositionsCache();
  return result;
}

export interface Trade {
  executionId: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  time: number;
  commission: number;
  netAmount: number;
  orderRef: string;
  /**
   * The broker's own id for the order this execution belongs to. Only on rows
   * that came straight from the broker — the archive does not keep it — so it
   * is a help where present and never something to rely on.
   */
  orderId?: string;
  /**
   * The broker's row carried no commission at all. That is not a commission
   * of nothing, and `commission` (0 here) must not be read as one.
   *
   * IBKR lists an execution's commission for a while and then stops: on
   * 23 Dec 2026, four of the five executions of the 22nd came back at 15:21 UTC
   * without the field they had carried at 14:08 (1.00, 0.00, 0.00 and 1.42).
   * The fill is the same fill; what it cost is then only in the saved history.
   */
  commissionUnknown?: boolean;
  /**
   * The order behind this row is still working. What has filled so far is a
   * trade like any other, but the quantity can still grow, so the row is not
   * final. Only where a "trade" is built from an order (E*TRADE).
   */
  working?: boolean;
}

/**
 * IBKR's executions endpoint only reaches back about a week, whatever is
 * asked of it. Callers can ask for "everything" without caring which broker
 * they are talking to, and get this broker's everything. The archive is what
 * carries IBKR history past that.
 */
const IBKR_TRADE_DAYS_MAX = 7;

// The endpoint takes one question every five seconds. Ask sooner and the
// gateway starts refusing, and it does not forgive quickly.
const TRADES_ASK_AGAIN_MS = 5_200;
// How long the last real answer may stand in for an empty one (see getTrades).
const TRADES_STAND_IN_MS = 120_000;

let tradesKept: { at: number; account: string; rows: Trade[] } | null = null;
let tradesAsking: Promise<Trade[]> | null = null;
/** When the gateway was last asked, whatever it answered. */
let tradesAskedAt = 0;

async function askTradesOnce(): Promise<Trade[]> {
  tradesAskedAt = Date.now();
  const data = await ibkr<any[]>(`/iserver/account/trades?days=${IBKR_TRADE_DAYS_MAX}`);
  return (Array.isArray(data) ? data : []).map((t) => ({
    executionId: String(t.execution_id ?? t.exec_id ?? ""),
    symbol: t.symbol ?? t.ticker ?? t.contract_description_1 ?? "",
    side: t.side === "B" || t.side === "BUY" ? ("BUY" as const) : ("SELL" as const),
    quantity: parseIBKRNum(t.size),
    price: parseIBKRNum(t.price),
    time: typeof t.trade_time_r === "number" ? t.trade_time_r : Date.parse(t.trade_time ?? "") || 0,
    commission: parseIBKRNum(t.commission),
    // A row with no commission on it is not a row that cost nothing (see Trade).
    ...(t.commission === undefined || t.commission === null || t.commission === "" ? { commissionUnknown: true } : {}),
    netAmount: parseIBKRNum(t.net_amount),
    orderRef: String(t.order_ref ?? ""),
    orderId: t.order_id !== undefined && t.order_id !== null ? String(t.order_id) : undefined,
  }));
}

async function askTrades(): Promise<Trade[]> {
  const keep = (rows: Trade[]) => {
    tradesKept = { at: Date.now(), account: CURRENT_ACCOUNT, rows };
    return rows;
  };

  // Asked a moment ago — by another page, or by this one being opened or
  // coming back into view between two polls. That answer still stands, and a
  // second question inside the endpoint's five seconds is the one thing it
  // punishes. (A fill made in those seconds is in the order list either way.)
  const last = tradesKept;
  if (
    last &&
    last.account === CURRENT_ACCOUNT &&
    Date.now() - tradesAskedAt < TRADES_ASK_AGAIN_MS &&
    Date.now() - last.at < TRADES_STAND_IN_MS
  ) {
    return last.rows;
  }

  let rows = await askTradesOnce();
  if (rows.length) return keep(rows);

  // Nothing. Either nothing traded this week, or the gateway was asked for a
  // different window a moment ago (see getTrades). If a real answer is recent
  // enough, it still holds: executions do not un-happen.
  const kept = tradesKept;
  if (kept && kept.account === CURRENT_ACCOUNT && Date.now() - kept.at < TRADES_STAND_IN_MS) {
    // An empty answer after a confirmed-empty one is not news; do not go
    // round the retries again every two minutes for a week with no trades.
    if (!kept.rows.length) kept.at = Date.now();
    return kept.rows;
  }

  // Nothing to stand on, so ask again — the same question twice running is
  // what the gateway answers properly. Twice at most: if the other reader got
  // in between both times, the archive and the order list carry this poll.
  for (let i = 0; i < 2 && !rows.length; i++) {
    await new Promise((r) => setTimeout(r, TRADES_ASK_AGAIN_MS));
    rows = await askTradesOnce();
  }
  return keep(rows);
}

/**
 * Executions for the last week.
 *
 * ALWAYS the same window, whatever `days` says, because of how the gateway
 * behaves: it answers /iserver/account/trades with an EMPTY list whenever the
 * `days` it is given differs from the one in the request before — from anyone
 * on the same session. Measured on 23 Dec 2026, asking days=7,7,7,1,1,1,7,7:
 * 0, 25, 25, 0, 20, 20, 0, 25 executions. The mailer asks for days=1 every
 * minute, so this page's next question after it comes back empty — and an
 * empty answer is indistinguishable from a week without trades. That poll
 * then had only the archive and the order list to go on.
 *
 * So: one window for every caller here, the last real answer stands in for an
 * empty one for a couple of minutes, and with nothing to stand on the question
 * is put again. A shorter `days` is cut from the week afterwards.
 */
export async function getTrades(days = 6): Promise<Trade[]> {
  // One question at a time: two pages asking together would be two requests
  // inside the endpoint's five seconds.
  if (!tradesAsking) {
    tradesAsking = askTrades().finally(() => {
      tradesAsking = null;
    });
  }
  const rows = await tradesAsking;
  if (days >= IBKR_TRADE_DAYS_MAX) return rows;
  // "Today and the `days` before it", as the gateway counts.
  const cutoff = Date.now() - (days + 1) * 86_400_000;
  return rows.filter((t) => t.time >= cutoff);
}

export async function cancelOrder(orderId: string) {
  return ibkr<any>(
    `/iserver/account/${CURRENT_ACCOUNT}/order/${orderId}`,
    { method: "DELETE" }
  );
}

// ---------------------------------------------------------------------------
// Market data
// ---------------------------------------------------------------------------

// Snapshot fields: 31 last, 55 symbol, 70 high, 71 low, 82 change,
// 83 change %, 84 bid, 86 ask, 87 volume (formatted), 7295 open,
// 7741 prior close, 7762 volume (raw long).
// NOTE: field 7296 is "today's close" (empty during the session); the actual
// previous-day close is field 7741.
const SNAPSHOT_FIELDS = "31,55,70,71,82,83,84,86,87,7295,7741,7762";

const SUBSCRIBED_CONIDS = new Set<number>();

export interface Snapshot {
  conid: number;
  symbol: string;
  last: number;
  change: number;
  changePct: number;
  bid: number;
  ask: number;
  high: number;
  low: number;
  open: number;
  prevClose: number;
  volume: number;
  updated: number;
}

export async function getMarketSnapshot(conids: number[]): Promise<Snapshot[]> {
  if (conids.length === 0) return [];
  const newConids = conids.filter((id) => !SUBSCRIBED_CONIDS.has(id));

  if (newConids.length > 0) {
    // First call only opens the subscription; data arrives on the next one.
    await ibkr<any[]>(
      `/iserver/marketdata/snapshot?conids=${newConids.join(",")}&fields=${SNAPSHOT_FIELDS}`
    ).catch(() => []);
    newConids.forEach((id) => SUBSCRIBED_CONIDS.add(id));
    await new Promise((r) => setTimeout(r, 600));
  }

  try {
    const data = await ibkr<any[]>(
      `/iserver/marketdata/snapshot?conids=${conids.join(",")}&fields=${SNAPSHOT_FIELDS}`
    );
    return (data ?? []).map((d) => {
      const last = parseIBKRNum(d["31"]);
      const change = parseIBKRNum(d["82"]);
      // Prefer field 7741 (prior close); fall back to last - change.
      const prevClose = parseIBKRNum(d["7741"]) || (last && change ? last - change : 0);
      return {
        conid: d.conid,
        symbol: d["55"] ?? "",
        last,
        change,
        changePct: parseIBKRNum(d["83"]),
        bid: parseIBKRNum(d["84"]),
        ask: parseIBKRNum(d["86"]),
        high: parseIBKRNum(d["70"]),
        low: parseIBKRNum(d["71"]),
        open: parseIBKRNum(d["7295"]),
        prevClose,
        volume: d["7762"] ? parseIBKRNum(d["7762"]) : parseVolume(d["87"]),
        updated: d["_updated"] ?? 0,
      };
    });
  } catch (error) {
    console.warn("Market snapshot failed:", error);
    return [];
  }
}

export interface SymbolQuote extends Snapshot {
  symbol: string;
}

/** Live quotes for a list of symbols (conids resolved automatically). */
export async function getQuotes(symbols: string[]): Promise<SymbolQuote[]> {
  const map = await resolveConids(symbols);
  const entries = Object.entries(map);
  if (entries.length === 0) return [];
  const bySymbol = new Map(entries.map(([sym, conid]) => [conid, sym]));
  const snaps = await getMarketSnapshot(entries.map(([, conid]) => conid));
  return snaps.map((s) => ({ ...s, symbol: bySymbol.get(s.conid) ?? s.symbol }));
}

export interface ChartBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  time: string;
}

export async function getChartData(conid: number, period = "1d", bar = "5min"): Promise<ChartBar[]> {
  try {
    const data = await ibkr<any>(
      `/iserver/marketdata/history?conid=${conid}&period=${period}&bar=${bar}&outsideRth=false`
    );
    return (data?.data ?? []).map((d: any) => ({
      t: d.t,
      o: parseIBKRNum(d.o),
      h: parseIBKRNum(d.h),
      l: parseIBKRNum(d.l),
      c: parseIBKRNum(d.c),
      v: parseIBKRNum(d.v),
      time: new Date(d.t).toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
      }),
    }));
  } catch (error) {
    console.warn("Chart data failed:", error);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Options (F&O) — real IBKR option chain
// ---------------------------------------------------------------------------

export interface OptionMeta {
  conid: number;
  months: string[]; // e.g. ["JUL26","AUG26",...]
}

/** Underlying conid + available option months for a stock/ETF symbol. */
export async function getOptionMeta(symbol: string): Promise<OptionMeta | null> {
  const res = await ibkr<any[]>(
    `/iserver/secdef/search?symbol=${encodeURIComponent(symbol.trim().toUpperCase())}`
  );
  const row = (res ?? []).find(
    (r) => Number(r.conid) > 0 && (r.sections ?? []).some((s: any) => s.secType === "OPT")
  );
  if (!row) return null;
  const sec = row.sections.find((s: any) => s.secType === "OPT");
  const months =
    typeof sec?.months === "string" ? sec.months.split(";").filter(Boolean) : [];
  return { conid: Number(row.conid), months };
}

export interface OptionContract {
  conid: number;
  strike: number;
  right: "C" | "P";
  maturityDate: string; // YYYYMMDD
}

async function optionInfo(
  underlying: number,
  month: string,
  right: "C" | "P",
  strike: number
): Promise<OptionContract[]> {
  const res = await ibkr<any>(
    `/iserver/secdef/info?conid=${underlying}&sectype=OPT&month=${month}&exchange=SMART&strike=${strike}&right=${right}`
  );
  const arr = Array.isArray(res) ? res : res ? [res] : [];
  return arr
    .filter((o) => Number(o.conid) > 0)
    .map((o) => ({
      conid: Number(o.conid),
      strike: Number(o.strike ?? strike),
      right,
      maturityDate: String(o.maturityDate ?? ""),
    }));
}

// Contract ids for a given (underlying, month, strike, right) are stable for the
// life of the listing, so we cache the resolved conids per (underlying:month).
// This is what makes the chain SLOW on first open (one /secdef/info round-trip
// per strike×right) but INSTANT on every re-open — the cache survives reloads.
const OPTCHAIN_KEY = "nova_optchain_v1";
const OPTCHAIN_TTL = 12 * 60 * 60 * 1000; // 12h
type ChainCacheEntry = { ts: number; byStrike: Record<string, OptionContract[]> };
const optChainMem = new Map<string, ChainCacheEntry>();

function loadOptChain(key: string): ChainCacheEntry | null {
  const mem = optChainMem.get(key);
  if (mem) return Date.now() - mem.ts < OPTCHAIN_TTL ? mem : null;
  if (typeof window === "undefined") return null;
  try {
    const all = JSON.parse(localStorage.getItem(OPTCHAIN_KEY) ?? "{}");
    const e = all[key] as ChainCacheEntry | undefined;
    if (e && Date.now() - e.ts < OPTCHAIN_TTL) { optChainMem.set(key, e); return e; }
  } catch { /* corrupt cache — ignore */ }
  return null;
}

function saveOptChain(key: string, entry: ChainCacheEntry) {
  optChainMem.set(key, entry);
  if (typeof window === "undefined") return;
  try {
    const all = JSON.parse(localStorage.getItem(OPTCHAIN_KEY) ?? "{}");
    all[key] = entry;
    // keep only the 20 most-recent underlyings so the cache can't grow unbounded
    const keys = Object.keys(all).sort((a, b) => (all[b]?.ts ?? 0) - (all[a]?.ts ?? 0));
    const pruned: Record<string, ChainCacheEntry> = {};
    for (const k of keys.slice(0, 20)) pruned[k] = all[k];
    localStorage.setItem(OPTCHAIN_KEY, JSON.stringify(pruned));
  } catch { /* quota — ignore */ }
}

/** All listed strikes for one option month (one fast round-trip). */
export async function getOptionStrikes(conid: number, month: string): Promise<number[]> {
  const st = await ibkr<{ call?: number[]; put?: number[] }>(
    `/iserver/secdef/strikes?conid=${conid}&sectype=OPT&month=${month}&exchange=SMART`
  );
  return (st?.call ?? []).slice().sort((a, b) => a - b);
}

/** The `span·2+1` strikes nearest `spot` (or the middle of the list if spot=0). */
export function pickNearestStrikes(all: number[], spot: number, span = 6): number[] {
  if (!all.length) return [];
  if (spot <= 0) {
    const mid = Math.floor(all.length / 2);
    return all.slice(Math.max(0, mid - span), mid + span + 1);
  }
  return [...new Set(
    [...all].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, span * 2 + 1)
  )].sort((a, b) => a - b);
}

/**
 * Resolve call+put contract ids for the requested strikes of one month, using
 * the per-underlying cache. Only strikes NOT already cached hit the gateway, so
 * scrolling / re-opening the chain costs nothing. Weekly expiries included.
 */
export async function resolveOptionContracts(
  conid: number,
  month: string,
  strikes: number[]
): Promise<OptionContract[]> {
  const key = `${conid}:${month}`;
  const cached = loadOptChain(key);
  const byStrike: Record<string, OptionContract[]> = { ...(cached?.byStrike ?? {}) };
  const missing = strikes.filter((k) => !byStrike[String(k)]);

  if (missing.length) {
    const CHUNK = 6; // parallel round-trips per batch — fast but not a flood
    for (let i = 0; i < missing.length; i += CHUNK) {
      const batch = missing.slice(i, i + CHUNK);
      const results = await Promise.all(
        batch.flatMap((k) => [
          optionInfo(conid, month, "C", k).catch(() => [] as OptionContract[]),
          optionInfo(conid, month, "P", k).catch(() => [] as OptionContract[]),
        ])
      );
      batch.forEach((k, bi) => {
        byStrike[String(k)] = [...(results[bi * 2] ?? []), ...(results[bi * 2 + 1] ?? [])];
      });
    }
    saveOptChain(key, { ts: Date.now(), byStrike });
  }
  return strikes.flatMap((k) => byStrike[String(k)] ?? []);
}

/**
 * Option chain for one month: the `span·2+1` strikes nearest the spot, with the
 * call+put contract ids for every expiry inside that month (weeklies included).
 * Cached per underlying so only the first open is slow.
 */
export async function getOptionChain(
  underlying: number,
  month: string,
  spot: number,
  span = 6
): Promise<{ strikes: number[]; contracts: OptionContract[] }> {
  const all = await getOptionStrikes(underlying, month);
  if (!all.length) return { strikes: [], contracts: [] };
  const picked = pickNearestStrikes(all, spot, span);
  const contracts = await resolveOptionContracts(underlying, month, picked);
  return { strikes: picked, contracts };
}

/**
 * Pick the single best option contract to express a directional signal:
 * the strike just in-the-money (C: below spot, P: above spot) with an expiry
 * 7–35 days out (enough time to be right, not bleeding theta on a 0DTE).
 */
export async function findOptionPlay(
  symbol: string,
  right: "C" | "P",
  spot: number
): Promise<(OptionContract & { underlyingConid: number }) | null> {
  const meta = await getOptionMeta(symbol);
  if (!meta || spot <= 0) return null;
  for (const month of meta.months.slice(0, 2)) {
    try {
      const st = await ibkr<{ call?: number[] }>(
        `/iserver/secdef/strikes?conid=${meta.conid}&sectype=OPT&month=${month}&exchange=SMART`
      );
      const strikes = st?.call ?? [];
      if (!strikes.length) continue;
      const itm =
        right === "C"
          ? [...strikes].filter((k) => k <= spot).sort((a, b) => b - a)[0]
          : [...strikes].filter((k) => k >= spot).sort((a, b) => a - b)[0];
      const strike = itm ?? [...strikes].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot))[0];
      const infos = await optionInfo(meta.conid, month, right, strike);
      const now = Date.now();
      const inWindow = infos
        .map((c) => ({
          c,
          days: (new Date(
            `${c.maturityDate.slice(0, 4)}-${c.maturityDate.slice(4, 6)}-${c.maturityDate.slice(6, 8)}T21:00:00Z`
          ).getTime() - now) / 86_400_000,
        }))
        .filter((x) => x.days >= 7 && x.days <= 35)
        .sort((a, b) => a.days - b.days);
      if (inWindow[0]) return { ...inWindow[0].c, underlyingConid: meta.conid };
    } catch {
      /* try next month */
    }
  }
  return null;
}

export interface OptionQuote {
  conid: number;
  last: number;
  bid: number;
  ask: number;
  changePct: number;
  volume: number;
  iv: number;    // implied volatility %
  delta: number;
  theta: number;
}

// 7283 implied vol, 7308 delta, 7310 theta (CP snapshot field ids)
const OPTION_FIELDS = "31,84,86,82,83,87,7283,7308,7310";

/** Live quotes + greeks for option conids (same subscribe-then-read dance). */
export async function getOptionQuotes(conids: number[]): Promise<OptionQuote[]> {
  if (!conids.length) return [];
  const fresh = conids.filter((id) => !SUBSCRIBED_CONIDS.has(id));
  if (fresh.length) {
    await ibkr<any[]>(
      `/iserver/marketdata/snapshot?conids=${fresh.join(",")}&fields=${OPTION_FIELDS}`
    ).catch(() => []);
    fresh.forEach((id) => SUBSCRIBED_CONIDS.add(id));
    await new Promise((r) => setTimeout(r, 700));
  }
  try {
    const data = await ibkr<any[]>(
      `/iserver/marketdata/snapshot?conids=${conids.join(",")}&fields=${OPTION_FIELDS}`
    );
    const pctNum = (v: unknown) => parseIBKRNum(String(v ?? "").replace("%", ""));
    return (data ?? []).map((d) => ({
      conid: d.conid,
      last: parseIBKRNum(d["31"]),
      bid: parseIBKRNum(d["84"]),
      ask: parseIBKRNum(d["86"]),
      changePct: parseIBKRNum(d["83"]),
      volume: parseVolume(d["87"]),
      iv: pctNum(d["7283"]),
      delta: parseIBKRNum(d["7308"]),
      theta: parseIBKRNum(d["7310"]),
    }));
  } catch {
    return [];
  }
}
