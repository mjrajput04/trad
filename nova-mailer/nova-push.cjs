// NOVA Push — Firebase Cloud Messaging HTTP v1 sender.
//
// Used by nova-mailer. Sends a push to a user's phones at the same moment it
// sends them the email, and prunes tokens FCM says are dead.
//
// Why there is no google-auth-library here: this process runs with
// NODE_PATH=/var/www/admin-api/node_modules, which has nodemailer and pg and
// nothing else. Adding a dependency means an npm install on a box that is
// currently trading. An HTTP v1 access token is a JWT signed with the service
// account's RSA key and exchanged at Google's token endpoint — about forty
// lines with node's own crypto, and no new moving parts.
//
// The legacy FCM server-key API ("https://fcm.googleapis.com/fcm/send") was
// shut off in June 2024, which is why a service account is needed at all.
//
// Setup, once:
//   1. Firebase console -> Project settings -> Service accounts
//      -> Generate new private key.  It downloads a JSON file.
//   2. Put it on this box, readable only by the user pm2 runs as:
//        /var/www/nova-mailer/fcm-service-account.json
//        chmod 600 /var/www/nova-mailer/fcm-service-account.json
//   3. Optionally set FCM_SERVICE_ACCOUNT=/some/other/path in the env.
//
// Without that file this module loads fine and every send is a no-op, so the
// mailer keeps working on email alone.

const fs = require("fs");
const crypto = require("crypto");

const KEY_PATH =
  process.env.FCM_SERVICE_ACCOUNT || "/var/www/nova-mailer/fcm-service-account.json";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

let account = null;
try {
  account = JSON.parse(fs.readFileSync(KEY_PATH, "utf8"));
  if (!account.private_key || !account.client_email || !account.project_id) {
    console.error("[push] service account JSON is missing fields — push OFF");
    account = null;
  }
} catch (e) {
  console.error(`[push] no service account at ${KEY_PATH} — push OFF (${e.code || e.message})`);
}

const enabled = () => account !== null;

// ---- OAuth: a self-signed JWT exchanged for an access token ----

let cachedToken = null;
let cachedUntil = 0;

const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function accessToken() {
  // Re-use until five minutes before expiry; Google issues these for an hour,
  // and minting one per alert would be a pointless round trip every time.
  if (cachedToken && Date.now() < cachedUntil) return cachedToken;

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: account.client_email,
    scope: SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${b64url(signer.sign(account.private_key))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`token exchange ${res.status}: ${body.error_description || body.error || "no token"}`);
  }
  cachedToken = body.access_token;
  cachedUntil = Date.now() + Math.max(60, (body.expires_in || 3600) - 300) * 1000;
  return cachedToken;
}

// ---- sending ----

/**
 * Send one notification to many device tokens.
 *
 * HTTP v1 has no multicast endpoint (the /batch one was retired with the
 * legacy API), so this is one request per token, eight at a time: enough to
 * clear a few hundred phones in a second without opening a connection per
 * device.
 *
 * @param {string[]} tokens
 * @param {{title: string, body: string, data?: Record<string,string>, channel?: string}} msg
 * @returns {Promise<{sent: number, dead: string[]}>} dead = tokens to delete
 */
async function sendToTokens(tokens, msg) {
  if (!enabled() || !tokens.length) return { sent: 0, dead: [] };

  let auth;
  try {
    auth = await accessToken();
  } catch (e) {
    console.error("[push] auth:", e.message);
    return { sent: 0, dead: [] };
  }

  const url = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;
  // Every value in `data` must be a string: FCM rejects the whole message if
  // one is a number, which is an easy way to lose an alert silently.
  const data = Object.fromEntries(
    Object.entries(msg.data || {}).map(([k, v]) => [k, String(v ?? "")])
  );

  const dead = [];
  let sent = 0;

  const sendOne = async (token) => {
    const payload = {
      message: {
        token,
        notification: { title: msg.title, body: msg.body },
        data,
        android: {
          priority: "high",
          notification: {
            channel_id: msg.channel || "nova_alerts",
            // Matches the intent-filter in AndroidManifest.xml, so tapping the
            // banner reaches the Flutter side instead of just opening the app.
            click_action: "FLUTTER_NOTIFICATION_CLICK",
          },
        },
      },
    };
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      sent++;
      return;
    }
    const err = await res.json().catch(() => ({}));
    const status = err?.error?.status || "";
    const detail = err?.error?.details?.[0]?.errorCode || "";
    // UNREGISTERED: the app was uninstalled or the token rotated. INVALID_ARGUMENT
    // on the token field: it was never valid. Either way the row is rubbish and
    // keeping it means a failed request on every future alert, forever.
    if (status === "NOT_FOUND" || detail === "UNREGISTERED" || status === "INVALID_ARGUMENT") {
      dead.push(token);
    } else {
      console.error(`[push] ${res.status} ${status}: ${err?.error?.message || ""}`);
    }
  };

  const queue = [...tokens];
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length) {
      const t = queue.shift();
      await sendOne(t).catch((e) => console.error("[push] send:", e.message));
    }
  });
  await Promise.all(workers);

  return { sent, dead };
}

module.exports = { enabled, sendToTokens, KEY_PATH };
