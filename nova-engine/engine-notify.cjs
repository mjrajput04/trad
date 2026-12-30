// NOVA Engine — trade notifications (email + push) for the auto-trader.
//
// Every auto-trade entry, exit and loss goes to the CONTROL account and
// nobody else: these are real orders in a real brokerage account, so the
// audience is one person by design, not a subscriber list.
//
// Runs with NODE_PATH=/var/www/admin-api/node_modules (nodemailer + pg), the
// same as nova-mailer. The FCM sender is shared rather than copied — point
// NOVA_PUSH_PATH at it if nova-mailer lives somewhere else.
//
// Everything here degrades quietly. A trade must never fail to execute, or
// fail to be recorded, because a mail server was slow or a push token was
// stale: notify() is always called without await on the trading path.

const fs = require("fs");
const path = require("path");

const CONTROL_EMAIL = (process.env.CONTROL_EMAIL || "vivekvora3226@gmail.com").toLowerCase();
const PUSH_PATH = process.env.NOVA_PUSH_PATH || "/var/www/nova-mailer/nova-push.cjs";

let nodemailer = null;
let Pool = null;
let push = null;

// pm2 does not always carry NODE_PATH into the engine's env, and a missing
// NODE_PATH would mean every notification silently goes nowhere. So try the
// bare name first, then the two trees these modules actually live in.
const MODULE_DIRS = [
  process.env.NOVA_NODE_MODULES,
  "/var/www/admin-api/node_modules",
  "/var/www/nova-mailer/node_modules",
].filter(Boolean);

function requireAnywhere(name) {
  try { return require(name); } catch (_) {}
  for (const dir of MODULE_DIRS) {
    try { return require(path.join(dir, name)); } catch (_) {}
  }
  return null;
}

nodemailer = requireAnywhere("nodemailer");
if (!nodemailer) console.error(`[notify] nodemailer not found (tried NODE_PATH + ${MODULE_DIRS.join(", ")}) — no email`);
const pg = requireAnywhere("pg");
if (pg) ({ Pool } = pg); else console.error("[notify] pg not found — no push lookup");
try { push = require(PUSH_PATH); } catch (e) { console.error(`[notify] no push module at ${PUSH_PATH} — email only (${e.code || e.message})`); }

// ---- env (the same /var/www/admin-api/.env nova-mailer reads) -------------
//
// pm2 starts the engine with none of these set, so without this the engine's
// own notifier had no Gmail account and no database: mailer and pool both
// came out null and every entry, exit and loss notice went nowhere, in
// silence. nova-mailer kept working only because IT loads this file. The
// parser is a copy of the mailer's, deliberately — same file, same rules,
// no second dialect to get wrong.
const ENV_PATH = process.env.ENV_PATH || "/var/www/admin-api/.env";
try {
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch (e) {
  console.error(`[notify] cannot read ${ENV_PATH} — no email, no push lookup (${e.message})`);
}

const { GMAIL_USER, GMAIL_APP_PASS, PGHOST, PGUSER = "postgres", PGDATABASE = "postgres", PGPASSWORD } = process.env;

const mailer = nodemailer && GMAIL_USER && GMAIL_APP_PASS
  ? nodemailer.createTransport({
      host: "smtp.gmail.com", port: 465, secure: true,
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASS.replace(/\s+/g, "") },
    })
  : null;

const pool = Pool && PGHOST
  ? new Pool({ host: PGHOST, user: PGUSER, database: PGDATABASE, password: PGPASSWORD, port: 5432, ssl: { rejectUnauthorized: false }, max: 2 })
  : null;

const money = (n) => `$${Math.abs(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n) => `${Number(n) >= 0 ? "+" : "−"}${money(n)}`;
// A share price, to the cent when that is all there is and to four places
// when the broker filled between cents.
const price = (n) => `$${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

// How long a trade was held, in the unit it was actually held for. It used to
// be days rounded up to one, so a trade of twenty minutes read "held 1d".
function heldFor(p) {
  if (!p.opened) return "—";
  const mins = Math.max(1, Math.round(((p.exitAt || p.closed || Date.now()) - p.opened) / 60000));
  if (mins < 60) return `${mins}m`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `${Math.round(mins / 1440)}d`;
}

// The control account's phones. Looked up every time rather than cached: a
// reinstall issues a new token, and a trade notice is exactly the one you do
// not want going to a dead handset.
async function queryControlTokens() {
  const { rows } = await pool.query(
    `select t.token
       from public.device_tokens t
       join auth.users u on u.id = t.user_id
      where lower(u.email) = $1`,
    [CONTROL_EMAIL]
  );
  return rows.map((r) => r.token);
}

async function controlTokens() {
  if (!pool || !push || !push.enabled()) return [];
  try {
    return await queryControlTokens();
  } catch (e) {
    console.error("[notify] tokens:", e.message);
    return [];
  }
}

async function sendMail(subject, html) {
  if (!mailer) return;
  try {
    await mailer.sendMail({
      from: `NOVA Auto-Trader <${GMAIL_USER}>`,
      to: CONTROL_EMAIL,
      subject,
      html,
    });
  } catch (e) {
    console.error("[notify] mail:", e.message);
  }
}

async function sendPush(title, body, data) {
  const tokens = await controlTokens();
  if (!tokens.length) return;
  try {
    const { dead } = await push.sendToTokens(tokens, { title, body, channel: "nova_fills", data });
    if (dead.length && pool) {
      await pool.query(`delete from public.device_tokens where token = any($1::text[])`, [dead]).catch(() => {});
    }
  } catch (e) {
    console.error("[notify] push:", e.message);
  }
}

function shell(title, rows, footer) {
  const tr = rows
    .map(([k, v, color]) => `<tr><td style="padding:6px 14px 6px 0;color:#555">${k}</td><td style="padding:6px 0;text-align:right${color ? `;color:${color}` : ""}"><b>${v}</b></td></tr>`)
    .join("");
  return `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:520px">
      <h2 style="margin:0 0 10px">${title}</h2>
      <table style="border-collapse:collapse">${tr}</table>
      <p style="color:#777;font-size:12px;margin-top:14px">${footer}</p>
    </div>`;
}

// What gets an auto trade out. There is no price target and has not been for
// some time: nothing rests at the broker until the trade is up by the floor,
// then a stop goes in there and follows the price up. The notices went on
// printing the target it no longer had, as "$0.00".
const stopRule = (rule) =>
  rule.minProfitUsd > 0
    ? `goes in once the trade is up ${signed(rule.minProfitUsd)}, then follows the price up`
    : "goes in once the trade is in profit, then follows the price up";

// ---- the three events -----------------------------------------------------

/** A position was opened. */
function entered(p, rule = {}) {
  const dirWord = p.dir > 0 ? "BUY" : "SHORT";
  const title = `${p.kind === "live" ? "" : "[PAPER] "}${dirWord} ${p.qty} ${p.symbol} @ ${money(p.ref)}`;
  const body = `No stop loss. A profit stop ${stopRule(rule)}.`;
  const html = shell(
    `🟢 Auto-trade opened — ${dirWord} ${p.symbol}`,
    [
      ["Shares", p.qty],
      ["Entry (ref)", money(p.ref)],
      ["Notional", money(p.qty * p.ref)],
      ["Profit stop", stopRule(rule), "#0a7d38"],
      ["Stop loss", "NONE", "#b3232c"],
      ["Broker", p.broker === "etrade" ? "E*TRADE" : "IBKR"],
      ["Mode", p.kind.toUpperCase()],
    ],
    "This position is held until the profit stop fills or you sell it by hand. There is no stop loss and no end-of-day exit. NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "fill", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

/**
 * A position was closed — by the profit stop, by hand, or at the broker.
 *
 * The figure is the broker's: what its own fills paid, after its own fees.
 * When those could not be read the engine has only its last quote to go on,
 * and the notice says ESTIMATE in the title, where it cannot be missed — a
 * quote dressed as a result is how a profitable sale once went out as a loss.
 */
function exited(p) {
  const win = p.pnl >= 0;
  const est = p.kind === "live" && p.settled !== "broker";
  const at = p.broker === "etrade" ? "E*TRADE" : "IBKR";
  const held = heldFor(p);
  const title = `${p.kind === "live" ? "" : "[PAPER] "}${p.symbol} closed ${signed(p.pnl)}${est ? " (ESTIMATE)" : ""}`;
  const body = est
    ? `${p.why} · ${at}'s fill is not read yet — this is the last quote, ${price(p.exit)}. The Engine page corrects it.`
    : `${p.why} @ ${price(p.exit)} · held ${held} · ${at}'s own fill, after fees`;
  const html = shell(
    `${win ? "✅" : "🔴"} Auto-trade closed — ${p.symbol} ${signed(p.pnl)}${est ? " (estimate)" : ""}`,
    [
      ["Shares", p.addedQty ? `${p.qty} + ${p.addedQty} added by hand` : p.qty],
      ["Entry", price(p.entry)],
      [est ? "Exit (last quote)" : "Exit (sold at)", price(p.exit)],
      ...(est ? [] : [["Fees", money(p.fees)]]),
      ["Reason", p.why],
      ["Held", held],
      ["P&L (net)", signed(p.pnl), win ? "#0a7d38" : "#b3232c"],
      ...(est ? [["Figure", `ESTIMATE — ${at}'s fill could not be read`, "#b3232c"]] : []),
    ],
    (est
      ? `This figure is worked out from the last quote the engine saw, not from the sale. It is corrected on the Engine page as soon as ${at} can be read. `
      : `Booked from ${at}'s own fills, after its fees.${p.addedQty ? " Shares added by hand are included: the broker keeps one average for the position." : ""} `) +
      "NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "fill", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

/**
 * A warning about an open position that is deep in the red.
 *
 * With no stop loss and one position at a time, a trade that goes against you
 * does not just lose money — it blocks every future trade at its desk until it
 * comes back.
 * That is the single most important thing to know about this configuration, so
 * it is said out loud rather than left for someone to notice.
 */
function underwater(p, pct, rule = {}) {
  const at = p.broker === "etrade" ? "E*TRADE" : "IBKR";
  const title = `⚠️ ${p.symbol} ${signed(p.pnl)} — no stop, still open`;
  const body = `Down ${pct.toFixed(1)}%. The auto-trader opens nothing new at ${at} until this is closed.`;
  const html = shell(
    `⚠️ Auto-trade underwater — ${p.symbol}`,
    [
      ["Shares", p.qty],
      ["Entry", money(p.entry)],
      ["Last", money(p.last)],
      ["Open P&L", signed(p.pnl), "#b3232c"],
      ["Down", `${pct.toFixed(1)}%`, "#b3232c"],
      ["Profit stop", p.trailArmed && p.trailStop > 0 ? `resting at ${price(p.trailStop)}` : `none yet — ${stopRule(rule)}`],
      ["Stop loss", "NONE", "#b3232c"],
    ],
    `No stop loss is set, so this is held until it comes back to a profit or you close it, however long that takes — and the auto-trader opens nothing new at ${at} until then. Close it by hand on the Engine page if you want out. NOVA Auto-Trader · https://nassphx.com/engine`
  );
  fire(title, body, html, { type: "alert", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

// The close order was rejected or cancelled and the shares are STILL THERE
// with no exit order resting against them. This is the one notice that asks
// for action at the broker, so it says exactly what to do.
function closeFailed(p, status) {
  const etrade = p.broker === "etrade";
  const title = `🚨 ${p.symbol} close ${status} — position STILL OPEN`;
  const body = `${p.qty} shares still held with no exit order. Close it ${etrade ? "on E*TRADE" : "in TWS"}.`;
  const html = shell(
    `🚨 Close failed — ${p.symbol} is still open`,
    [
      ["Shares still held", p.qty, "#b3232c"],
      ["Entry", money(p.entry)],
      ["Last", money(p.last)],
      ["Open P&L", signed(p.pnl)],
      ["Close order", String(status), "#b3232c"],
      ["Exit order resting", "NONE — cancelled", "#b3232c"],
    ],
    etrade
      ? "The order sent to close this position at E*TRADE came back " + status + ". The profit stop was already cancelled, so these shares currently have no exit order of any kind. Close the position on E*TRADE (website or app) — outside regular hours with a LIMIT order, which is all E*TRADE accepts then. The engine is holding the trade slot and will not open anything new. NOVA Auto-Trader · https://nassphx.com/engine"
      : "The market order sent to close this position came back " + status + ". Outside regular trading hours IBKR rejects market orders — the 23x5 night session accepts limit orders only. The take-profit order was already cancelled, so these shares currently have no exit order of any kind. Close the position with a LIMIT order in TWS or IBKR mobile. The engine is holding the trade slot and will not open anything new. NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "fill", route: "/engine", symbol: p.symbol });
}

// Fire and forget, always. The caller is on the trading path.
function fire(title, body, html, data) {
  sendMail(title, html).catch(() => {});
  sendPush(title, body, data).catch(() => {});
}

// ---- the test push --------------------------------------------------------

/**
 * Send one push to the owner's phones and report, in detail, what happened.
 *
 * The point of this is the detail. A push that does not arrive has at least
 * six separate causes — no service account on the box, no database to look
 * tokens up in, no token because nobody allowed notifications, a token that
 * went stale at the last reinstall, a rejected OAuth exchange, or FCM itself
 * refusing the message — and "it didn't work" distinguishes none of them. The
 * trading path cannot afford to care, but someone standing in front of a phone
 * wondering why it is silent very much can.
 *
 * Unlike fire(), this one is awaited and returns its result, because the whole
 * value is in the answer.
 */
async function testPush() {
  const out = { ok: false, sent: 0, devices: 0, dead: 0, why: [] };

  if (!push) out.why.push(`no push module loaded (looked at ${PUSH_PATH})`);
  else if (!push.enabled()) out.why.push(`no usable FCM service account at ${push.KEY_PATH}`);
  if (!pool) {
    out.why.push(
      Pool
        ? "no database connection — PGHOST is not set in the engine's environment"
        : "the pg module is missing, so device tokens cannot be looked up"
    );
  }
  if (out.why.length) return out;

  // Deliberately NOT controlTokens(): that returns [] when the query fails,
  // which would report "no phone registered" to someone whose phone is
  // registered perfectly well and whose database is simply unreachable.
  let tokens;
  try {
    tokens = await queryControlTokens();
  } catch (e) {
    out.why.push(`device_tokens lookup failed: ${e.message}`);
    return out;
  }

  out.devices = tokens.length;
  if (!tokens.length) {
    out.why.push(
      `no device registered for ${CONTROL_EMAIL} — sign in on the phone and allow notifications, ` +
      `then try again`
    );
    return out;
  }

  let sent = 0;
  let dead = [];
  try {
    ({ sent, dead } = await push.sendToTokens(tokens, {
      title: "NOVA test push",
      body: "Push is working. A real alert will arrive like this.",
      channel: "nova_alerts",
      data: { type: "test", route: "/settings" },
    }));
  } catch (e) {
    out.why.push(`FCM send failed: ${e.message}`);
    return out;
  }

  out.sent = sent;
  out.dead = dead.length;
  if (dead.length) {
    // Same pruning the real path does: a token FCM has disowned will fail on
    // every future alert, so leaving it behind turns one dead handset into a
    // permanent error in the log.
    await pool
      .query(`delete from public.device_tokens where token = any($1::text[])`, [dead])
      .catch((e) => console.error("[notify] prune:", e.message));
    out.why.push(
      `${dead.length} of ${tokens.length} registered token(s) were dead and have been removed — ` +
      `that is a reinstall or an uninstall, not a misconfiguration`
    );
  }
  if (!sent) out.why.push("FCM accepted no message for any registered device");

  out.ok = sent > 0;
  console.log(`[notify] test push: ${sent}/${tokens.length} sent, ${dead.length} dead`);
  return out;
}

module.exports = { entered, exited, underwater, closeFailed, testPush, CONTROL_EMAIL };
