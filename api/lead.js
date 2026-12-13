// Vercel serverless function: POST /api/lead
// Lead capture for 海外升學指南 (eduguidehk).
//
// Required env vars (set in Vercel project settings, never in code):
//   TELEGRAM_BOT_TOKEN  - bot token from @BotFather
//   TELEGRAM_CHAT_ID    - chat id that receives lead notifications
// The Key names above are preferred, but the values are also recognised
// under any other user-added Key name (see findEnvValue), so a variable
// saved as e.g. "mpf_hk" still works.
// Optional:
//   SHEET_WEBHOOK_URL   - Google Apps Script web-app URL that appends a row
//
// Behaviour: validates the JSON body, sends a Telegram message, and
// (if configured) POSTs the same lead JSON to the Sheet webhook.
// Returns { ok:true } when at least one configured channel succeeds.
// If no channel is configured / all fail, returns 5xx so the frontend
// can fall back to WhatsApp instead of losing the lead silently.

const MAX = {
  name: 80,
  phone: 20,
  childAge: 50,
  destination: 50,
  budget: 80,
  timeline: 50,
  calcSummary: 1000,
  source: 120,
};

function clean(value, max) {
  if (value == null) return "";
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function validate(body) {
  if (!body || typeof body !== "object") return { error: "invalid_body" };
  // Honeypot: real form never fills this; bots often do.
  if (clean(body.website, 100)) return { error: "spam" };

  const lead = {
    name: clean(body.name, MAX.name),
    phone: clean(body.phone || body.whatsapp, MAX.phone).replace(/[\s-]/g, ""),
    childAge: clean(body.childAge, MAX.childAge),
    destination: clean(body.destination, MAX.destination),
    budget: clean(body.budget, MAX.budget),
    timeline: clean(body.timeline, MAX.timeline),
    calcSummary: clean(body.calcSummary, MAX.calcSummary),
    source: clean(body.source, MAX.source) || "eduguidehk",
  };

  if (!lead.name) return { error: "name_required" };
  // Hong Kong mobile: 8 digits, optionally prefixed with +852 / 852.
  const local = lead.phone.replace(/^\+?852/, "");
  if (!/^\d{8}$/.test(local)) return { error: "phone_invalid" };
  lead.phone = local;
  return { lead };
}

function telegramText(lead) {
  const lines = [
    "🎓 新升學資金諮詢 lead（海外升學指南）",
    `稱呼：${lead.name}`,
    `WhatsApp：${lead.phone}（https://wa.me/852${lead.phone}）`,
  ];
  if (lead.childAge) lines.push(`小朋友年齡：${lead.childAge}`);
  if (lead.destination) lines.push(`目的地：${lead.destination}`);
  if (lead.timeline) lines.push(`預計入學：${lead.timeline}`);
  if (lead.budget) lines.push(`預算：${lead.budget}`);
  if (lead.calcSummary) lines.push(`計數機：${lead.calcSummary}`);
  lines.push(`來源：${lead.source}`);
  lines.push(`時間：${new Date().toISOString()}`);
  return lines.join("\n");
}

// Platform/runtime variables that must never be mistaken for user config.
const SYSTEM_ENV_PREFIX =
  /^(VERCEL_|AWS_|NODE|NPM_|CI$|HOME$|PATH$|PWD$|LANG$|TZ$|HOSTNAME$|SHLVL$|_|LAMBDA_|FUNCTIONS_|NOW_)/;

// Find a config value by shape, whatever Key name it was saved under.
// Preferred Keys win; otherwise scan user-added variables only.
// Values are extracted, not required to match end-to-end, so a value
// pasted with quotes, spaces or a label around it still works.
function findEnvValue(env, preferredKeys, extract) {
  for (const key of preferredKeys) {
    const value = env[key] && extract(String(env[key]));
    if (value) return value;
  }
  for (const [key, raw] of Object.entries(env || {})) {
    if (SYSTEM_ENV_PREFIX.test(key)) continue;
    const value = raw && extract(String(raw));
    if (value) return value;
  }
  return "";
}

// Bot token: "<bot id>:<35-ish chars>", possibly pasted with whitespace
// or surrounding text from BotFather's message.
function extractToken(raw) {
  const compact = raw.replace(/\s+/g, "");
  const match = compact.match(/\d{6,}:[A-Za-z0-9_-]{30,}/);
  return match ? match[0] : "";
}

// Chat id: digits only (negative for groups), at least 8 digits so
// ports/years don't match. Tolerates "@", quotes or an "Id:" label,
// but never lifts the bot id out of a token value.
function extractChatId(raw) {
  if (extractToken(raw)) return "";
  const match = raw.replace(/[\s"']/g, "").match(/-?\d{8,16}/);
  return match ? match[0] : "";
}

// Safe diagnostic for not_configured: variable NAMES only, never values,
// plus whether a token-shaped / chat-id-shaped value was found anywhere.
function envDiagnostic(env) {
  const names = Object.keys(env || {}).filter((k) => !SYSTEM_ENV_PREFIX.test(k));
  return {
    envNames: names,
    tokenShapeFound: !!findEnvValue(env, ["TELEGRAM_BOT_TOKEN"], extractToken),
    chatShapeFound: !!findEnvValue(env, ["TELEGRAM_CHAT_ID"], extractChatId),
  };
}

async function sendTelegram(lead, env, fetchFn) {
  const token = findEnvValue(
    env,
    ["TELEGRAM_BOT_TOKEN", "mpf_hk", "Mpfhk_bot", "mpfhk_bot", "MPF_HK", "token"],
    extractToken
  );
  const chatId = findEnvValue(
    env,
    ["TELEGRAM_CHAT_ID", "CHAT_ID", "chat_id", "chatid"],
    extractChatId
  );
  if (!token || !chatId) return { configured: false, ok: false };
  const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: telegramText(lead),
      disable_web_page_preview: true,
    }),
  });
  return { configured: true, ok: !!(res && res.ok) };
}

async function sendSheet(lead, env, fetchFn) {
  const url = env.SHEET_WEBHOOK_URL;
  if (!url) return { configured: false, ok: false };
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...lead, receivedAt: new Date().toISOString() }),
    redirect: "follow",
  });
  return { configured: true, ok: !!(res && res.ok) };
}

async function handleLead(body, env, fetchFn) {
  const { lead, error } = validate(body);
  if (error) return { status: error === "spam" ? 400 : 422, json: { ok: false, error } };

  const results = { telegram: { configured: false, ok: false }, sheet: { configured: false, ok: false } };
  // Run both; one channel failing must not block the other.
  const settled = await Promise.allSettled([
    sendTelegram(lead, env, fetchFn),
    sendSheet(lead, env, fetchFn),
  ]);
  if (settled[0].status === "fulfilled") results.telegram = settled[0].value;
  else results.telegram = { configured: true, ok: false };
  if (settled[1].status === "fulfilled") results.sheet = settled[1].value;
  else results.sheet = { configured: true, ok: false };

  const delivered = {
    telegram: results.telegram.ok,
    sheet: results.sheet.ok,
  };
  if (delivered.telegram || delivered.sheet) {
    return { status: 200, json: { ok: true, delivered } };
  }
  const anyConfigured = results.telegram.configured || results.sheet.configured;
  if (anyConfigured) {
    return { status: 502, json: { ok: false, error: "delivery_failed", delivered } };
  }
  return {
    status: 503,
    json: { ok: false, error: "not_configured", delivered, diagnostic: envDiagnostic(env) },
  };
}

module.exports = async (req, res) => {
  // Same-origin only: reject cross-origin browser posts.
  const origin = req.headers && req.headers.origin;
  const host = req.headers && req.headers.host;
  if (origin && host) {
    let originHost = null;
    try { originHost = new URL(origin).host; } catch (e) { /* malformed */ }
    if (originHost !== host) {
      return res.status(403).json({ ok: false, error: "cross_origin" });
    }
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body) return res.status(400).json({ ok: false, error: "invalid_json" });

  try {
    const { status, json } = await handleLead(body, process.env, fetch);
    return res.status(status).json(json);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "server_error" });
  }
};

// Exported for local tests.
module.exports.handleLead = handleLead;
module.exports.validate = validate;
module.exports.telegramText = telegramText;
module.exports.envDiagnostic = envDiagnostic;
