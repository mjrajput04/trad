// NOVA Mailer — server-side email engine (PM2: nova-mailer).
// Run with NODE_PATH=/var/www/admin-api/node_modules (reuses nodemailer + pg).
//
// What it does, all times US/Eastern:
//  1) Every 60s pulls today's executions from BOTH desks — IBKR from the local
//     gateway, E*TRADE from the order book through the engine's desk module —
//     archives them into Supabase (ibkr_trades), then mails and pushes each NEW
//     fill. Every buy and every sell, whoever placed it: the auto-trader, the
//     web, the phone, or the broker's own app.
//  2) Every 60s polls the TradeScope engine for STOCK alerts and mails and
//     pushes each new alert.
//  3) Weekdays at 16:10 ET sends a contract-note style DAILY summary (trades,
//     per-trade commission, FIFO realized P&L) to EVERY registered user.
//  4) On the last day of the month (16:20 ET) sends the MONTH rollup to every
//     registered user.
//
// Who gets what is per user, in public.notify_prefs, read through the
// notify_targets view (nova-flutter/supabase/001_notifications.sql). A user
// with no row gets everything — the view resolves that, so the rule lives in
// one place. ALERT_EMAIL is now only the fallback for when the database is
// unreachable: a message that can reach nobody is still worth one copy in the
// owner's inbox.
//
// Push goes through nova-push.cjs (FCM HTTP v1). With no service-account file
// that module is a no-op and everything below still sends mail.
//
// Test: node nova-mailer.cjs --test   (sends today's summary to ALERT_EMAIL only)

const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const { Pool } = require("pg");
const push = require("./nova-push.cjs");

// The E*TRADE desk module lives with the engine. Loading it is optional on
// purpose: if the engine is not deployed beside the mailer, IBKR fills must
// still be mailed rather than the whole process dying at require time.
let etradeDesk = null;
try {
  const { createDesk } = require("../nova-engine/etrade-desk.cjs");
  etradeDesk = createDesk();
} catch (e) {
  console.error("etrade desk unavailable:", e.message);
}

// ---- env (reuse admin-api's .env for Gmail + Postgres creds) ----
const ENV_PATH = process.env.ENV_PATH || "/var/www/admin-api/.env";
try {
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch (e) {
  console.error("cannot read env:", e.message);
}
const {
  PGHOST, PGUSER = "postgres", PGDATABASE = "postgres", PGPASSWORD,
  GMAIL_USER, GMAIL_APP_PASS,
} = process.env;
const ALERT_EMAIL = process.env.ALERT_EMAIL || "nassphx@gmail.com";

// Owner decision 2026-12-22: stock alerts (mail + push) and the daily / monthly
// statements go to these addresses ONLY, not to every registered user. Comma-
// separated; set NOTIFY_ONLY in the env to change it. An address that is not a
// registered NOVA user is skipped, so a typo can never mail a stranger; if none is
// registered, nothing is sent and the log says so. Fills are not affected: they
// still go to ALERT_EMAIL, the account owner, as before.
const NOTIFY_ONLY = (process.env.NOTIFY_ONLY || "vivekvora3226@gmail.com")
  .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const onlyListed = (rows) => rows.filter((r) => NOTIFY_ONLY.includes(String(r.email || "").toLowerCase()));
// IMPORTANT: go through the ibkr-proxy (8002), NOT the raw gateway (7175) —
// several gateway endpoints reject direct localhost calls (Akamai "Bad
// Request" HTML) but work fine through the proxy's header handling.
const GW = "http://127.0.0.1:8002/v1/api";
const TS = "http://127.0.0.1:3100/api";
const UA = { "User-Agent": "nova-mailer" };

const pool = new Pool({ host: PGHOST, user: PGUSER, database: PGDATABASE, password: PGPASSWORD, port: 5432, ssl: { rejectUnauthorized: false }, max: 3 });
const mailer = nodemailer.createTransport({
  host: "smtp.gmail.com", port: 465, secure: true,
  auth: { user: GMAIL_USER, pass: (GMAIL_APP_PASS || "").replace(/\s+/g, "") },
});

// ---- tiny persisted state ----
const STATE_PATH = path.join(__dirname, "state.json");
let state = { seenExecs: [], seenAlerts: [], lastDailyKey: "", lastMonthlyKey: "" };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) }; } catch (_) {}
const saveState = () => {
  state.seenExecs = state.seenExecs.slice(-3000);
  state.seenAlerts = state.seenAlerts.slice(-500);
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(state)); } catch (_) {}
};

// ---- helpers ----
const etParts = (d = new Date()) => {
  const s = d.toLocaleString("en-US", { timeZone: "America/New_York", hour12: false });
  const [date, time] = s.split(", ");
  const [mo, da, yr] = date.split("/").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  return { yr, mo, da, hh, mm, key: `${yr}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`, monthKey: `${yr}-${String(mo).padStart(2, "0")}` };
};
const money = (n) => `$${Math.abs(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n) => `${n >= 0 ? "+" : "−"}${money(n)}`;
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) ? n : 0; };

async function sendMail(to, subject, html) {
  await mailer.sendMail({ from: `NOVA Terminal <${GMAIL_USER}>`, to, subject, html });
  console.log(`[mail] "${subject}" -> ${Array.isArray(to) ? `${to.length} recipient(s)` : to}`);
}

// Send one message to many users WITHOUT showing them each other.
//
// Passing an array as `to` puts every address in the To: header, so each
// subscriber learns the address of every other subscriber. BCC with the
// sender as the only visible recipient is the fix. (The daily statement did
// this the exposing way until Dec 2026.)
async function sendBulkMail(recipients, subject, html) {
  const list = [...new Set(recipients.filter(Boolean))];
  if (!list.length) return;
  await mailer.sendMail({
    from: `NOVA Terminal <${GMAIL_USER}>`,
    to: `NOVA Terminal <${GMAIL_USER}>`,
    bcc: list,
    subject,
    html,
  });
  console.log(`[mail] "${subject}" -> ${list.length} recipient(s) (bcc)`);
}

async function allUserEmails() {
  try {
    const { rows } = await pool.query(`select email from auth.users where email is not null`);
    const emails = rows.map((r) => r.email).filter(Boolean);
    return emails.length ? emails : [ALERT_EMAIL];
  } catch (e) {
    console.error("user emails:", e.message);
    return [ALERT_EMAIL];
  }
}

// ---- who gets this ----
//
// What travels to whom:
//
//   stock alerts   every user who wants them. They are engine signals about
//                  the market — nothing personal in them.
//   fills, P&L     the account owner only. There is one brokerage account
//                  behind this app, and its executions are the owner's book.
//   daily summary  unchanged from how it has always run (every user), but
//                  blind-copied now rather than exposing the list.
//
// Rules worth keeping straight:
//  - A user with no prefs row wants everything; notify_targets already applies
//    that, so there is no second copy of the default here.
//  - If the query fails we fall back to ALERT_EMAIL, never to "everyone": a
//    database blip must not turn into a broadcast.

/** Every user who wants stock alerts, by mail and by push. */
async function alertAudience() {
  try {
    const { rows: all } = await pool.query(
      `select user_id, email, alerts_email, alerts_push from public.notify_targets`
    );
    const rows = onlyListed(all);
    if (!rows.length) console.error(`alertAudience: none of NOTIFY_ONLY (${NOTIFY_ONLY.join(", ")}) is a registered user — alert not sent`);
    const recipients = rows.filter((r) => r.alerts_email).map((r) => r.email);

    let tokens = [];
    if (push.enabled()) {
      const ids = rows.filter((r) => r.alerts_push).map((r) => r.user_id);
      if (ids.length) {
        const { rows: t } = await pool.query(
          `select token from public.device_tokens where user_id = any($1::uuid[])`,
          [ids]
        );
        tokens = t.map((r) => r.token);
      }
    }
    return { recipients, tokens };
  } catch (e) {
    // database unreachable: the explicitly configured list, never "everyone"
    console.error("alertAudience:", e.message);
    return { recipients: [...NOTIFY_ONLY], tokens: [] };
  }
}

/**
 * Who still wants the daily statement and the month rollup.
 *
 * Unchanged in reach from how this has always run — every registered user —
 * but now anyone can switch it off in Settings, and [sendBulkMail] blind-
 * copies the list instead of showing each subscriber all the others.
 */
async function dailyRecipients() {
  try {
    const { rows } = await pool.query(
      `select email from public.notify_targets where daily_email`
    );
    const list = onlyListed(rows).map((r) => r.email).filter(Boolean);
    if (!list.length) console.error(`dailyRecipients: no NOTIFY_ONLY address (${NOTIFY_ONLY.join(", ")}) is a registered user with the statement on — not sent`);
    return list;
  } catch (e) {
    // database unreachable: the explicitly configured list, never every user
    console.error("dailyRecipients:", e.message);
    return [...NOTIFY_ONLY];
  }
}

/** The account owner's own phones — for fills, which go nowhere else. */
async function ownerTokens() {
  if (!push.enabled()) return [];
  try {
    const { rows } = await pool.query(
      `select t.token
         from public.device_tokens t
         join auth.users u on u.id = t.user_id
        where lower(u.email) = lower($1)`,
      [ALERT_EMAIL]
    );
    return rows.map((r) => r.token);
  } catch (e) {
    console.error("ownerTokens:", e.message);
    return [];
  }
}

// Send a push and clear out the tokens FCM reports as dead, so a reinstalled
// phone does not cost a failed request on every alert from here to eternity.
async function sendPush(tokens, msg) {
  if (!tokens.length) return;
  const { sent, dead } = await push.sendToTokens(tokens, msg);
  if (sent) console.log(`[push] "${msg.title}" -> ${sent} device(s)`);
  if (dead.length) {
    await pool
      .query(`delete from public.device_tokens where token = any($1::text[])`, [dead])
      .then(() => console.log(`[push] pruned ${dead.length} dead token(s)`))
      .catch((e) => console.error("prune:", e.message));
  }
}

// ---- realized P&L, average cost (same algorithm as the Analysis page) ----
//
// This matched fills first-in-first-out until Nov 2026. FIFO and average cost
// reach the same TOTAL over a round trip but split it across days differently,
// and the daily statement is read beside the IBKR account, which reports
// average cost. QCOM: the forced sale of 81 shares on Nov 4 paired under FIFO
// with the oldest, dearest lots, so the statement showed -549 that day and
// +1,340 on the 9th where the broker said +18 and +780. Follow the broker.
//
// Lots are matched per DESK, not per symbol. The same ticker can be open at
// IBKR and at E*TRADE at once — rule 5 positively invites it — and those are
// two separate books at two separate brokers. Pooling them would pair an
// E*TRADE sell against an IBKR buy and invent a profit that neither account
// ever made. The key is `broker|symbol`; the reported totals still roll up by
// symbol, which is what a human wants to read.
function realizedPnl(trades) {
  const bySym = new Map();
  for (const t of trades) {
    if (!t.symbol || !t.quantity || !t.price) continue;
    const k = `${t.broker || "ibkr"}|${t.symbol}`;
    if (!bySym.has(k)) bySym.set(k, []);
    bySym.get(k).push(t);
  }
  const perDay = new Map();   // dayKey -> pnl
  const perSym = new Map();   // symbol -> pnl (of closed qty)
  for (const [bookKey, fills] of bySym) {
    const symbol = bookKey.slice(bookKey.indexOf("|") + 1);
    fills.sort((a, b) => a.time - b.time);
    let qty = 0; // signed: + long, - short
    let avg = 0; // cost of whatever is open
    for (const f of fills) {
      const dir = f.side === "BUY" ? 1 : -1;
      const n = f.quantity;
      let fillPnl = 0, closed = 0;

      if (qty !== 0 && Math.sign(qty) !== dir) {
        closed = Math.min(n, Math.abs(qty));
        // Long closed by a sell: (sell - avg). Short covered by a buy:
        // (avg - buy). The sign of the position does both at once.
        fillPnl = (f.price - avg) * closed * Math.sign(qty);
      }

      const held = Math.abs(qty);
      const opening = n - closed;
      qty += dir * n;

      if (closed === 0) {
        avg = held + n > 0 ? (avg * held + f.price * n) / (held + n) : f.price;
      } else if (opening > 0) {
        avg = f.price; // position flipped — the leftover is a new one
      } else if (qty === 0) {
        avg = 0;
      }
      // A partial close leaves `avg` alone, which is the whole point.

      if (closed > 0) {
        const k = etParts(new Date(f.time)).key;
        perDay.set(k, (perDay.get(k) ?? 0) + fillPnl);
        perSym.set(symbol, (perSym.get(symbol) ?? 0) + fillPnl);
      }
    }
  }
  return { perDay, perSym };
}

// ---- archive access ----
// The table is still called ibkr_trades — renaming it would break the web's
// /analysis queries for no gain — but it now holds both desks, told apart by
// `broker`. Rows written before this column existed are IBKR, which is what
// the default says.
const BROKER_LABEL = { ibkr: "IBKR", etrade: "E*TRADE" };
const brokerName = (b) => BROKER_LABEL[b] || BROKER_LABEL.ibkr;

// Adding the column is idempotent, but it can still fail for reasons that have
// nothing to do with trading — a read-only role, a lock, a connection blip. A
// statement that reports the wrong desk label is a blemish; a statement that
// never arrives is a failure. So the migration records whether it worked and
// every query below reads `hasBroker` rather than assuming.
let hasBroker = null; // null = not checked yet, true/false = known
async function ensureSchema() {
  if (hasBroker !== null) return;
  try {
    await pool.query(
      `alter table public.ibkr_trades
         add column if not exists broker text not null default 'ibkr'`
    );
    hasBroker = true;
  } catch (e) {
    hasBroker = false;
    console.error("schema (broker column):", e.message);
  }
}

async function archiveAll() {
  await ensureSchema();
  const { rows } = await pool.query(
    `select execution_id, symbol, side, quantity, price, commission, net_amount,
            ${hasBroker ? "coalesce(broker, 'ibkr')" : "'ibkr'"} as broker,
            extract(epoch from traded_at) * 1000 as t
     from public.ibkr_trades order by traded_at asc`
  );
  return rows.map((r) => ({
    executionId: r.execution_id, symbol: r.symbol, side: r.side,
    quantity: Number(r.quantity), price: Number(r.price),
    commission: Number(r.commission || 0), netAmount: Number(r.net_amount || 0),
    broker: r.broker || "ibkr",
    time: Number(r.t),
  }));
}

/** Write fills to the archive and remember their ids. Idempotent. */
async function archiveFills(fresh) {
  await ensureSchema();
  for (const f of fresh) {
    await (hasBroker
      ? pool.query(
          `insert into public.ibkr_trades (execution_id, symbol, side, quantity, price, commission, net_amount, broker, traded_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8, to_timestamp($9/1000.0))
           on conflict (execution_id) do nothing`,
          [f.executionId, f.symbol, f.side, f.quantity, f.price, f.commission, f.netAmount, f.broker || "ibkr", f.time]
        )
      : pool.query(
          `insert into public.ibkr_trades (execution_id, symbol, side, quantity, price, commission, net_amount, traded_at)
           values ($1,$2,$3,$4,$5,$6,$7, to_timestamp($8/1000.0))
           on conflict (execution_id) do nothing`,
          [f.executionId, f.symbol, f.side, f.quantity, f.price, f.commission, f.netAmount, f.time]
        )
    ).catch((e) => console.error("archive:", e.message));
    // Marked seen even if the insert failed: the mail and push have gone out
    // by the time anyone reads this row back, and re-announcing a fill every
    // minute because the database is sulking is worse than missing a row in
    // the statement.
    state.seenExecs.push(f.executionId);
  }
  saveState();
}

/**
 * Mail and push a batch of brand-new fills. Shared by both desks, so a trade
 * is announced the same way whether the auto-trader placed it at IBKR or a
 * human tapped Buy at E*TRADE.
 *
 * Fills stay with the account owner, exactly as before. They are the owner's
 * own trading activity — which symbols, which direction, what size — and the
 * brokerage accounts behind this app are theirs. Broadcasting them to every
 * registered user would hand all of them the owner's book. Stock alerts are
 * different: those are engine signals about the market, and they do go to
 * everyone who wants them (see pollAlerts).
 */
async function announceFills(fresh) {
  if (!fresh.length) return;
  const desks = [...new Set(fresh.map((f) => brokerName(f.broker)))];
  const deskWord = desks.join(" + ");

  const rowsHtml = fresh.map((f) => `
    <tr>
      <td style="padding:6px 10px">${new Date(f.time).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" })} ET</td>
      <td style="padding:6px 10px"><b>${f.symbol}</b></td>
      <td style="padding:6px 10px;color:#555">${brokerName(f.broker)}</td>
      <td style="padding:6px 10px;color:${f.side === "BUY" ? "#0a7d38" : "#b3232c"}"><b>${f.side}</b></td>
      <td style="padding:6px 10px;text-align:right">${f.quantity}</td>
      <td style="padding:6px 10px;text-align:right">${money(f.price)}</td>
      <td style="padding:6px 10px;text-align:right">${money(Math.abs(f.netAmount || f.price * f.quantity))}</td>
    </tr>`).join("");

  // What this fill did to the book: for a sell, the realized P&L of the lots it
  // closed. The engine's own notion of profit is a guess from a live quote;
  // this is the arithmetic of the actual fills, which is the "real profit" the
  // statement will show. Only sells close anything, so only sells get a figure.
  let realizedLine = "";
  const sells = fresh.filter((f) => f.side === "SELL");
  if (sells.length) {
    try {
      const all = await archiveAll();
      const { perSym } = realizedPnl(all);
      const parts = [];
      for (const s of new Set(sells.map((f) => f.symbol))) {
        const p = perSym.get(s);
        if (Number.isFinite(p)) parts.push(`${s} ${signed(p)}`);
      }
      if (parts.length) {
        realizedLine = `<p style="margin:10px 0 0;font-size:14px">Realized to date — ${parts
          .map((t) => `<b>${t}</b>`)
          .join(" · ")}</p>`;
      }
    } catch (e) {
      console.error("realized line:", e.message);
    }
  }

  const subj = fresh.length === 1
    ? `${fresh[0].side === "BUY" ? "🟢" : "🔴"} ${fresh[0].side} ${fresh[0].quantity} ${fresh[0].symbol} @ ${money(fresh[0].price)} · ${brokerName(fresh[0].broker)}`
    : `⚡ ${fresh.length} executions on ${deskWord}`;
  const html = `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
      <h2 style="margin:0 0 8px">Trade executed</h2>
      <table style="border-collapse:collapse;border:1px solid #ddd">
        <tr style="background:#f4f4f6"><th style="padding:6px 10px">Time</th><th style="padding:6px 10px">Symbol</th><th style="padding:6px 10px">Desk</th><th style="padding:6px 10px">Side</th><th style="padding:6px 10px">Qty</th><th style="padding:6px 10px">Price</th><th style="padding:6px 10px">Value</th></tr>
        ${rowsHtml}
      </table>
      ${realizedLine}
      <p style="color:#777;font-size:12px">NOVA Terminal · https://nassphx.com</p>
    </div>`;
  await sendMail(ALERT_EMAIL, subj, html).catch((e) => console.error("trade mail:", e.message));

  // Push, same audience: the owner's own phones.
  const first = fresh[0];
  await sendPush(await ownerTokens(), {
    title: fresh.length === 1
      ? `${first.side} ${first.quantity} ${first.symbol} filled · ${brokerName(first.broker)}`
      : `${fresh.length} executions on ${deskWord}`,
    body: fresh.length === 1
      ? `at ${money(first.price)} · ${money(Math.abs(first.netAmount || first.price * first.quantity))}`
      : fresh.map((f) => `${f.side} ${f.quantity} ${f.symbol}`).join(" · ").slice(0, 160),
    channel: "nova_fills",
    data: {
      type: "fill",
      route: fresh.length === 1 ? `/stock/${first.symbol}` : "/positions",
      symbol: fresh.length === 1 ? first.symbol : "",
    },
  }).catch((e) => console.error("trade push:", e.message));
}

// ---- 1) trade watcher ----
async function pollTrades() {
  let data;
  try {
    let res = await fetch(`${GW}/iserver/account/trades?days=1`, { headers: UA });
    if (!res.ok) {
      // the trades endpoint 500s until /iserver/accounts primes the session —
      // prime and retry once before giving up this cycle
      await fetch(`${GW}/iserver/accounts`, { headers: UA }).catch(() => {});
      res = await fetch(`${GW}/iserver/account/trades?days=1`, { headers: UA });
      if (!res.ok) { console.error("trades poll HTTP", res.status); return; }
    }
    data = await res.json();
  } catch (_) { return; } // gateway down / not authenticated — try next minute
  if (!Array.isArray(data)) return;

  // The no-mail-on-boot flag must be consumed on the first SUCCESSFUL poll —
  // even an EMPTY one — otherwise a quiet boot leaves it armed and the first
  // real trade of the day gets silently swallowed.
  const isFirstPoll = firstTradePoll;
  firstTradePoll = false;

  const seen = new Set(state.seenExecs);
  const fresh = [];
  for (const t of data) {
    const id = String(t.execution_id ?? t.exec_id ?? "");
    if (!id || seen.has(id)) continue;
    fresh.push({
      executionId: id,
      symbol: t.symbol ?? t.ticker ?? t.contract_description_1 ?? "",
      side: t.side === "B" || t.side === "BUY" ? "BUY" : "SELL",
      quantity: num(t.size),
      price: num(t.price),
      time: typeof t.trade_time_r === "number" ? t.trade_time_r : Date.parse(t.trade_time ?? "") || Date.now(),
      commission: num(t.commission),
      netAmount: num(t.net_amount),
      broker: "ibkr",
    });
  }
  if (!fresh.length) return;

  await archiveFills(fresh);

  // skip the email flood on very first run (whole day marked fresh at boot)
  if (isFirstPoll) return;
  await announceFills(fresh);
}
let firstTradePoll = true;

// ---- 1b) the other desk ----
// E*TRADE has no executions feed, only an order book, so a fill is an order
// that reached a final status having filled something. Partially filled orders
// that were then cancelled still count — those shares really traded. An order
// still Working is left alone until it settles, so each one is announced once,
// with its true final quantity.
/**
 * Turn an E*TRADE order book into the fills worth announcing, oldest first.
 * Pure: `seen` is the set of execution ids already handled.
 */
function etradeFillsFrom(rows, seen, now = Date.now()) {
  const fresh = [];
  for (const o of rows || []) {
    if (o.status === "Working") continue;
    if (!(o.filledQty > 0)) continue;
    // Namespaced: E*TRADE order ids are small integers and would otherwise
    // collide with an IBKR execution id in the same seen-set and primary key.
    const id = `etrade:${o.id}`;
    if (seen.has(id)) continue;
    // A SELL_SHORT is a sell and a BUY_TO_COVER is a buy. Matching the first
    // word rather than the whole string keeps every variant on the right side
    // of the book — get this wrong and the FIFO P&L inverts.
    const act = String(o.action || "").toUpperCase();
    const price = o.avgPrice > 0 ? o.avgPrice : o.limitPrice;
    if (!(price > 0)) continue;
    fresh.push({
      executionId: id,
      symbol: String(o.symbol || "").toUpperCase(),
      side: act.startsWith("BUY") ? "BUY" : "SELL",
      quantity: o.filledQty,
      price,
      // placedTime, not fill time — E*TRADE's order book does not report when
      // the fill landed. For a day trade the two are minutes apart at worst,
      // and the ET day it belongs to is the same either way.
      time: o.placedTime > 0 ? o.placedTime : now,
      // E*TRADE's order book carries no commission field. 0 is honest here:
      // their equity trades are commission-free.
      commission: 0,
      netAmount: price * o.filledQty,
      broker: "etrade",
    });
  }
  return fresh.sort((a, b) => a.time - b.time);
}

async function pollEtradeTrades() {
  if (!etradeDesk) return;
  let rows;
  try {
    rows = await etradeDesk.orders();   // no symbol = last 50, every symbol
  } catch (_) { return; } // proxy down / token expired — try next minute
  if (!Array.isArray(rows)) return;

  const isFirstPoll = firstEtradePoll;
  firstEtradePoll = false;

  const fresh = etradeFillsFrom(rows, new Set(state.seenExecs));
  if (!fresh.length) return;

  await archiveFills(fresh);

  // Same guard as IBKR: the first successful poll sees the whole order book at
  // once and must not mail every one of it.
  if (isFirstPoll) return;
  await announceFills(fresh);
}
let firstEtradePoll = true;

// One desk failing must not stop the other from reporting its fills, so these
// run side by side and each reports its own trouble under its own name.
async function pollAllTrades() {
  const desks = [["ibkr", pollTrades], ["etrade", pollEtradeTrades]];
  const r = await Promise.allSettled(desks.map(([, fn]) => fn()));
  r.forEach((x, i) => {
    if (x.status === "rejected") {
      console.error(`pollTrades (${desks[i][0]}):`, x.reason && x.reason.message);
    }
  });
}

// ---- 2) stock-alert watcher ----
let firstAlertPoll = true;
async function pollAlerts() {
  let data;
  try {
    const res = await fetch(`${TS}/alerts`);
    if (!res.ok) return;
    data = await res.json();
  } catch (_) { return; }
  const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
  // Key on id + symbol + side + open time, not the id alone: engines before
  // 2026-12-03 restarted ids at 1 on every pm2 restart, so a new alert could reuse
  // an id that was already emailed and be silently skipped.
  const alertKey = (a) => [a.id, a.symbol, a.side || "LONG", a.openedAt || a.entry].join("|");
  const seen = new Set(state.seenAlerts);
  const fresh = alerts.filter((a) => a?.id != null && a.symbol && !seen.has(alertKey(a)));
  if (fresh.length) {
    for (const a of fresh) state.seenAlerts.push(alertKey(a));
    saveState();
  }
  if (firstAlertPoll) { firstAlertPoll = false; return; } // don't re-mail existing alerts on boot
  if (!fresh.length) return;

  // Resolved once for the whole batch: the engine can open several setups in
  // the same scan, and the subscriber list cannot change between them.
  const { recipients, tokens } = await alertAudience();

  for (const a of fresh) {
    const short = a.side === "SHORT";
    const what = short ? "🔴 SELL (SHORT) setup — sell first, buy back lower" : "🟢 BUY (LONG) setup";
    const html = `
      <div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
        <h2 style="margin:0 0 4px">🔔 ${a.symbol} — ${what} (Score ${Math.round(a.score)})</h2>
        <table style="border-collapse:collapse;border:1px solid #ddd;margin:8px 0">
          <tr style="background:#f4f4f6"><th style="padding:6px 12px">Entry</th><th style="padding:6px 12px">Target</th><th style="padding:6px 12px">Stop</th></tr>
          <tr>
            <td style="padding:6px 12px;text-align:center"><b>${money(a.entry)}</b></td>
            <td style="padding:6px 12px;text-align:center;color:#0a7d38"><b>${money(a.target)}</b> (${a.targetPct >= 0 ? "+" : ""}${(a.targetPct ?? 0).toFixed(2)}%)</td>
            <td style="padding:6px 12px;text-align:center;color:#b3232c"><b>${money(a.stop)}</b> (${(a.stopPct ?? 0).toFixed(2)}%)</td>
          </tr>
        </table>
        ${(a.reasons ?? []).length ? `<p style="margin:4px 0">${(a.reasons ?? []).slice(0, 4).join(" · ")}</p>` : ""}
        <p><a href="https://nassphx.com/alerts">Open NOVA → trade it</a></p>
        <p style="color:#777;font-size:12px">Stock alerts only · NOVA Terminal</p>
      </div>`;
    const subject = `🔔 NOVA Alert: ${short ? "SELL SHORT" : "BUY"} ${a.symbol} — entry ${money(a.entry)} (Score ${Math.round(a.score)})`;
    await sendBulkMail(recipients, subject, html)
      .catch((e) => console.error("alert mail:", e.message));

    // The banner carries the three numbers somebody needs to decide whether to
    // open the app at all; tapping it lands on that symbol's page.
    await sendPush(tokens, {
      title: `${short ? "🔴 SELL" : "🟢 BUY"} ${a.symbol} — score ${Math.round(a.score)}`,
      body: `Entry ${money(a.entry)} · Target ${money(a.target)} (${a.targetPct >= 0 ? "+" : ""}${(a.targetPct ?? 0).toFixed(1)}%) · Stop ${money(a.stop)}`,
      channel: "nova_alerts",
      data: {
        type: "alert",
        route: `/stock/${a.symbol}`,
        symbol: a.symbol,
        side: short ? "SHORT" : "LONG",
        entry: a.entry,
        target: a.target,
        stop: a.stop,
        score: Math.round(a.score),
      },
    }).catch((e) => console.error("alert push:", e.message));
  }
}

// ---- 3) daily summary (contract-note style) ----
async function buildDailySummary(dayKeyEt) {
  const all = await archiveAll();
  const dayTrades = all.filter((t) => etParts(new Date(t.time)).key === dayKeyEt).sort((a, b) => a.time - b.time);
  const { perDay, perSym } = realizedPnl(all);
  const realized = perDay.get(dayKeyEt) ?? 0;
  const commissions = dayTrades.reduce((a, t) => a + Math.abs(t.commission || 0), 0);
  const gross = dayTrades.reduce((a, t) => a + Math.abs(t.netAmount || t.price * t.quantity), 0);
  const buys = dayTrades.filter((t) => t.side === "BUY").length;
  const desks = [...new Set(dayTrades.map((t) => brokerName(t.broker)))];
  const deskWord = desks.length ? desks.join(" + ") : "IBKR + E*TRADE";

  const rows = dayTrades.map((t) => `
    <tr>
      <td style="padding:5px 8px">${new Date(t.time).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" })}</td>
      <td style="padding:5px 8px"><b>${t.symbol}</b></td>
      <td style="padding:5px 8px;color:#555">${brokerName(t.broker)}</td>
      <td style="padding:5px 8px;color:${t.side === "BUY" ? "#0a7d38" : "#b3232c"}">${t.side}</td>
      <td style="padding:5px 8px;text-align:right">${t.quantity}</td>
      <td style="padding:5px 8px;text-align:right">${money(t.price)}</td>
      <td style="padding:5px 8px;text-align:right">${money(Math.abs(t.commission || 0))}</td>
      <td style="padding:5px 8px;text-align:right">${money(Math.abs(t.netAmount || t.price * t.quantity))}</td>
    </tr>`).join("");

  const html = `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:680px">
      <h2 style="margin:0 0 2px">NOVA Terminal — Daily Statement</h2>
      <p style="margin:0 0 12px;color:#555">${dayKeyEt} (US/Eastern) · ${deskWord}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:14px">
        <tr>
          <td style="padding:10px;border:1px solid #ddd"><div style="color:#777;font-size:11px">TRADES</div><b style="font-size:18px">${dayTrades.length}</b> <span style="color:#777">(${buys} buy / ${dayTrades.length - buys} sell)</span></td>
          <td style="padding:10px;border:1px solid #ddd"><div style="color:#777;font-size:11px">REALIZED P&amp;L</div><b style="font-size:18px;color:${realized >= 0 ? "#0a7d38" : "#b3232c"}">${signed(realized)}</b></td>
          <td style="padding:10px;border:1px solid #ddd"><div style="color:#777;font-size:11px">COMMISSIONS</div><b style="font-size:18px">${money(commissions)}</b></td>
          <td style="padding:10px;border:1px solid #ddd"><div style="color:#777;font-size:11px">GROSS TRADED</div><b style="font-size:18px">${money(gross)}</b></td>
        </tr>
      </table>
      ${dayTrades.length ? `
      <table style="border-collapse:collapse;border:1px solid #ddd;width:100%">
        <tr style="background:#f4f4f6">
          <th style="padding:5px 8px;text-align:left">Time ET</th><th style="padding:5px 8px;text-align:left">Symbol</th><th style="padding:5px 8px;text-align:left">Desk</th><th style="padding:5px 8px;text-align:left">Side</th>
          <th style="padding:5px 8px">Qty</th><th style="padding:5px 8px">Price</th><th style="padding:5px 8px">Comm.</th><th style="padding:5px 8px">Value</th>
        </tr>
        ${rows}
      </table>` : `<p>No trades today.</p>`}
      <p style="color:#777;font-size:12px;margin-top:14px">Net after commissions: <b style="color:${(realized - commissions) >= 0 ? "#0a7d38" : "#b3232c"}">${signed(realized - commissions)}</b> · Full history: https://nassphx.com/analysis</p>
    </div>`;
  return { html, count: dayTrades.length, realized };
}

async function maybeDaily(now) {
  const et = etParts(now);
  const isWeekday = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" })).getDay() % 6 !== 0;
  if (!isWeekday) return;
  if (et.hh < 16 || (et.hh === 16 && et.mm < 10)) return;
  if (state.lastDailyKey === et.key) return;
  state.lastDailyKey = et.key;
  saveState();
  const { html, count, realized } = await buildDailySummary(et.key);
  const to = await dailyRecipients();
  await sendBulkMail(to, `📒 NOVA Daily Statement ${et.key} — ${count} trades, ${signed(realized)}`, html)
    .catch((e) => console.error("daily mail:", e.message));

  // last day of the month? send the month rollup too
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  if (etParts(tomorrow).monthKey !== et.monthKey && state.lastMonthlyKey !== et.monthKey) {
    state.lastMonthlyKey = et.monthKey;
    saveState();
    await sendMonthly(et.monthKey, to).catch((e) => console.error("monthly mail:", e.message));
  }
}

// ---- 4) monthly rollup ----
async function sendMonthly(monthKey, to) {
  const all = await archiveAll();
  const monthTrades = all.filter((t) => etParts(new Date(t.time)).key.startsWith(monthKey));
  const { perDay, perSym } = realizedPnl(all);
  const realized = [...perDay.entries()].filter(([k]) => k.startsWith(monthKey)).reduce((a, [, v]) => a + v, 0);
  const commissions = monthTrades.reduce((a, t) => a + Math.abs(t.commission || 0), 0);
  const symRows = [...perSym.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([s, p]) => `
    <tr><td style="padding:5px 10px"><b>${s}</b></td><td style="padding:5px 10px;text-align:right;color:${p >= 0 ? "#0a7d38" : "#b3232c"}">${signed(p)}</td></tr>`).join("");
  const html = `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:680px">
      <h2 style="margin:0 0 2px">NOVA Terminal — Monthly Statement</h2>
      <p style="margin:0 0 12px;color:#555">${monthKey} · ${[...new Set(monthTrades.map((t) => brokerName(t.broker)))].join(" + ") || "IBKR + E*TRADE"}</p>
      <p><b>${monthTrades.length}</b> executions · Realized P&amp;L <b style="color:${realized >= 0 ? "#0a7d38" : "#b3232c"}">${signed(realized)}</b> · Commissions <b>${money(commissions)}</b> · Net <b style="color:${(realized - commissions) >= 0 ? "#0a7d38" : "#b3232c"}">${signed(realized - commissions)}</b></p>
      <table style="border-collapse:collapse;border:1px solid #ddd">
        <tr style="background:#f4f4f6"><th style="padding:5px 10px;text-align:left">Symbol (all-time closed)</th><th style="padding:5px 10px">Realized</th></tr>
        ${symRows || "<tr><td style='padding:8px'>No closed trades yet</td><td></td></tr>"}
      </table>
      <p style="color:#777;font-size:12px;margin-top:14px">NOVA Terminal · https://nassphx.com/analysis</p>
    </div>`;
  await sendBulkMail(to, `📊 NOVA Monthly Statement ${monthKey} — ${signed(realized)} realized`, html);
}

// ---- testable surface ----
// Required as a module, this file exposes its pure arithmetic and nothing
// else: no timers start, no mail is sent, no socket is opened. The money math
// is the part that must be provably right, and it is the part with no I/O in
// it. See test-mailer.cjs.
module.exports = { realizedPnl, etradeFillsFrom, brokerName };

// ---- main ----
if (require.main !== module) return;

(async () => {
  if (process.argv.includes("--test")) {
    const et = etParts();
    console.log("TEST: sending today's summary to", ALERT_EMAIL);
    const { html, count, realized } = await buildDailySummary(et.key);
    await sendMail(ALERT_EMAIL, `🧪 TEST — NOVA Daily Statement ${et.key} — ${count} trades, ${signed(realized)}`, html);
    process.exit(0);
  }

  // node nova-mailer.cjs --test-push
  //
  // Sends one push to the phones that receive stock alerts (the NOTIFY_ONLY
  // users) and prints what happened. Worth running right after the service
  // account lands: the alternative is discovering that push never worked at
  // the moment a real setup fires. Fill pushes go to the owner's phones.
  if (process.argv.includes("--test-push")) {
    if (!push.enabled()) {
      console.error(`TEST: push is OFF — no usable service account at ${push.KEY_PATH}`);
      process.exit(1);
    }
    const { tokens } = await alertAudience();
    console.log(`TEST: ${tokens.length} device(s) registered for ${NOTIFY_ONLY.join(", ")} (alerts)`);
    console.log(`TEST: ${(await ownerTokens()).length} device(s) registered for the owner ${ALERT_EMAIL} (fills)`);
    if (!tokens.length) {
      console.error("TEST: nothing to send to. Sign in on the phone, allow notifications, then retry.");
      process.exit(1);
    }
    const { sent, dead } = await push.sendToTokens(tokens, {
      title: "🧪 NOVA test push",
      body: "If you can read this, alerts will reach this phone.",
      channel: "nova_alerts",
      data: { type: "test", route: "/alerts" },
    });
    console.log(`TEST: sent to ${sent}, ${dead.length} dead token(s)`);
    process.exit(sent ? 0 : 1);
  }

  console.log(
    `nova-mailer up — alerts + daily/monthly to ${NOTIFY_ONLY.join(", ")} only, fills to the owner ` +
    `· push ${push.enabled() ? "ON" : "OFF"}`
  );
  setInterval(() => pollAllTrades().catch((e) => console.error("pollTrades:", e.message)), 60_000);
  setInterval(() => pollAlerts().catch((e) => console.error("pollAlerts:", e.message)), 60_000);
  setInterval(() => maybeDaily(new Date()).catch((e) => console.error("daily:", e.message)), 30_000);
  pollAllTrades().catch(() => {});
  pollAlerts().catch(() => {});
})();
