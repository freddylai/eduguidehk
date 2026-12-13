// Vercel serverless function: POST /api/lead
// Lead capture for 海外升學指南 (eduguidehk).
//
// Required env vars (set in Vercel project settings, never in code):
//   TELEGRAM_BOT_TOKEN  - bot token from @BotFather
//                         (fallbacks: mpf_hk, Mpfhk_bot, MPF_HK)
//   TELEGRAM_CHAT_ID    - chat id that receives lead notifications
//                         (fallback: CHAT_ID)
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

async function sendTelegram(lead, env, fetchFn) {
  const token =
    env.TELEGRAM_BOT_TOKEN || env.mpf_hk || env.Mpfhk_bot || env.MPF_HK;
  const chatId = env.TELEGRAM_CHAT_ID || env.CHAT_ID;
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
  return {
    status: anyConfigured ? 502 : 503,
    json: { ok: false, error: anyConfigured ? "delivery_failed" : "not_configured", delivered },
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
