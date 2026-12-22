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

const path = require("path");

const CONTROL_EMAIL = (process.env.CONTROL_EMAIL || "vivekvora3226@gmail.com").toLowerCase();
const PUSH_PATH = process.env.NOVA_PUSH_PATH || "/var/www/nova-mailer/nova-push.cjs";

let nodemailer = null;
let Pool = null;
let push = null;

try { nodemailer = require("nodemailer"); } catch (e) { console.error("[notify] nodemailer missing:", e.message); }
try { ({ Pool } = require("pg")); } catch (e) { console.error("[notify] pg missing:", e.message); }
try { push = require(PUSH_PATH); } catch (e) { console.error(`[notify] no push module at ${PUSH_PATH} — email only (${e.code || e.message})`); }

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

// The control account's phones. Looked up every time rather than cached: a
// reinstall issues a new token, and a trade notice is exactly the one you do
// not want going to a dead handset.
async function controlTokens() {
  if (!pool || !push || !push.enabled()) return [];
  try {
    const { rows } = await pool.query(
      `select t.token
         from public.device_tokens t
         join auth.users u on u.id = t.user_id
        where lower(u.email) = $1`,
      [CONTROL_EMAIL]
    );
    return rows.map((r) => r.token);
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

// ---- the three events -----------------------------------------------------

/** A position was opened. */
function entered(p) {
  const dirWord = p.dir > 0 ? "BUY" : "SHORT";
  const title = `${p.kind === "live" ? "" : "[PAPER] "}${dirWord} ${p.qty} ${p.symbol} @ ${money(p.ref)}`;
  const body = `Target ${money(p.target)} (${signed(p.targetUsd)}) · no stop loss set`;
  const html = shell(
    `🟢 Auto-trade opened — ${dirWord} ${p.symbol}`,
    [
      ["Shares", p.qty],
      ["Entry (ref)", money(p.ref)],
      ["Notional", money(p.qty * p.ref)],
      ["Target", `${money(p.target)} (${signed(p.targetUsd)})`, "#0a7d38"],
      ["Stop loss", "NONE — held until target", "#b3232c"],
      ["Mode", p.kind.toUpperCase()],
    ],
    "This position is held until the target fills. There is no stop and no end-of-day exit. NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "fill", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

/** A position was closed — at target, or by hand. */
function exited(p) {
  const win = p.pnl >= 0;
  const held = p.opened ? `${Math.max(1, Math.round((Date.now() - p.opened) / 86400000))}d` : "—";
  const title = `${p.kind === "live" ? "" : "[PAPER] "}${p.symbol} closed ${signed(p.pnl)}`;
  const body = `${p.why} @ ${money(p.exit)} · held ${held} · scanning for the next trade`;
  const html = shell(
    `${win ? "✅" : "🔴"} Auto-trade closed — ${p.symbol} ${signed(p.pnl)}`,
    [
      ["Shares", p.qty],
      ["Entry", money(p.entry)],
      ["Exit", money(p.exit)],
      ["Reason", p.why],
      ["Held", held],
      ["P&L (net)", signed(p.pnl), win ? "#0a7d38" : "#b3232c"],
    ],
    "The engine is flat again and will take the next qualifying setup. NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "fill", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

/**
 * A warning about an open position that is deep in the red.
 *
 * With no stop loss and one position at a time, a trade that goes against you
 * does not just lose money — it blocks every future trade until it comes back.
 * That is the single most important thing to know about this configuration, so
 * it is said out loud rather than left for someone to notice.
 */
function underwater(p, pct) {
  const title = `⚠️ ${p.symbol} ${signed(p.pnl)} — no stop, still open`;
  const body = `Down ${pct.toFixed(1)}%. No new trades until this closes at ${money(p.target)}.`;
  const html = shell(
    `⚠️ Auto-trade underwater — ${p.symbol}`,
    [
      ["Shares", p.qty],
      ["Entry", money(p.entry)],
      ["Last", money(p.last)],
      ["Open P&L", signed(p.pnl), "#b3232c"],
      ["Down", `${pct.toFixed(1)}%`, "#b3232c"],
      ["Target", money(p.target)],
      ["Stop loss", "NONE", "#b3232c"],
    ],
    "No stop loss is set, so this will be held until the target fills however long that takes — and no new trade can open until then. Close it by hand on the Engine page if you want out. NOVA Auto-Trader · https://nassphx.com/engine"
  );
  fire(title, body, html, { type: "alert", route: `/stock/${p.symbol}`, symbol: p.symbol });
}

// Fire and forget, always. The caller is on the trading path.
function fire(title, body, html, data) {
  sendMail(title, html).catch(() => {});
  sendPush(title, body, data).catch(() => {});
}

module.exports = { entered, exited, underwater, CONTROL_EMAIL };
