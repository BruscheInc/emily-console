// Facebook Messenger + Instagram DMs → Buzzin tickets, and replies back.
// Setup (one time): a Meta app of type Business owned by the Brusche business portfolio, with Messenger + Instagram added.
// Staff save the App ID + App Secret in Settings, click Connect, pick the Pages. Buzzin then:
//   • subscribes the app's webhooks (page + instagram) to PUBLIC_URL/meta/webhook,
//   • subscribes each Page to the app,
//   • turns every incoming DM into a ticket (channel facebook / instagram) and sends replies through the Send API.
const crypto = require("crypto");
const core = require("./core");
const { db } = core;

const GRAPH = "https://graph.facebook.com/v23.0";
const KEY = "meta_connection";
const PUBLIC_URL = () => (process.env.PUBLIC_URL || "https://emily-console-production.up.railway.app").replace(/\/$/, "");
const R = () => require("./returns");
const SCOPES = ["pages_show_list", "pages_messaging", "pages_manage_metadata", "pages_read_engagement", "business_management",
  "instagram_basic", "instagram_manage_messages"];
const REUSE_DAYS = 14;   // a new DM within this many days of the last one goes on the same ticket

let cache = null;
async function conf() {
  if (cache) return cache;
  const r = (await db(`SELECT value FROM emily_settings WHERE key=$1`, [KEY])).rows[0];
  cache = Object.assign({ app_id: "", app_secret: "", verify_token: "", pages: [] }, (r && r.value) || {});
  if (!cache.verify_token) { cache.verify_token = crypto.randomBytes(16).toString("hex"); await save({}); }
  return cache;
}
async function save(patch, who) {
  const c = Object.assign({}, cache || {}, patch);
  await db(`INSERT INTO emily_settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
            ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`, [KEY, c, who || "system"]);
  cache = c; return c;
}

async function graph(method, path, { token, body, query } = {}) {
  const qs = new URLSearchParams(Object.assign({}, query || {}, token ? { access_token: token } : {})).toString();
  const r = await fetch(`${GRAPH}/${path.replace(/^\//, "")}${qs ? `?${qs}` : ""}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error((j.error && (j.error.error_user_msg || j.error.message)) || `Meta ${r.status}`); e.code = j.error && j.error.code; e.sub = j.error && j.error.error_subcode; throw e; }
  return j;
}

async function migrate() {
  await db(`CREATE TABLE IF NOT EXISTS meta_threads (
    key TEXT PRIMARY KEY, platform TEXT NOT NULL, page_id TEXT NOT NULL, account_id TEXT NOT NULL, user_id TEXT NOT NULL,
    ticket_id BIGINT, name TEXT, username TEXT, last_inbound_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`);
  await db(`CREATE INDEX IF NOT EXISTS meta_threads_ticket ON meta_threads (ticket_id)`);
}
async function init() { await migrate(); await conf(); }

/* ---------- status / settings ---------- */
async function status() {
  const c = await conf();
  return { app_id: c.app_id, config_id: c.config_id || "", has_secret: !!c.app_secret, verify_token: c.verify_token, webhook_url: `${PUBLIC_URL()}/meta/webhook`,
    redirect_url: `${PUBLIC_URL()}/meta/callback`, connected_by: c.connected_by || null, connected_at: c.connected_at || null,
    webhooks: c.webhooks || null, last_event_at: c.last_event_at || null, last_error: c.last_error || null,
    pages: (c.pages || []).map((p) => ({ id: p.id, name: p.name, store: p.store, ig_id: p.ig_id || null, ig_username: p.ig_username || null, subscribed: !!p.subscribed, error: p.error || null })) };
}
async function saveKeys({ app_id, app_secret, config_id }, who) {
  const patch = {};
  if (config_id != null) { const v = String(config_id).trim(); if (v && !/^\d{5,25}$/.test(v)) throw new Error("The Configuration ID is a long number (Facebook Login for Business → Configurations)."); patch.config_id = v; }
  if (app_id != null) { if (!/^\d{5,25}$/.test(String(app_id).trim())) throw new Error("The App ID is a long number from the app's dashboard."); patch.app_id = String(app_id).trim(); }
  if (app_secret) { if (!/^[0-9a-f]{32}$/i.test(String(app_secret).trim())) throw new Error("The App Secret is 32 letters and numbers (App settings → Basic → Show)."); patch.app_secret = String(app_secret).trim(); }
  await save(patch, who);
  return status();
}
async function setPageStore(pageId, store, who) {
  const c = await conf();
  if (!["lb", "lbo"].includes(store)) throw new Error("Pick a store.");
  const pages = (c.pages || []).map((p) => (p.id === pageId ? { ...p, store } : p));
  await save({ pages }, who); return status();
}
async function disconnect(pageId, who) {
  const c = await conf();
  const p = (c.pages || []).find((x) => x.id === pageId);
  if (p) await graph("DELETE", `${p.id}/subscribed_apps`, { token: p.token }).catch(() => {});
  await save({ pages: (c.pages || []).filter((x) => x.id !== pageId) }, who);
  return status();
}

/* ---------- connect (Facebook Login) ---------- */
const pending = new Map();   // state → { who, at }
async function connectUrl(who) {
  const c = await conf();
  if (!c.app_id || !c.app_secret) throw new Error("Save the App ID and App Secret first.");
  const state = crypto.randomBytes(16).toString("hex");
  pending.set(state, { who, at: Date.now() });
  for (const [k, v] of pending) if (Date.now() - v.at > 30 * 60e3) pending.delete(k);
  // Business-type apps use Facebook Login for Business: the permissions come from a saved Configuration (config_id), not a scope list.
  const q = { client_id: c.app_id, redirect_uri: `${PUBLIC_URL()}/meta/callback`, state, response_type: "code" };
  if (c.config_id) { q.config_id = c.config_id; q.override_default_response_type = "true"; } else q.scope = SCOPES.join(",");
  return `https://www.facebook.com/v23.0/dialog/oauth?` + new URLSearchParams(q);
}
async function callback({ code, state, error, error_description }) {
  if (error) throw new Error(error_description || error);
  const p = pending.get(String(state || "")); pending.delete(String(state || ""));
  if (!p) throw new Error("This sign-in link expired. Start again from Buzzin Settings.");
  const c = await conf();
  const short = await graph("GET", "oauth/access_token", { query: { client_id: c.app_id, client_secret: c.app_secret, redirect_uri: `${PUBLIC_URL()}/meta/callback`, code } });
  const long = await graph("GET", "oauth/access_token", { query: { grant_type: "fb_exchange_token", client_id: c.app_id, client_secret: c.app_secret, fb_exchange_token: short.access_token } });
  const acc = await graph("GET", "me/accounts", { token: long.access_token, query: { fields: "id,name,access_token,instagram_business_account{id,username}", limit: "100" } });
  const old = new Map((c.pages || []).map((x) => [x.id, x]));
  const pages = [];
  for (const a of acc.data || []) {
    const prev = old.get(a.id) || {};
    const store = prev.store || (/outlet/i.test(a.name) ? "lbo" : "lb");
    const pg = { id: a.id, name: a.name, token: a.access_token, store, ig_id: a.instagram_business_account ? a.instagram_business_account.id : null,
      ig_username: a.instagram_business_account ? a.instagram_business_account.username : null, subscribed: false, error: null };
    try {
      await graph("POST", `${a.id}/subscribed_apps`, { token: a.access_token, query: { subscribed_fields: "messages,messaging_postbacks,message_echoes,message_reads" } });
      pg.subscribed = true;
    } catch (e) { pg.error = e.message; }
    pages.push(pg);
  }
  if (!pages.length) throw new Error("Facebook didn't return any Pages. Make sure you picked the Larkspur Page(s) on the permissions screen, and that you're an admin of them.");
  // App-level webhook subscriptions (so nobody has to paste the URL into the Meta dashboard).
  const appTok = `${c.app_id}|${c.app_secret}`; const webhooks = {};
  for (const [object, fields] of [["page", "messages,messaging_postbacks,message_echoes"], ["instagram", "messages,messaging_postbacks"]]) {
    try { await graph("POST", `${c.app_id}/subscriptions`, { token: appTok, query: { object, callback_url: `${PUBLIC_URL()}/meta/webhook`, verify_token: c.verify_token, fields } }); webhooks[object] = "ok"; }
    catch (e) { webhooks[object] = e.message; }
  }
  await save({ pages, webhooks, connected_by: p.who, connected_at: new Date().toISOString(), last_error: null }, p.who);
  await core.audit({ kind: "meta-connected", detail: pages.map((x) => `${x.name}${x.ig_username ? ` + @${x.ig_username}` : ""}`).join(", "), who: p.who }).catch(() => {});
  return { pages, webhooks };
}

/* ---------- incoming webhook ---------- */
function verifySignature(raw, header) {
  const c = cache; if (!c || !c.app_secret || !raw || !header) return false;
  const want = "sha256=" + crypto.createHmac("sha256", c.app_secret).update(raw).digest("hex");
  const a = Buffer.from(want), b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function profileOf(platform, userId, page) {
  try {
    if (platform === "instagram") { const u = await graph("GET", userId, { token: page.token, query: { fields: "name,username" } }); return { name: u.name || (u.username ? `@${u.username}` : null), username: u.username || null }; }
    const u = await graph("GET", userId, { token: page.token, query: { fields: "first_name,last_name" } });
    return { name: [u.first_name, u.last_name].filter(Boolean).join(" ") || null, username: null };
  } catch (_) { return { name: null, username: null }; }
}

async function saveAttachments(ticketId, atts) {
  const out = [], links = [];
  for (const a of atts || []) {
    const url = a && a.payload && a.payload.url;
    if (!url) { if (a && a.type) links.push(`[${a.type}]`); continue; }
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 20e6) throw new Error("too big");
      const ct = r.headers.get("content-type") || "application/octet-stream";
      const ext = (ct.split("/")[1] || "bin").split(";")[0];
      out.push(await core.saveFile({ ticketId, name: `${a.type || "file"}-${Date.now()}.${ext}`, contentType: ct, buffer: buf, by: "Meta" }));
    } catch (_) { links.push(`[${a.type || "attachment"}] ${url}`); }
  }
  return { files: out, links };
}

async function onMessage(platform, accountId, ev) {
  const c = await conf();
  const page = (c.pages || []).find((p) => (platform === "instagram" ? p.ig_id === accountId : p.id === accountId));
  if (!page) return;
  const m = ev.message || {}; const echo = !!m.is_echo;
  const userId = echo ? (ev.recipient && ev.recipient.id) : (ev.sender && ev.sender.id);
  if (!userId || !m.mid) return;
  const extId = `meta:${m.mid}`;
  if ((await db(`SELECT 1 FROM hd_messages WHERE external_id=$1`, [extId])).rows[0]) return;   // already have it (e.g. our own reply's echo)
  const key = `${platform}:${accountId}:${userId}`;
  let th = (await db(`SELECT * FROM meta_threads WHERE key=$1`, [key])).rows[0];
  if (echo && !(th && th.ticket_id)) return;   // a message the team sent from Meta to someone with no ticket yet — nothing to attach it to
  const at = new Date(Number(ev.timestamp) || Date.now()).toISOString();
  const def = R().STORE_DEFS[page.store] || R().STORE_DEFS.lb;
  const label = platform === "instagram" ? "Instagram" : "Facebook";
  if (!th) {
    const who = await profileOf(platform, userId, page);
    await db(`INSERT INTO meta_threads (key, platform, page_id, account_id, user_id, name, username) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (key) DO NOTHING`,
      [key, platform, page.id, accountId, userId, who.name, who.username]);
    th = (await db(`SELECT * FROM meta_threads WHERE key=$1`, [key])).rows[0];
  }
  let t = th.ticket_id ? (await db(`SELECT id, status, last_message_at FROM hd_tickets WHERE id=$1`, [th.ticket_id])).rows[0] : null;
  if (t && !echo && t.status === "closed" && Date.now() - new Date(t.last_message_at || 0).getTime() > REUSE_DAYS * 86400e3) t = null;
  const text = m.text || "";
  let ticketId = t && t.id;
  if (!ticketId) {
    ticketId = (await db(`SELECT nextval('hd_local_ticket_seq')::bigint AS id`)).rows[0].id;
    const subject = `${label} message: ${(text || "(photo)").replace(/\s+/g, " ").slice(0, 70)}`;
    await db(`INSERT INTO hd_tickets (id,source,subject,brand,mailbox,channel,status,customer_email,customer_name,tags,messages_count,created_at,updated_at,last_message_at,last_inbound_at)
              VALUES ($1,'meta',$2,$3,$4,$5,'open',NULL,$6,$7,0,$8,$8,$8,$8)`,
      [ticketId, subject, core.brandForAddress(def.support) || def.name, def.support, platform, th.name || (th.username ? `@${th.username}` : `${label} customer`), [platform, "social-dm"], at]);
    await db(`UPDATE meta_threads SET ticket_id=$2, updated_at=now() WHERE key=$1`, [key, ticketId]);
  }
  const { files, links } = await saveAttachments(ticketId, m.attachments);
  const body = [text, ...links].filter(Boolean).join("\n") || (files.length ? "(sent a photo)" : "(sent a message Buzzin can't show — open it in Meta Business Suite)");
  const replyTo = m.reply_to && m.reply_to.story ? `\n\n(Replying to your story: ${m.reply_to.story.url || ""})` : "";
  await db(`INSERT INTO hd_messages (ticket_id,source,external_id,from_agent,internal,channel,sender_name,sender_email,to_emails,subject,body_text,attachments,sent_by,at)
            VALUES ($1,'meta',$2,$3,false,$4,$5,NULL,$6,NULL,$7,$8,$9,$10) ON CONFLICT (external_id) DO NOTHING`,
    [ticketId, extId, echo, platform, echo ? page.name : (th.name || th.username || label), [], body + replyTo, JSON.stringify(files), echo ? "Meta Business Suite" : null, at]);
  if (echo) {
    await db(`UPDATE hd_tickets SET last_message_at=$2, last_outbound_at=$2, updated_at=now(), messages_count=(SELECT count(*) FROM hd_messages WHERE ticket_id=$1) WHERE id=$1`, [ticketId, at]);
    return;
  }
  await db(`UPDATE hd_tickets SET status='open', last_message_at=$2, last_inbound_at=$2, updated_at=now(), messages_count=(SELECT count(*) FROM hd_messages WHERE ticket_id=$1) WHERE id=$1`, [ticketId, at]);
  await db(`UPDATE meta_threads SET last_inbound_at=$2, updated_at=now() WHERE key=$1`, [key, at]);
  core.setTicketOrder(ticketId, text).catch(() => {});
  core.emitInbound(ticketId);
}

async function handleWebhook(body) {
  const c = await conf();
  const platform = body && body.object === "instagram" ? "instagram" : body && body.object === "page" ? "facebook" : null;
  if (!platform) return;
  await save({ last_event_at: new Date().toISOString() }).catch(() => {});
  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      try {
        if (ev.message) await onMessage(platform, String(entry.id), ev);
        else if (ev.postback) await onMessage(platform, String(entry.id), { ...ev, message: { mid: ev.postback.mid || `pb-${ev.timestamp}-${ev.sender && ev.sender.id}`, text: ev.postback.title || ev.postback.payload } });
      } catch (e) { console.error(`meta webhook ${platform}:`, e.message); await save({ last_error: `${new Date().toISOString().slice(0, 16)} ${e.message}` }).catch(() => {}); }
    }
  }
  void c;
}

/* ---------- replies ---------- */
function chunks(text, max) {
  const out = []; let s = String(text || "").trim();
  while (s.length > max) { let i = s.lastIndexOf("\n", max); if (i < max * 0.5) i = s.lastIndexOf(" ", max); if (i < max * 0.5) i = max; out.push(s.slice(0, i).trim()); s = s.slice(i).trim(); }
  if (s) out.push(s); return out;
}
async function sendReply(t, { text, files = [], who, via }) {
  const th = (await db(`SELECT * FROM meta_threads WHERE ticket_id=$1 ORDER BY updated_at DESC LIMIT 1`, [t.id])).rows[0];
  if (!th) throw new Error("Couldn't find the Facebook/Instagram conversation for this ticket.");
  const c = await conf();
  const page = (c.pages || []).find((p) => p.id === th.page_id);
  if (!page) throw new Error("That Facebook Page isn't connected anymore — reconnect it in Settings → Facebook & Instagram.");
  const label = th.platform === "instagram" ? "Instagram" : "Facebook";
  const hours = th.last_inbound_at ? (Date.now() - new Date(th.last_inbound_at).getTime()) / 3600e3 : 999;
  if (hours > 24 * 7) throw new Error(`It's been more than 7 days since this customer last messaged, and ${label} doesn't allow a reply now. Ask them to message the page again.`);
  const base = hours > 24 ? { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" } : { messaging_type: "RESPONSE" };
  const max = th.platform === "instagram" ? 1000 : 2000;
  const mids = [];
  const send = async (message) => {
    try { const r = await graph("POST", `${page.id}/messages`, { token: page.token, body: { recipient: { id: th.user_id }, message, ...base } }); mids.push(r.message_id); }
    catch (e) {
      if (hours > 24 && /outside|window|tag|permission/i.test(e.message)) throw new Error(`${label} only allows replies within 24 hours of the customer's last message (it's been ${Math.round(hours)} hours). Meta hasn't approved late replies for this app.`);
      throw new Error(`${label} didn't send it: ${e.message}`);
    }
  };
  for (const part of chunks(text, max)) await send({ text: part });
  const sentFiles = [];
  for (const fid of files) {
    const f = await core.getFile(String(fid)); if (!f) continue;
    const type = /^image\//.test(f.content_type) ? "image" : /^video\//.test(f.content_type) ? "video" : /^audio\//.test(f.content_type) ? "audio" : "file";
    if (th.platform === "instagram" && type === "file") throw new Error("Instagram only accepts photos and videos — send PDFs by email instead.");
    await send({ attachment: { type, payload: { url: PUBLIC_URL() + core.fileUrl("", String(fid)), is_reusable: false } } });
    sentFiles.push({ name: f.name, content_type: f.content_type, size: f.buffer.length, file_id: String(fid) });
  }
  const at = new Date().toISOString();
  await db(`INSERT INTO hd_messages (ticket_id,source,external_id,from_agent,internal,channel,sender_name,sender_email,to_emails,subject,body_text,attachments,sent_by,at)
            VALUES ($1,'meta',$2,true,false,$3,$4,NULL,$5,NULL,$6,$7,$8,$9) ON CONFLICT (external_id) DO NOTHING`,
    [t.id, `meta:${mids[0] || crypto.randomUUID()}`, th.platform, page.name, [], String(text), JSON.stringify(sentFiles), who, at]);
  // the other parts' echoes shouldn't show up as extra messages
  for (const mid of mids.slice(1)) await db(`INSERT INTO hd_messages (ticket_id,source,external_id,from_agent,internal,channel,body_text,at) VALUES ($1,'meta',$2,true,true,$3,'(part of the reply above)',$4) ON CONFLICT (external_id) DO NOTHING`, [t.id, `meta:${mid}`, th.platform, at]).catch(() => {});
  await db(`UPDATE hd_tickets SET last_message_at=$2, last_outbound_at=$2, updated_at=$2, status='open', messages_count=(SELECT count(*) FROM hd_messages WHERE ticket_id=$1) WHERE id=$1`, [t.id, at]);
  await db(`INSERT INTO hd_events (ticket_id,kind,detail,user_name) VALUES ($1,'reply',$2,$3)`, [t.id, `sent via ${label} (${page.name})${via ? ` (${via})` : ""}`, who]);
  return { ok: true, via: th.platform, mailbox: page.name, to: th.name || th.username || label, attached: sentFiles.length };
}

/* ---------- routes ---------- */
function routes(app, { guard, actorOf }) {
  app.get("/meta/webhook", async (req, res) => {
    const c = await conf().catch(() => null); if (!c) return res.status(503).send("try again");
    if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === c.verify_token) return res.send(String(req.query["hub.challenge"] || ""));
    res.status(403).send("bad verify token");
  });
  app.post("/meta/webhook", async (req, res) => {
    if (!(await conf().catch(() => null))) return res.status(503).send("try again");
    if (!verifySignature(req.rawBody, req.headers["x-hub-signature-256"])) return res.status(403).send("bad signature");
    res.sendStatus(200);   // answer Meta right away; process after
    handleWebhook(req.body).catch((e) => console.error("meta webhook:", e.message));
  });
  app.get("/meta/connect", async (req, res) => {
    if (!guard(req, res)) return;
    try { res.redirect(await connectUrl(actorOf(req))); } catch (e) { res.status(400).send(page("Can't connect yet", e.message)); }
  });
  app.get("/meta/callback", async (req, res) => {
    try {
      const r = await callback(req.query);
      res.send(page("✅ Facebook & Instagram connected", `<ul>${r.pages.map((p) => `<li><b>${esc(p.name)}</b>${p.ig_username ? ` + Instagram @${esc(p.ig_username)}` : " (no Instagram linked to this Page)"}${p.error ? ` — <span style="color:#c33">${esc(p.error)}</span>` : ""}</li>`).join("")}</ul>
        ${Object.entries(r.webhooks).filter(([, v]) => v !== "ok").map(([k, v]) => `<p style="color:#c33">Couldn't turn on ${k} messages automatically: ${esc(v)}</p>`).join("")}
        <p>New messages will show up in Buzzin as tickets. You can close this tab.</p>`));
    } catch (e) { res.status(400).send(page("Connection failed", esc(e.message))); }
  });
  app.get("/api/meta/status", async (req, res) => { if (!guard(req, res)) return; try { res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.post("/api/meta/keys", async (req, res) => { if (!guard(req, res)) return; try { res.json(await saveKeys(req.body || {}, actorOf(req))); } catch (e) { res.status(400).json({ error: e.message }); } });
  app.post("/api/meta/page", async (req, res) => {
    if (!guard(req, res)) return;
    try { const b = req.body || {}; res.json(b.remove ? await disconnect(String(b.id), actorOf(req)) : await setPageStore(String(b.id), b.store, actorOf(req))); } catch (e) { res.status(400).json({ error: e.message }); }
  });
}
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
const page = (title, html) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;padding:40px;max-width:640px;color:#2b2930"><h2>${title}</h2>${html}</body>`;

module.exports = { init, routes, sendReply, handleWebhook, status };
