"use strict";
// E*TRADE for the auto-trader, through the E*TRADE proxy on this same box.
//
// The engine reaches IBKR directly, but E*TRADE's OAuth session lives inside
// the proxy (nova-etrade, 127.0.0.1:8005), which until now answered only a
// signed-in browser. The proxy now also accepts X-Nova-Engine: <ENGINE_TOKEN>
// on exactly the routes an order needs — account list, balance, portfolio,
// orders, submit, cancel — and nothing else. The token sits in a 0600 file in
// the engine's data/ (gitignored), or ETRADE_ENGINE_TOKEN.
//
// Everything here THROWS when it cannot read, rather than returning an empty
// answer: an empty order book or a missing position during a hiccup is not
// proof that anything is gone, and the caller must be able to tell the two
// apart before it frees a trade slot.
//
// E*TRADE rules the caller has to live with (baked into nova-etrade too):
//   - outside regular hours only DAY LIMIT orders, session EXTENDED;
//     pre-market is 07:00-09:30 ET, after-hours 16:00-20:00 ET
//   - stop orders trigger in the regular session only
//   - every order is preview -> place -> verified in the order book

const fs = require("fs");
const path = require("path");

const BASE = (process.env.ETRADE_PROXY || "http://127.0.0.1:8005").replace(/\/$/, "");
const TOKEN_FILE = process.env.ETRADE_ENGINE_TOKEN_FILE || path.join(__dirname, "data", "etrade-engine.token");

function readToken() {
  if (process.env.ETRADE_ENGINE_TOKEN) return process.env.ETRADE_ENGINE_TOKEN.trim();
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch (_) {
    return "";
  }
}

// E*TRADE's order statuses, reduced to the four the engine acts on. Anything
// not final — OPEN, PARTIAL, INDIVIDUAL_FILLS, CANCEL_REQUESTED — is Working.
function normStatus(s) {
  switch (String(s || "").toUpperCase()) {
    case "EXECUTED":
      return "Filled";
    case "CANCELLED":
    case "EXPIRED":
      return "Cancelled";
    case "REJECTED":
      return "Rejected";
    default:
      return "Working";
  }
}

const n = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// E*TRADE stamps a quote in seconds. A stamp already in milliseconds is left
// alone, and 0 means it did not say.
const stampMs = (v) => (n(v) > 1e12 ? n(v) : n(v) * 1000);

// MMDDYYYY in New York — the day E*TRADE files an order under.
const NY_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
function mmddyyyy(ms) {
  const p = {};
  for (const x of NY_DAY.formatToParts(new Date(ms))) p[x.type] = x.value;
  return `${p.month}${p.day}${p.year}`;
}

// What E*TRADE charged for the part of an order that traded. It charges no
// commission on US stocks; estimatedFees carries the sell-side regulatory
// charge. That figure is worked out on the quantity ORDERED and does not come
// down when the order ends short, so it is shared out by what filled — the
// same rule the web's profit pages use, so the two agree to the cent.
function feeFor(o) {
  const fees = n(o.estimatedFees) + n(o.estimatedCommission);
  if (!(fees > 0)) return 0;
  const ordered = n(o.quantity);
  return ordered > 0 ? fees * Math.min(1, Math.max(0, n(o.filledQuantity) / ordered)) : fees;
}

function createDesk({ base = BASE, fetchImpl = (...a) => fetch(...a), token = readToken, pollMs = 1000 } = {}) {
  async function call(method, p, body, timeoutMs = 15000) {
    const t = token();
    if (!t) throw new Error("no E*TRADE engine token on this server");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(base + p, {
        method,
        headers: { "X-Nova-Engine": t, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`E*TRADE ${r.status}: ${(j && j.error) || "request failed"}`);
      return j;
    } catch (e) {
      if (e.name === "AbortError") throw new Error(`E*TRADE proxy timed out after ${timeoutMs / 1000}s`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // /api/status is the proxy's public pill: session state and the account it
  // adopted — the same account the web and phone app trade.
  let cached = { at: 0, state: "UNKNOWN", accountIdKey: null, connected: false };
  async function status(force = false) {
    if (!force && Date.now() - cached.at < 15000) return cached;
    try {
      const r = await fetchImpl(base + "/api/status");
      const j = await r.json();
      cached = {
        at: Date.now(),
        state: j.state || "UNKNOWN",
        accountIdKey: j.accountIdKey || null,
        connected: j.state === "CONNECTED" && !!j.accountIdKey,
      };
    } catch (e) {
      cached = { at: Date.now(), state: "UNREACHABLE", accountIdKey: null, connected: false, error: e.message };
    }
    return cached;
  }

  async function key() {
    const s = await status();
    if (!s.connected) throw new Error(`E*TRADE is not connected (${s.state}) — authorise it on the Broker page`);
    return s.accountIdKey;
  }

  /** Cash that can be spent without borrowing, and the account's total value. */
  async function balance() {
    const b = await call("GET", `/api/accounts/${await key()}/balance`);
    if (b == null || b.cash == null) throw new Error("E*TRADE balance carried no cash figure");
    // buyingPower is BORROWED money and is only ever used when someone has
    // deliberately switched margin on; cash is what the engine spends
    // otherwise. It is read here either way so the page can show both, and so
    // the choice is made in one place rather than by which figure was handy.
    // A cash account reports no margin line, so it falls back to the cash one
    // and the two figures simply agree.
    return {
      cash: n(b.cash),
      netValue: n(b.netAccountValue),
      buyingPower: n(b.buyingPower != null ? b.buyingPower : b.cashBuyingPower != null ? b.cashBuyingPower : b.cash),
      accountType: b.accountType || null,
    };
  }

  /**
   * E*TRADE's own quotes, keyed by UPPERCASE symbol.
   *
   * WHICH NAMES to look at still comes from IBKR's scanner — E*TRADE has none
   * — but the PRICES this desk trades on have to come from the venue the order
   * goes to. They were IBKR's, and that broke the desk outright: IBKR serves
   * this account delayed data (field 6509 = "D"), and a delayed US equity feed
   * publishes no book at all outside regular hours. Every pre-market candidate
   * was therefore thrown away for want of a bid at a broker that was never
   * going to see the order.
   *
   * A symbol E*TRADE does not answer for is simply absent from the Map. A
   * missing quote must never arrive as a zero: zero reads as "no bid", and the
   * caller refuses to trade on that — which is right, but only when it is true.
   */
  async function quotes(symbols, timeoutMs = 12000) {
    const list = [
      ...new Set((symbols || []).map((s) => String(s || "").trim().toUpperCase()).filter(Boolean)),
    ];
    const out = new Map();
    if (!list.length) return out;
    // 25 a request: the proxy passes the list straight to E*TRADE, which wants
    // overrideSymbolCount past 25 and is happier below it.
    for (let i = 0; i < list.length; i += 25) {
      const chunk = list.slice(i, i + 25).map(encodeURIComponent).join(",");
      const rows = await call("GET", `/api/market/quote?symbols=${chunk}`, null, timeoutMs);
      for (const q of Array.isArray(rows) ? rows : []) {
        const sym = String((q && q.symbol) || "").toUpperCase();
        if (!sym || !(n(q.last) > 0)) continue;
        out.set(sym, {
          symbol: sym,
          last: n(q.last),
          bid: n(q.bid),
          ask: n(q.ask),
          prevClose: n(q.prevClose),
          volume: n(q.volume),
          changePct: n(q.changePct),
          // REALTIME | DELAYED | EH_REALTIME | CLOSING … — E*TRADE says for
          // itself how fresh the quote is, which beats guessing from a clock.
          status: String((q && q.quoteStatus) || ""),
          extendedHours: q && q.extendedHours === true,
          // When `last` traded, in ms. It can be a trade of a session that is
          // over: until the first print of the morning it is yesterday's close.
          t: stampMs(q && q.dateTimeUTC),
        });
      }
    }
    return out;
  }

  /** Signed shares of one stock held in the account (+ long, - short). */
  async function positionQty(symbol) {
    const rows = await call("GET", `/api/accounts/${await key()}/portfolio`);
    if (!Array.isArray(rows)) throw new Error("E*TRADE portfolio unreadable");
    let q = 0;
    for (const p of rows) {
      if (String(p.symbol || "").toUpperCase() !== String(symbol).toUpperCase()) continue;
      if (p.securityType && p.securityType !== "EQ") continue;
      const abs = Math.abs(n(p.quantity));
      const short = String((p.raw && p.raw.positionType) || "").toUpperCase() === "SHORT" || n(p.quantity) < 0;
      q += short ? -abs : abs;
    }
    return q;
  }

  /** This symbol's recent orders, newest first, statuses normalised. */
  async function orders(symbol) {
    const q = `?count=50${symbol ? `&symbol=${encodeURIComponent(symbol)}` : ""}`;
    const rows = await call("GET", `/api/accounts/${await key()}/orders${q}`);
    if (!Array.isArray(rows)) throw new Error("E*TRADE order book unreadable");
    return rows.map((o) => ({
      id: String(o.orderId),
      status: normStatus(o.status),
      rawStatus: o.status || "?",
      symbol: o.symbol,
      action: o.action,
      priceType: o.priceType,
      quantity: n(o.quantity),
      filledQty: n(o.filledQuantity),
      avgPrice: n(o.avgExecutionPrice),
      stopPrice: n(o.stopPrice),
      limitPrice: n(o.limitPrice),
      placedTime: n(o.placedTime),
      executedTime: n(o.executedTime),
      fee: feeFor(o),
    }));
  }

  /**
   * What actually traded since `sinceMs`, oldest first: one row per order that
   * filled at all, at the price E*TRADE filled it and with the fee it charged.
   * `symbol` null means every symbol.
   *
   * This is what a closed trade is booked from. The engine's own last price is
   * a quote, and a quote is not a sale: a position sold by hand above its entry
   * was written down at a stale quote below it, and a profit went out as a loss.
   *
   * The DATED list, not the plain one: without a date range E*TRADE answers
   * with recent orders only, and a position held over a weekend would lose its
   * own entry.
   */
  async function fills(symbol, sinceMs) {
    const from = mmddyyyy((sinceMs || Date.now()) - 86400000);
    const to = mmddyyyy(Date.now() + 86400000);
    const q = `?count=${symbol ? 200 : 2500}&fromDate=${from}&toDate=${to}` +
      (symbol ? `&symbol=${encodeURIComponent(symbol)}` : "");
    const rows = await call("GET", `/api/accounts/${await key()}/orders${q}`, null, 30000);
    if (!Array.isArray(rows)) throw new Error("E*TRADE order book unreadable");
    const want = symbol ? String(symbol).toUpperCase() : null;
    return rows
      .filter((o) => n(o.filledQuantity) > 0 && n(o.avgExecutionPrice) > 0)
      .filter((o) => !o.securityType || o.securityType === "EQ")
      .filter((o) => !want || String(o.symbol || "").toUpperCase() === want)
      .map((o) => ({
        id: String(o.orderId),
        symbol: String(o.symbol || "").toUpperCase(),
        t: n(o.executedTime) || n(o.placedTime),
        side: /^BUY/i.test(String(o.action || "")) ? "B" : "S",
        qty: n(o.filledQuantity),
        px: n(o.avgExecutionPrice),
        fee: feeFor(o),
        feeKnown: true,
      }))
      .sort((a, b) => a.t - b.t || Number(a.id) - Number(b.id));
  }

  /**
   * Preview, place and verify one equity order. Returns { orderId, verified }.
   * Throws only when E*TRADE did not take it; an unverified orderId is still an
   * order, and the caller keeps tracking it by id.
   */
  async function submit(spec) {
    const r = await call("POST", `/api/accounts/${await key()}/orders/submit`, { securityType: "EQ", ...spec }, 45000);
    if (!r || !r.orderId) throw new Error((r && r.error) || "E*TRADE returned no order id");
    return { orderId: String(r.orderId), verified: !!r.verified, warning: r.warning || null };
  }

  async function cancel(orderId) {
    return call("PUT", `/api/accounts/${await key()}/orders/cancel`, { orderId: String(orderId) });
  }

  /**
   * Wait for an order to reach a final state — after a cancel, E*TRADE answers
   * CANCEL_REQUESTED first, and a sell placed while the old stop still holds
   * the shares is rejected. Returns the order's normalised status, or "Working"
   * if it is still not final when the wait runs out.
   */
  async function waitFinal(symbol, orderId, tries = 6) {
    for (let i = 0; i < tries; i++) {
      const list = await orders(symbol).catch(() => null);
      const o = list && list.find((x) => x.id === String(orderId));
      if (o && o.status !== "Working") return o;
      if (i < tries - 1) await sleep(pollMs);
    }
    return { id: String(orderId), status: "Working", rawStatus: "unconfirmed" };
  }

  /**
   * An order for this symbol and action placed since `sinceMs` and not dead —
   * how a submit that errored in transit is told apart from one that never landed.
   */
  async function findRecent(symbol, action, sinceMs) {
    const list = await orders(symbol);
    return (
      list.find(
        (o) =>
          o.action === action &&
          (o.placedTime === 0 || o.placedTime >= sinceMs - 5000) &&
          (o.status === "Working" || o.status === "Filled")
      ) || null
    );
  }

  return { status, balance, quotes, positionQty, orders, fills, submit, cancel, waitFinal, findRecent, hasToken: () => !!token() };
}

module.exports = { createDesk, normStatus, feeFor, TOKEN_FILE };
