/* =============================================================================================
 *  Buzzin Marketing · contacts, consent and events  (Phase 1)
 *
 *  One Brusche profile per person; profiles don't belong to a store (see mk-merge.js). Built from:
 *    • the Klaviyo copy (hd_klaviyo_profiles)  — consent, properties, last activity, lists
 *    • Shopify customers (bulk export)          — consent, orders count, spend, address
 *    • Shopify orders (bulk export)             — "placed order" events with items and sizes
 *  Consent: the most recent change wins, except a bounce or spam complaint, which always stops email.
 *  Klaviyo's "manually suppressed" (used to save on billing) is NOT an unsubscribe: those people keep
 *  their consent and start in the "lapsed" tier.
 *
 *  Nothing here sends anything.
 * ============================================================================================= */
const readline = require("readline");
const { Readable } = require("stream");
const core = require("./core");
const { db } = core;
// Short-lived cache for heavy counts over the whole audience (173k+ profiles). Counts a minute or two old are fine on screen.
const MEMO = new Map();
async function memo(key, ttlMs, fn) {
  const h = MEMO.get(key); if (h && h.t > Date.now()) return h.p;
  const p = Promise.resolve().then(fn); MEMO.set(key, { t: Date.now() + ttlMs, p });
  p.catch(() => MEMO.delete(key)); return p;
}
// Recompute in the background and swap in when ready, so nobody waits on these counts.
async function warm(key, ttlMs, fn) { try { const v = await fn(); MEMO.set(key, { t: Date.now() + ttlMs, p: Promise.resolve(v) }); } catch (_) {} }
const clearMemo = (prefix) => { for (const k of MEMO.keys()) if (!prefix || k.startsWith(prefix)) MEMO.delete(k); };
const R = () => require("./returns");

const STORES = { lb: "Larkspur Baby", lbo: "Larkspur Baby Outlet" };
const CONSENT_RANK = { stopped: 4, unsubscribed: 3, subscribed: 2, never: 1 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normEmail = (e) => { const s = String(e || "").trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null; };
const normPhone = (p) => { const d = String(p || "").replace(/[^\d+]/g, ""); if (!d) return null; if (d.startsWith("+")) return d; if (d.length === 10) return "+1" + d; if (d.length === 11 && d.startsWith("1")) return "+" + d; return d.length >= 8 ? "+" + d : null; };

async function migrate() {
  await db(`CREATE TABLE IF NOT EXISTS mk_profiles (
    id BIGSERIAL PRIMARY KEY, store TEXT NOT NULL, email TEXT, phone TEXT, first_name TEXT, last_name TEXT,
    shopify_id TEXT, klaviyo_id TEXT, city TEXT, region TEXT, country TEXT, zip TEXT, timezone TEXT,
    props JSONB NOT NULL DEFAULT '{}', email_consent TEXT NOT NULL DEFAULT 'never', email_consent_at TIMESTAMPTZ,
    sms_consent TEXT NOT NULL DEFAULT 'never', sms_consent_at TIMESTAMPTZ,
    orders_count INT NOT NULL DEFAULT 0, total_spent NUMERIC(12,2) NOT NULL DEFAULT 0, first_order_at TIMESTAMPTZ, last_order_at TIMESTAMPTZ,
    last_engaged_at TIMESTAMPTZ, tier TEXT NOT NULL DEFAULT 'new', sources TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`);
  // Before the one-profile-per-customer merge this was unique per store; after it, mk-merge keeps email unique across stores.
  if (!(await db(`SELECT 1 FROM pg_indexes WHERE indexname='mk_profiles_email_one'`)).rows.length)
    await db(`CREATE UNIQUE INDEX IF NOT EXISTS mk_profiles_store_email ON mk_profiles (store, email) WHERE email IS NOT NULL`);
  await db(`CREATE INDEX IF NOT EXISTS mk_profiles_store_phone ON mk_profiles (store, phone)`);
  await db(`CREATE INDEX IF NOT EXISTS mk_profiles_shopify ON mk_profiles (shopify_id)`);
  await db(`CREATE TABLE IF NOT EXISTS mk_consent_log (id BIGSERIAL PRIMARY KEY, profile_id BIGINT NOT NULL, channel TEXT NOT NULL, state TEXT NOT NULL,
    previous TEXT, source TEXT, detail TEXT, wording TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now(), logged_at TIMESTAMPTZ DEFAULT now())`);
  await db(`CREATE INDEX IF NOT EXISTS mk_consent_profile ON mk_consent_log (profile_id, at DESC)`);
  await db(`CREATE TABLE IF NOT EXISTS mk_events (id BIGSERIAL PRIMARY KEY, profile_id BIGINT, store TEXT NOT NULL, type TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL, value NUMERIC(12,2), props JSONB NOT NULL DEFAULT '{}', source TEXT, ext_id TEXT)`);
  await db(`CREATE UNIQUE INDEX IF NOT EXISTS mk_events_ext ON mk_events (store, type, ext_id) WHERE ext_id IS NOT NULL`);
  await db(`CREATE INDEX IF NOT EXISTS mk_events_profile ON mk_events (profile_id, at DESC)`);
  await db(`CREATE INDEX IF NOT EXISTS mk_events_type_at ON mk_events (store, type, at DESC)`);
  // speed: newest-first profiles, list pages, order lookups by person
  db(`CREATE INDEX IF NOT EXISTS mk_profiles_created ON mk_profiles (created_at DESC, id DESC)`).catch(() => {});
  db(`CREATE INDEX IF NOT EXISTS mk_list_members_list ON mk_list_members (list_id, added_at DESC)`).catch(() => {});
  db(`CREATE INDEX IF NOT EXISTS mk_events_type_profile ON mk_events (type, profile_id, at)`).catch(() => {});
  await db(`CREATE TABLE IF NOT EXISTS mk_lists (id BIGSERIAL PRIMARY KEY, store TEXT NOT NULL, name TEXT NOT NULL, description TEXT, source TEXT, ext_id TEXT,
    double_opt_in BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ DEFAULT now())`);
  await db(`CREATE UNIQUE INDEX IF NOT EXISTS mk_lists_ext ON mk_lists (store, source, ext_id) WHERE ext_id IS NOT NULL`);
  await db(`ALTER TABLE mk_lists ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false`);
  await db(`ALTER TABLE mk_lists ADD COLUMN IF NOT EXISTS starred BOOLEAN NOT NULL DEFAULT false`);
  await db(`CREATE TABLE IF NOT EXISTS mk_list_members (list_id BIGINT NOT NULL, profile_id BIGINT NOT NULL, added_at TIMESTAMPTZ DEFAULT now(), source TEXT, PRIMARY KEY (list_id, profile_id))`);
  await db(`CREATE INDEX IF NOT EXISTS mk_list_members_profile ON mk_list_members (profile_id)`);
}

/* ---------------- settings: sending is OFF until turned on per store and channel ---------------- */
const DEFAULT_SETTINGS = {
  sending: { lb: { email: false, sms: false }, lbo: { email: false, sms: false } },
  test_list: [],                 // internal addresses / phones that may receive tests while sending is off
  hidden_products: ["Package Protection", "Shipping Protection"],   // never shown in emails (carts, orders, product blocks)
  quiet_hours: { start: "21:00", end: "08:00" },
  smart_sending_hours: { email: 16, sms: 24 },
  attribution: { email_click_days: 5, sms_click_days: 1 },
  caps: { per_hour: 20000, per_day: 120000 },
};
async function settings() {
  const v = await core.setting("mk_settings", null);
  return { ...DEFAULT_SETTINGS, ...(v || {}), sending: { ...DEFAULT_SETTINGS.sending, ...((v && v.sending) || {}) } };
}
async function saveSettings(patch, who) {
  const cur = await settings();
  const next = { ...cur, ...patch };
  if (patch.test_list) next.test_list = [...new Set(patch.test_list.map((x) => String(x).trim()).filter(Boolean))].slice(0, 50);
  await db(`INSERT INTO emily_settings (key, value, updated_by, updated_at) VALUES ('mk_settings',$1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`, [JSON.stringify(next), who || null]);
  return next;
}

/* ---------------- profiles ---------------- */
async function findProfile(_store, { email, phone, shopifyId, klaviyoId }) {
  // Customers belong to Brusche: the same person is found whichever store they come in from.
  // Larkspur Baby's profile is preferred while old per-store duplicates still exist.
  if (email) { const r = (await db(`SELECT * FROM mk_profiles WHERE email=$1 ORDER BY (store='lb') DESC, id LIMIT 1`, [email])).rows[0]; if (r) return r; }
  if (shopifyId) { const r = (await db(`SELECT * FROM mk_profiles WHERE shopify_id=$1 LIMIT 1`, [shopifyId])).rows[0]; if (r) return r; }
  if (klaviyoId) { const r = (await db(`SELECT * FROM mk_profiles WHERE klaviyo_id=$1 LIMIT 1`, [klaviyoId])).rows[0]; if (r) return r; }
  // A phone only identifies someone when no email says otherwise: a different email on the same phone is a different person.
  if (phone) { const r = (await db(`SELECT * FROM mk_profiles WHERE phone=$1 ${email ? "AND email IS NULL" : ""} ORDER BY (email IS NULL) DESC, (store='lb') DESC LIMIT 1`, [phone])).rows[0]; if (r) return r; }
  return null;
}

/** Create or fill in a profile. Existing values are kept unless the new value is filled and the old one isn't. */
async function upsertProfile(from, p, source) {
  const store = "lb";   // one Brusche audience; `from` (the shop the record came from) is only kept in `stores`
  const email = normEmail(p.email), phone = normPhone(p.phone);
  if (!email && !phone) return null;
  const cur = await findProfile(null, { email, phone, shopifyId: p.shopify_id, klaviyoId: p.klaviyo_id });
  if (!cur) {
    const r = await db(`INSERT INTO mk_profiles (store, email, phone, first_name, last_name, shopify_id, klaviyo_id, city, region, country, zip, timezone, props, sources, last_engaged_at, created_at, stores)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16, now()), ARRAY[$17::text]) ON CONFLICT DO NOTHING RETURNING *`,
      [store, email, phone, p.first_name || null, p.last_name || null, p.shopify_id || null, p.klaviyo_id || null, p.city || null, p.region || null, p.country || null, p.zip || null, p.timezone || null,
       JSON.stringify(p.props || {}), [source], p.last_engaged_at || null, p.created_at || null, from || store]);
    if (r.rows[0]) { allContactsList().then((id) => addToList(id, r.rows[0].id, "all contacts")).catch(() => {}); return r.rows[0]; }
    return await findProfile(null, { email, phone });
  }
  const r = await db(`UPDATE mk_profiles SET
      email=COALESCE(email,$2), phone=COALESCE(phone,$3), first_name=COALESCE(NULLIF(first_name,''),$4), last_name=COALESCE(NULLIF(last_name,''),$5),
      shopify_id=COALESCE(shopify_id,$6), klaviyo_id=COALESCE(klaviyo_id,$7), city=COALESCE(city,$8), region=COALESCE(region,$9), country=COALESCE(country,$10), zip=COALESCE(zip,$11),
      timezone=COALESCE(timezone,$12), props=props || $13::jsonb, sources=(SELECT ARRAY(SELECT DISTINCT unnest(sources || $14::text[]))),
      last_engaged_at=GREATEST(last_engaged_at,$15), created_at=LEAST(created_at, COALESCE($16, created_at)),
      stores=(SELECT ARRAY(SELECT DISTINCT unnest(stores || ARRAY[$17::text]))), updated_at=now()
    WHERE id=$1 RETURNING *`,
    [cur.id, email, phone, p.first_name || null, p.last_name || null, p.shopify_id || null, p.klaviyo_id || null, p.city || null, p.region || null, p.country || null, p.zip || null, p.timezone || null,
     JSON.stringify(p.props || {}), [source], p.last_engaged_at || null, p.created_at || null, from || store]);
  return r.rows[0];
}

/**
 * Record a consent state from a source. The newest change wins; a bounce or complaint ("stopped") can only be
 * cleared by a newer, explicit re-subscribe through a Buzzin form.
 */
async function setConsent(profile, channel, state, { source, detail, wording, at } = {}) {
  if (!profile || !CONSENT_RANK[state]) return false;
  const col = channel === "sms" ? "sms_consent" : "email_consent";
  const atCol = channel === "sms" ? "sms_consent_at" : "email_consent_at";
  const when = at ? new Date(at) : new Date();
  const curState = profile[col] || "never", curAt = profile[atCol] ? new Date(profile[atCol]) : null;
  if (curState === state) return false;
  if (curState === "stopped" && !(state === "subscribed" && /^form/.test(source || ""))) return false;
  // Unsubscribed stays unsubscribed unless the person opts in again themselves: a sign-up form / JOIN text, or a
  // dated opt-in from Shopify or Klaviyo that happened after they unsubscribed. An import with no date never re-subscribes anyone.
  if (curState === "unsubscribed" && state === "subscribed" && !/^form/.test(source || "") && !(at && curAt && new Date(at) > curAt)) return false;
  if (state !== "stopped" && curAt && curAt > when && curState !== "never") return false;   // an older record never overrides a newer one
  // The profile can say "never" while its history holds an opt-out (e.g. carried over in a merge). The history wins:
  // only the person themselves (form / JOIN) or an opt-in dated after that opt-out can subscribe them again.
  if (state === "subscribed" && !/^form/.test(source || "")) {
    const last = (await db(`SELECT state, at FROM mk_consent_log WHERE profile_id=$1 AND channel=$2 ORDER BY at DESC, id DESC LIMIT 1`, [profile.id, channel])).rows[0];
    if (last && last.state === "stopped") return false;
    if (last && last.state === "unsubscribed" && !(at && new Date(at) > new Date(last.at))) return false;
  }
  await db(`UPDATE mk_profiles SET ${col}=$2, ${atCol}=$3, updated_at=now() WHERE id=$1`, [profile.id, state, when]);
  await db(`INSERT INTO mk_consent_log (profile_id, channel, state, previous, source, detail, wording, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [profile.id, channel, state, curState, source || null, detail || null, wording || null, when]);
  profile[col] = state; profile[atCol] = when;
  // An opt-out made in Buzzin (link, STOP, bounce, complaint, staff) is copied to both Shopify stores, so Shopify's own emails
  // and texts (Shopify Email, its abandoned-checkout messages) stop too. Opt-outs that came FROM Shopify aren't sent back.
  if ((state === "unsubscribed" || state === "stopped") && source !== "shopify") pushOptOutToShopify(profile, channel).catch((e) => console.error("shopify opt-out push:", e.message));
  return true;
}
/** Mark a person unsubscribed (email or SMS marketing) in every Shopify store where they're a customer. */
async function pushOptOutToShopify(profile, channel) {
  const R = require("./returns"); const key = channel === "sms" ? profile.phone : profile.email; if (!key) return 0;
  let n = 0;
  for (const store of ["lb", "lbo"]) {
    const st = R.shopFor && R.shopFor(store); if (!st) continue;
    const q = channel === "sms" ? `phone:${String(key).replace(/[^+\d]/g, "")}` : `email:${String(key).toLowerCase()}`;
    const found = await R.gql(st, `query F($q: String!) { customers(first: 3, query: $q) { nodes { id defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } emailMarketingConsent { marketingState } smsMarketingConsent { marketingState } } } }`, { q }).catch(() => null);
    for (const c of ((found && found.customers && found.customers.nodes) || [])) {
      if (channel === "email" && String((c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || "").toLowerCase() !== String(key).toLowerCase()) continue;
      const cur = channel === "sms" ? c.smsMarketingConsent && c.smsMarketingConsent.marketingState : c.emailMarketingConsent && c.emailMarketingConsent.marketingState;
      if (!cur || cur === "UNSUBSCRIBED" || cur === "NOT_SUBSCRIBED") continue;
      const m = channel === "sms"
        ? await R.gql(st, `mutation U($i: CustomerSmsMarketingConsentUpdateInput!) { customerSmsMarketingConsentUpdate(input: $i) { userErrors { message } } }`, { i: { customerId: c.id, smsMarketingConsent: { marketingState: "UNSUBSCRIBED", consentUpdatedAt: new Date().toISOString() } } })
        : await R.gql(st, `mutation U($i: CustomerEmailMarketingConsentUpdateInput!) { customerEmailMarketingConsentUpdate(input: $i) { userErrors { message } } }`, { i: { customerId: c.id, emailMarketingConsent: { marketingState: "UNSUBSCRIBED", consentUpdatedAt: new Date().toISOString() } } });
      const errs = m && (m.customerSmsMarketingConsentUpdate || m.customerEmailMarketingConsentUpdate || {}).userErrors;
      if (errs && errs.length) console.error(`shopify opt-out ${store} ${c.id}: ${errs.map((e) => e.message).join("; ")}`); else n++;
    }
  }
  return n;
}

/* ---------------- lists ---------------- */
async function ensureList(store, name, { source = "buzzin", ext_id = null, description = null } = {}) {
  if (ext_id) {
    const r = (await db(`SELECT * FROM mk_lists WHERE store=$1 AND source=$2 AND ext_id=$3`, [store, source, ext_id])).rows[0];
    if (r) { if (r.name !== name) await db(`UPDATE mk_lists SET name=$2 WHERE id=$1`, [r.id, name]); return r; }
  }
  return (await db(`INSERT INTO mk_lists (store, name, description, source, ext_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [store, name, description, source, ext_id])).rows[0];
}
/** A list kept in step with a Shopify customer-segment query (e.g. "viewed a product in 180 days, no order in 180 days").
 *  Shopify runs the query; Buzzin matches each customer to a profile (Shopify id, then email) and replaces the list's members. */
async function syncShopifyQueryList(store, query, name, alts = []) {
  const st = R().shopFor(store);
  const list = await ensureList(store, name, { source: "shopify_query", ext_id: query.slice(0, 300), description: `From Shopify: ${query}` });
  let mk = null, errs = [];
  for (const q of [query, ...alts]) {
    try { const r = (await R().gql(st, `mutation C($q: String!) { customerSegmentMembersQueryCreate(input: { query: $q }) { customerSegmentMembersQuery { id done } userErrors { message } } }`, { q })).customerSegmentMembersQueryCreate;
      if (r.userErrors && r.userErrors.length) { errs.push(`${q} → ${r.userErrors.map((e) => e.message).join("; ")}`); continue; } mk = r; break; }
    catch (e) { errs.push(`${q} → ${e.message}`); }
  }
  if (!mk) throw new Error("Shopify: " + errs.join(" | "));
  const qid = mk.customerSegmentMembersQuery.id;
  for (let i = 0; i < 120; i++) { const q = (await R().gql(st, `query Q($id: ID!) { customerSegmentMembersQuery(id: $id) { done currentCount } }`, { id: qid })).customerSegmentMembersQuery; if (q && q.done) break; await new Promise((r) => setTimeout(r, 2000)); }
  const ids = new Set(); let after = null, total = 0;
  for (let page = 0; page < 400; page++) {
    const r = (await R().gql(st, `query M($id: ID!, $after: String) { customerSegmentMembers(queryId: $id, first: 250, after: $after) { edges { node { id defaultEmailAddress { emailAddress } } } pageInfo { hasNextPage endCursor } } }`, { id: qid, after })).customerSegmentMembers;
    for (const e of r.edges) {
      total++;
      const num = String(e.node.id).split("/").pop(), email = e.node.defaultEmailAddress && e.node.defaultEmailAddress.emailAddress;
      const p = (await db(`SELECT id FROM mk_profiles WHERE shopify_id=$1 OR ($2::text IS NOT NULL AND email=lower($2)) ORDER BY (shopify_id=$1) DESC LIMIT 1`, [`gid://shopify/Customer/${num}`, email || null])).rows[0];
      if (p) ids.add(Number(p.id));
    }
    if (!r.pageInfo.hasNextPage) break; after = r.pageInfo.endCursor;
  }
  const arr = [...ids];
  await db(`DELETE FROM mk_list_members WHERE list_id=$1 AND NOT (profile_id = ANY($2::bigint[]))`, [list.id, arr]);
  await db(`INSERT INTO mk_list_members (list_id, profile_id, source) SELECT $1, x, 'shopify' FROM unnest($2::bigint[]) x ON CONFLICT DO NOTHING`, [list.id, arr]);
  clearMemo();
  return { list_id: list.id, shopify: total, matched: arr.length };
}
/* One list that holds every Brusche contact, like Klaviyo's "Shopify Merged Newsletter". New profiles join it automatically. */
const ALL_LIST = "Shopify Merged Newsletter";
let allListId = null;
async function allContactsList() {
  if (allListId) return allListId;
  let r = (await db(`SELECT id FROM mk_lists WHERE source='buzzin' AND ext_id='all_contacts'`)).rows[0];
  if (!r) {   // reuse the copy that came over from Klaviyo when there is one
    r = (await db(`SELECT id FROM mk_lists WHERE lower(name)=lower($1) ORDER BY (store='lb') DESC, id LIMIT 1`, [ALL_LIST])).rows[0];
    if (r) await db(`UPDATE mk_lists SET store='lb', source='buzzin', ext_id='all_contacts', name=$2, description=$3 WHERE id=$1`, [r.id, ALL_LIST, "Every Brusche contact. New contacts are added automatically."]);
    else r = await ensureList("lb", ALL_LIST, { ext_id: "all_contacts", description: "Every Brusche contact. New contacts are added automatically." });
  }
  allListId = r.id;
  return allListId;
}
async function fillAllContacts() {
  const id = await allContactsList();
  const r = await db(`INSERT INTO mk_list_members (list_id, profile_id, source) SELECT $1, p.id, 'all contacts' FROM mk_profiles p ON CONFLICT DO NOTHING`, [id]);
  await db(`DELETE FROM mk_list_members m WHERE m.list_id=$1 AND NOT EXISTS (SELECT 1 FROM mk_profiles p WHERE p.id=m.profile_id)`, [id]);
  return r.rowCount;
}
async function addToList(listId, profileId, source) {
  await db(`INSERT INTO mk_list_members (list_id, profile_id, source) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [listId, profileId, source || null]);
}

/* ---------------- tiers: how engaged someone is, used to pace email ---------------- */
async function recomputeTiers(store) {
  const args = store ? [store] : [];
  const w = store ? "WHERE store=$1" : "";
  await db(`UPDATE mk_profiles SET tier = CASE
      WHEN email_consent='stopped' THEN 'stopped'
      WHEN orders_count >= 3 OR total_spent >= 300 THEN CASE WHEN GREATEST(last_engaged_at,last_order_at) > now() - interval '180 days' THEN 'vip' ELSE 'lapsed' END
      WHEN GREATEST(last_engaged_at,last_order_at) > now() - interval '90 days' THEN 'engaged'
      WHEN (props->>'klaviyo_suppressed')::boolean IS TRUE THEN 'lapsed'
      WHEN GREATEST(last_engaged_at,last_order_at) > now() - interval '365 days' THEN 'cooling'
      WHEN GREATEST(last_engaged_at,last_order_at) IS NULL AND created_at > now() - interval '30 days' THEN 'new'
      ELSE 'lapsed' END ${w}`, args);
}

/* ---------------- Klaviyo copy → profiles ---------------- */
function klaviyoEmailConsent(sub) {
  const m = sub && sub.email && sub.email.marketing;
  if (!m) return null;
  const sup = (m.suppression || []).map((s) => String(s.reason || "").toUpperCase());
  if (sup.some((r) => /BOUNCE|INVALID/.test(r))) return { state: "stopped", detail: "bounced (Klaviyo)", at: m.last_updated };
  if (sup.some((r) => /SPAM/.test(r))) return { state: "stopped", detail: "marked spam (Klaviyo)", at: m.last_updated };
  const c = String(m.consent || "").toUpperCase();
  const state = c === "SUBSCRIBED" ? "subscribed" : c === "UNSUBSCRIBED" ? "unsubscribed" : "never";
  return { state, detail: [m.method, m.method_detail].filter(Boolean).join(" · ") || null, at: m.consent_timestamp || m.last_updated, userSuppressed: sup.some((r) => /USER|MANUAL/.test(r)) };
}
function klaviyoSmsConsent(sub) {
  const m = sub && sub.sms && sub.sms.marketing;
  if (!m) return null;
  const c = String(m.consent || "").toUpperCase();
  return { state: c === "SUBSCRIBED" ? "subscribed" : c === "UNSUBSCRIBED" ? "unsubscribed" : "never", detail: [m.method, m.method_detail].filter(Boolean).join(" · ") || null, at: m.consent_timestamp || m.last_updated };
}

async function syncFromKlaviyo(store = "lb") {
  let lastId = "", n = 0;
  for (;;) {
    const rows = (await db(`SELECT id, data FROM hd_klaviyo_profiles WHERE id > $1 ORDER BY id LIMIT 500`, [lastId])).rows;
    if (!rows.length) break;
    for (const r of rows) {
      lastId = r.id;
      const a = r.data || {};
      const loc = a.location || {};
      const ec = klaviyoEmailConsent(a.subscriptions), sc = klaviyoSmsConsent(a.subscriptions);
      const props = { ...(a.properties || {}) };
      if (ec && ec.userSuppressed) props.klaviyo_suppressed = true;
      const prof = await upsertProfile(store, {
        email: a.email, phone: a.phone_number, first_name: a.first_name, last_name: a.last_name, klaviyo_id: r.id,
        city: loc.city, region: loc.region, country: loc.country, zip: loc.zip, timezone: loc.timezone,
        props, last_engaged_at: a.last_event_date || null, created_at: a.created || null,
      }, "klaviyo");
      if (!prof) continue;
      if (ec) await setConsent(prof, "email", ec.state, { source: "klaviyo", detail: ec.detail, at: ec.at });
      if (sc) await setConsent(prof, "sms", sc.state, { source: "klaviyo", detail: sc.detail, at: sc.at });
      n++;
    }
  }
  // Lists and segment snapshots from Klaviyo become Buzzin lists (segments are rebuilt as live segments in phase 5).
  const groups = (await db(`SELECT kind, id, name FROM hd_klaviyo WHERE kind IN ('list','segment')`)).rows;
  for (const g of groups) {
    const list = await ensureList(store, g.kind === "segment" ? `${g.name} (Klaviyo segment snapshot)` : g.name, { source: "klaviyo", ext_id: `${g.kind}:${g.id}` });
    await db(`INSERT INTO mk_list_members (list_id, profile_id, source)
              SELECT $1, p.id, 'klaviyo' FROM hd_klaviyo_members m JOIN mk_profiles p ON p.store=$2 AND p.klaviyo_id=m.profile_id
              WHERE m.kind=$3 AND m.group_id=$4 ON CONFLICT DO NOTHING`, [list.id, store, g.kind, g.id]);
  }
  return n;
}

/* ---------------- Shopify bulk exports ---------------- */
const CUSTOMERS_BULK = `{ customers { edges { node { id email phone firstName lastName createdAt numberOfOrders amountSpent { amount } tags locale
  defaultAddress { city provinceCode countryCodeV2 zip }
  emailMarketingConsent { marketingState consentUpdatedAt } smsMarketingConsent { marketingState consentUpdatedAt consentCollectedFrom } } } } }`;
const ORDERS_BULK = (since) => `{ orders(query: "created_at:>=${since}") { edges { node { id name createdAt cancelledAt email customer { id }
  totalPriceSet { shopMoney { amount } } discountCodes sourceName
  lineItems { edges { node { title variantTitle sku quantity product { id } originalUnitPriceSet { shopMoney { amount } } } } } } } } }`;

async function runBulk(st, query, label) {
  const norm = (q) => String(q || "").replace(/\s+/g, " ").trim();
  let id = null;
  for (let attempt = 0; attempt < 40 && !id; attempt++) {
    const start = await R().gql(st, `mutation R($q: String!) { bulkOperationRunQuery(query: $q) { bulkOperation { id status } userErrors { field message } } }`, { q: query });
    const res = start.bulkOperationRunQuery;
    if (res && res.bulkOperation && !(res.userErrors || []).length) { id = res.bulkOperation.id; break; }
    const msg = JSON.stringify((res && res.userErrors) || []);
    if (!/already in progress/i.test(msg)) throw new Error(`${label}: ${msg}`);
    // Another export is running (often ours, from before a restart). Reuse it if it's the same query, else wait for it.
    const cur = (await R().gql(st, `{ currentBulkOperation { id status query } }`)).currentBulkOperation;
    if (cur && norm(cur.query) === norm(query)) { id = cur.id; break; }
    await sleep(30000);
  }
  if (!id) throw new Error(`${label}: another Shopify export kept running`);
  for (let i = 0; i < 720; i++) {
    await sleep(i < 6 ? 5000 : 15000);
    const s = await R().gql(st, `query S($id: ID!) { node(id: $id) { ... on BulkOperation { id status errorCode objectCount url partialDataUrl } } }`, { id });
    const op = s.node;
    if (!op) continue;
    if (op.status === "COMPLETED") return op;
    if (["FAILED", "CANCELED", "EXPIRED"].includes(op.status)) throw new Error(`${label}: bulk export ${op.status} ${op.errorCode || ""}`);
  }
  throw new Error(`${label}: bulk export timed out`);
}

async function* jsonl(url) {
  if (!url) return;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download ${r.status}`);
  const rl = readline.createInterface({ input: Readable.fromWeb(r.body), crlfDelay: Infinity });
  for await (const line of rl) { if (line.trim()) yield JSON.parse(line); }
}

function shopifyConsent(c) {
  if (!c) return null;
  const s = String(c.marketingState || "").toUpperCase();
  const state = s === "SUBSCRIBED" ? "subscribed" : s === "UNSUBSCRIBED" ? "unsubscribed" : s === "INVALID" ? "stopped" : s === "REDACTED" ? null : "never";
  return state ? { state, at: c.consentUpdatedAt || null, detail: c.consentCollectedFrom || null } : null;
}

async function syncShopifyCustomers(store) {
  const st = R().shopFor(store);
  const op = await runBulk(st, CUSTOMERS_BULK, `${store} customers`);
  let n = 0;
  for await (const c of jsonl(op.url)) {
    const a = c.defaultAddress || {};
    const prof = await upsertProfile(store, {
      email: c.email, phone: c.phone, first_name: c.firstName, last_name: c.lastName, shopify_id: c.id,
      city: a.city, region: a.provinceCode, country: a.countryCodeV2, zip: a.zip, created_at: c.createdAt,
      props: { shopify_tags: c.tags || [], locale: c.locale || null },
    }, "shopify");
    if (!prof) continue;
    await db(`UPDATE mk_profiles SET orders_count=GREATEST(orders_count,$2), total_spent=GREATEST(total_spent,$3) WHERE id=$1`, [prof.id, Number(c.numberOfOrders || 0), Number((c.amountSpent && c.amountSpent.amount) || 0)]);
    const ec = shopifyConsent(c.emailMarketingConsent), sc = shopifyConsent(c.smsMarketingConsent);
    if (ec) await setConsent(prof, "email", ec.state, { source: "shopify", detail: ec.detail, at: ec.at });
    if (sc) await setConsent(prof, "sms", sc.state, { source: "shopify", detail: sc.detail, at: sc.at });
    n++;
  }
  return n;
}

/* ---------------- live orders (every 5 minutes) ----------------
   The bulk sync above runs once. This keeps every new order, cancellation, fulfillment, refund and discount code flowing onto
   profiles, so timelines, flows (post-purchase, "ordered since…" splits, abandoned-cart exits) and segments stay current. */
const ORDERS_LIVE = `query O($q: String, $after: String) { orders(first: 100, after: $after, query: $q, sortKey: UPDATED_AT) { pageInfo { hasNextPage endCursor } nodes {
  id name createdAt updatedAt cancelledAt email customer { id } totalPriceSet { shopMoney { amount } } discountCodes sourceName displayFulfillmentStatus
  fulfillments(first: 5) { id createdAt trackingInfo(first: 1) { number company url } }
  refunds(first: 5) { id createdAt totalRefundedSet { shopMoney { amount } } }
  lineItems(first: 50) { nodes { title variantTitle sku quantity product { id handle } image { url } originalUnitPriceSet { shopMoney { amount } } } } } } }`;
let ordersBusy = false;
async function pollOrders() {
  if (ordersBusy) return; ordersBusy = true;
  try {
    if (!(await core.syncGet("mk_coupon_redeem_backfill_v1").catch(() => null))) {
      const r = await db(`UPDATE mk_coupons c SET redeemed_at=x.at FROM (SELECT upper(code) code, min(e.at) at FROM mk_events e, LATERAL jsonb_array_elements_text(COALESCE(e.props->'discount_codes','[]'::jsonb)) code
          WHERE e.type='placed_order' AND NOT COALESCE((e.props->>'cancelled')::boolean,false) GROUP BY 1) x WHERE upper(c.code)=x.code AND c.redeemed_at IS NULL`);
      await core.syncSet("mk_coupon_redeem_backfill_v1", String(r.rowCount || 0), {}); console.log(`🏷️  coupons marked used from past orders: ${r.rowCount || 0}`);
    }
    for (const store of ["lb", "lbo"]) {
      let st; try { st = R().shopFor(store); } catch (_) { continue; }
      const key = `mk_orders_live_${store}`;
      let cur = await core.syncGet(key).catch(() => null);
      let from = cur && cur.cursor;
      if (!from) { const last = (await db(`SELECT max(at) m FROM mk_events WHERE store=$1 AND type='placed_order'`, [store])).rows[0]; from = new Date(last && last.m ? new Date(last.m).getTime() - 864e5 : Date.now() - 7 * 864e5).toISOString(); }
      let newest = from, after = null, touched = new Set(), n = 0;
      for (let page = 0; page < 20; page++) {
        const d = await R().gql(st, ORDERS_LIVE, { q: `updated_at:>'${from}'`, after });
        const o = d.orders || { nodes: [] };
        for (const x of o.nodes) { if (x.updatedAt > newest) newest = x.updatedAt; const pid = await liveOrder(store, x); if (pid) touched.add(pid); n++; }
        if (!o.pageInfo || !o.pageInfo.hasNextPage) break; after = o.pageInfo.endCursor;
      }
      if (touched.size) await rollupOrders([...touched]);
      await core.syncSet(key, newest, { orders: n });
      if (n) console.log(`🛍️  ${store} orders: ${n} new or changed · ${touched.size} profiles updated`);
    }
  } catch (e) { if (!/access|scope/i.test(e.message)) console.error("live orders:", e.message); }
  finally { ordersBusy = false; }
}
const RECENT = 6 * 3600e3;   // only fresh happenings start flows; catching up on older ones just records them
async function liveOrder(store, o) {
  const email = normEmail(o.email);
  let prof = email ? await findProfile(store, { email }) : null;
  if (!prof && o.customer && o.customer.id) prof = await findProfile(store, { shopifyId: o.customer.id });
  if (!prof && email) prof = await upsertProfile(store, { email, shopify_id: o.customer && o.customer.id }, "shopify");
  const pid = prof ? prof.id : null;
  const items = ((o.lineItems && o.lineItems.nodes) || []).map((li) => ({ title: li.title, variant: li.variantTitle || null, size: sizeOf(li.variantTitle), sku: li.sku || null, qty: li.quantity,
    price: Number((li.originalUnitPriceSet && li.originalUnitPriceSet.shopMoney.amount) || 0), product_id: li.product ? li.product.id : null, handle: li.product ? li.product.handle : null, image: li.image ? li.image.url : null }));
  const value = Number((o.totalPriceSet && o.totalPriceSet.shopMoney.amount) || 0);
  const props = { name: o.name, cancelled: !!o.cancelledAt, discount_codes: o.discountCodes || [], source: o.sourceName || null, items };
  const fresh = (t) => Date.now() - new Date(t).getTime() < RECENT;
  const exists = (await db(`SELECT id FROM mk_events WHERE store=$1 AND type='placed_order' AND ext_id=$2`, [store, o.id])).rows[0];
  if (exists) await db(`UPDATE mk_events SET profile_id=COALESCE(profile_id,$2), value=$3, props=$4 WHERE id=$1`, [exists.id, pid, value, JSON.stringify(props)]);
  else if (pid && fresh(o.createdAt) && !o.cancelledAt) await track(store, "placed_order", { profileId: pid, at: o.createdAt, value, props, source: "shopify", extId: o.id });
  else await db(`INSERT INTO mk_events (profile_id, store, type, at, value, props, source, ext_id) VALUES ($1,$2,'placed_order',$3,$4,$5,'shopify',$6) ON CONFLICT (store, type, ext_id) WHERE ext_id IS NOT NULL DO NOTHING`,
    [pid, store, o.createdAt, value, JSON.stringify(props), o.id]);
  if (!pid) return null;
  const once = async (type, extId, at, val, pr) => {
    if ((await db(`SELECT 1 FROM mk_events WHERE store=$1 AND type=$2 AND ext_id=$3`, [store, type, extId])).rows[0]) return;
    if (fresh(at)) await track(store, type, { profileId: pid, at, value: val, props: pr, source: "shopify", extId });
    else await db(`INSERT INTO mk_events (profile_id, store, type, at, value, props, source, ext_id) VALUES ($1,$2,$3,$4,$5,$6,'shopify',$7) ON CONFLICT (store, type, ext_id) WHERE ext_id IS NOT NULL DO NOTHING`, [pid, store, type, at, val, JSON.stringify(pr), extId]);
  };
  for (const c of o.discountCodes || []) {
    await once("coupon_used", `${o.id}:${c}`, o.createdAt, null, { code: c, order: o.name });
    if (!o.cancelledAt) await db(`UPDATE mk_coupons SET redeemed_at=COALESCE(redeemed_at,$2) WHERE upper(code)=upper($1)`, [c, o.createdAt]).catch(() => {});   // Buzzin-made codes: mark used
  }
  for (const f of o.fulfillments || []) { const t = (f.trackingInfo || [])[0] || {}; await once("fulfilled_order", f.id, f.createdAt, value, { name: o.name, items, tracking_number: t.number || null, carrier: t.company || null, tracking_url: t.url || null }); }
  for (const r of o.refunds || []) await once("refunded_order", r.id, r.createdAt, Number((r.totalRefundedSet && r.totalRefundedSet.shopMoney.amount) || 0), { name: o.name });
  if (o.cancelledAt) await once("cancelled_order", `x:${o.id}`, o.cancelledAt, value, { name: o.name });
  return pid;
}
async function rollupOrders(ids) {
  await db(`UPDATE mk_profiles p SET orders_count=x.n, total_spent=x.spent, first_order_at=x.first, last_order_at=x.last, updated_at=now()
    FROM (SELECT e.profile_id, count(*)::int n, COALESCE(sum(e.value),0) spent, min(e.at) first, max(e.at) last FROM mk_events e
          WHERE e.profile_id = ANY($1) AND e.type='placed_order' AND NOT COALESCE((e.props->>'cancelled')::boolean,false) GROUP BY e.profile_id) x
    WHERE p.id = x.profile_id`, [ids]);
}

/** Sizes like "3-6M", "0-3 Months", "12-18M", "2T" pulled from a variant title, for size-up flows and segments. */
function sizeOf(variantTitle) {
  const t = String(variantTitle || "");
  const m = t.match(/\b(preemie|newborn|nb|\d{1,2}\s*-\s*\d{1,2}\s*(?:m|mo|months?)|\d{1,2}t|\d{1,2}\s*(?:y|yrs?|years?))\b/i);
  return m ? m[1].replace(/\s+/g, "").toUpperCase().replace(/MONTHS?|MO$/, "M") : null;
}

async function syncShopifyOrders(store, since) {
  const st = R().shopFor(store);
  const op = await runBulk(st, ORDERS_BULK(since), `${store} orders`);
  let n = 0, order = null;
  const flush = async () => {
    if (!order) return;
    const o = order; order = null;
    const email = normEmail(o.email);
    let prof = email ? await findProfile(store, { email }) : null;
    if (!prof && o.customer && o.customer.id) prof = await findProfile(store, { shopifyId: o.customer.id });
    if (!prof && email) prof = await upsertProfile(store, { email, shopify_id: o.customer && o.customer.id }, "shopify");
    const items = o.items.map((li) => ({ title: li.title, variant: li.variantTitle || null, size: sizeOf(li.variantTitle), sku: li.sku || null, qty: li.quantity, price: Number((li.originalUnitPriceSet && li.originalUnitPriceSet.shopMoney.amount) || 0), product_id: li.product ? li.product.id : null }));
    await db(`INSERT INTO mk_events (profile_id, store, type, at, value, props, source, ext_id) VALUES ($1,$2,'placed_order',$3,$4,$5,'shopify',$6)
              ON CONFLICT (store, type, ext_id) WHERE ext_id IS NOT NULL DO UPDATE SET profile_id=EXCLUDED.profile_id, value=EXCLUDED.value, props=EXCLUDED.props`,
      [prof ? prof.id : null, store, o.createdAt, Number((o.totalPriceSet && o.totalPriceSet.shopMoney.amount) || 0),
       JSON.stringify({ name: o.name, cancelled: !!o.cancelledAt, discount_codes: o.discountCodes || [], source: o.sourceName || null, items }), o.id]);
    n++;
  };
  for await (const row of jsonl(op.url)) {
    if (row.__parentId) { if (order && row.__parentId === order.id) order.items.push(row); continue; }
    await flush();
    order = { ...row, items: [] };
  }
  await flush();
  // Roll the orders up onto each profile (cancelled orders don't count).
  await db(`UPDATE mk_profiles p SET orders_count=GREATEST(p.orders_count, x.n), total_spent=GREATEST(p.total_spent, x.spent), first_order_at=x.first, last_order_at=x.last,
              props = CASE WHEN x.sizes IS NULL THEN p.props ELSE p.props || jsonb_build_object('last_sizes', x.sizes) END, updated_at=now()
            FROM (SELECT e.profile_id, count(*)::int n, sum(e.value) spent, min(e.at) first, max(e.at) last,
                    (SELECT to_jsonb(array_agg(DISTINCT s)) FROM (SELECT jsonb_array_elements(e2.props->'items')->>'size' s FROM mk_events e2
                       WHERE e2.profile_id=e.profile_id AND e2.type='placed_order' AND e2.at = max(e.at)) z WHERE s IS NOT NULL) sizes
                  FROM mk_events e WHERE e.store=$1 AND e.type='placed_order' AND e.profile_id IS NOT NULL AND NOT COALESCE((e.props->>'cancelled')::boolean,false)
                  GROUP BY e.profile_id) x
            WHERE p.id = x.profile_id`, [store]);
  return n;
}

/* ---------------- the whole Phase-1 sync, resumable step by step ---------------- */
let syncing = null;
const syncLog = [];
const note = (m) => { const line = `${new Date().toISOString().slice(11, 19)} ${m}`; syncLog.push(line); if (syncLog.length > 60) syncLog.shift(); console.log(`👥 ${m}`); };

async function syncAll({ force = false, who = "system" } = {}) {
  if (syncing) return syncing;
  syncing = (async () => {
    const steps = [
      ["klaviyo", async () => { const ks = await core.syncGet("klaviyo_profiles_v1").catch(() => null); if (!ks || !ks.state || !ks.state.done) return "waiting for the Klaviyo copy"; return `${await syncFromKlaviyo("lb")} Klaviyo profiles merged`; }],
      ["shopify_customers_lb", async () => `${await syncShopifyCustomers("lb")} Larkspur Baby customers`],
      ["shopify_customers_lbo", async () => `${await syncShopifyCustomers("lbo")} Outlet customers`],
      ["shopify_orders_lb", async () => `${await syncShopifyOrders("lb", "2023-01-01")} Larkspur Baby orders`],
      ["shopify_orders_lbo", async () => `${await syncShopifyOrders("lbo", "2023-01-01")} Outlet orders`],
      ["tiers", async () => { await recomputeTiers(); return "engagement tiers set"; }],
    ];
    for (const [key, fn] of steps) {
      const done = await core.syncGet(`mk_sync_${key}`).catch(() => null);
      if (done && done.cursor && !force) continue;
      try {
        note(`${key}: starting`);
        const out = await fn();
        note(`${key}: ${out}`);
        if (!/^waiting/.test(out)) await core.syncSet(`mk_sync_${key}`, new Date().toISOString(), { out, by: who });
      } catch (e) { note(`${key}: failed — ${e.message}`); }
    }
    return { ok: true };
  })().finally(() => { syncing = null; });
  return syncing;
}

/* ---------------- reads for the Profiles screen ---------------- */
async function overview(store) { return memo(`overview:${store || ''}`, 120e3, () => overview0(store)); }
async function overview0(store) {
  const w = store ? "WHERE store=$1" : "", a = store ? [store] : [];
  const r = (await db(`SELECT count(*)::int total,
      count(*) FILTER (WHERE email_consent='subscribed')::int email_ok, count(*) FILTER (WHERE sms_consent='subscribed')::int sms_ok,
      count(*) FILTER (WHERE email_consent='unsubscribed')::int email_unsub, count(*) FILTER (WHERE email_consent='stopped')::int email_stopped,
      count(*) FILTER (WHERE orders_count>0)::int buyers,
      count(*) FILTER (WHERE (props->>'klaviyo_suppressed')::boolean)::int klaviyo_suppressed
      FROM mk_profiles ${w}`, a)).rows[0];
  const tiers = (await db(`SELECT tier, count(*)::int n FROM mk_profiles ${w} GROUP BY tier ORDER BY n DESC`, a)).rows;
  const sync = {};
  for (const k of ["klaviyo", "shopify_customers_lb", "shopify_customers_lbo", "shopify_orders_lb", "shopify_orders_lbo", "tiers"]) { const s = await core.syncGet(`mk_sync_${k}`).catch(() => null); sync[k] = s ? { at: s.cursor, ...(s.state || {}) } : null; }
  const ks = await core.syncGet("klaviyo_profiles_v1").catch(() => null);
  return { ...r, tiers, sync, klaviyo_copy: ks ? ks.state : null, syncing: !!syncing, log: syncLog.slice(-20) };
}

async function search({ store, q, consent, tier, list, sort = "newest", limit = 50, offset = 0 }) {
  const args = [], where = [];
  // one Brusche audience: profiles aren't split by store
  if (q) { args.push(`%${String(q).toLowerCase()}%`); where.push(`(p.email LIKE $${args.length} OR lower(coalesce(p.first_name,'')||' '||coalesce(p.last_name,'')) LIKE $${args.length} OR p.phone LIKE $${args.length})`); }
  if (consent === "email") where.push(`p.email_consent='subscribed'`);
  if (consent === "sms") where.push(`p.sms_consent='subscribed'`);
  if (consent === "none") where.push(`p.email_consent<>'subscribed' AND p.sms_consent<>'subscribed'`);
  if (consent === "suppressed") where.push(`p.email IS NOT NULL AND p.email_consent<>'subscribed'`);
  if (tier) { args.push(tier); where.push(`p.tier=$${args.length}`); }
  if (list) { args.push(Number(list)); where.push(`EXISTS (SELECT 1 FROM mk_list_members m WHERE m.profile_id=p.id AND m.list_id=$${args.length})`); }
  const W = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = await memo(`count:${W}:${JSON.stringify(args)}`, 120e3, async () => (await db(`SELECT count(*)::int n FROM mk_profiles p ${W}`, args)).rows[0].n);
  args.push(Math.min(Number(limit) || 50, 200), Math.max(Number(offset) || 0, 0));
  // Newest first by default (like Klaviyo), so new sign-ups are at the top. In a list: newest to join the list first.
  const added = list ? `(SELECT max(m.added_at) FROM mk_list_members m WHERE m.profile_id=p.id AND m.list_id=${Number(list) || 0})` : `p.created_at`;
  const ORDER = { newest: `${added} DESC NULLS LAST, p.id DESC`, last_order: `p.last_order_at DESC NULLS LAST, p.id DESC`, last_active: `p.last_engaged_at DESC NULLS LAST, p.id DESC`, spent: `p.total_spent DESC NULLS LAST, p.id DESC` }[sort] || `${added} DESC NULLS LAST, p.id DESC`;
  const rows = (await db(`SELECT p.id, p.store, p.email, p.phone, p.first_name, p.last_name, p.email_consent, p.sms_consent, p.tier, p.orders_count, p.total_spent, p.last_order_at, p.last_engaged_at, ${added} AS added_at,
                          p.created_at, p.updated_at, p.city, p.region, p.country, p.zip
                          FROM mk_profiles p ${W} ORDER BY ${ORDER} LIMIT $${args.length - 1} OFFSET $${args.length}`, args)).rows;
  return { total, rows };
}

async function profileStats() {
  return memo("stats", 120e3, profileStats0);
}
async function profileStats0() {
  const r = (await db(`SELECT count(*)::int total, count(*) FILTER (WHERE email_consent='subscribed')::int active,
      count(*) FILTER (WHERE email IS NOT NULL AND email_consent<>'subscribed')::int suppressed, count(*) FILTER (WHERE sms_consent='subscribed')::int sms FROM mk_profiles`)).rows[0];
  return r;
}
async function profile(id) {
  const p = (await db(`SELECT * FROM mk_profiles WHERE id=$1`, [Number(id)])).rows[0];
  if (!p) return null;
  const consent = (await db(`SELECT channel, state, previous, source, detail, at FROM mk_consent_log WHERE profile_id=$1 ORDER BY at DESC LIMIT 40`, [p.id])).rows;
  const events = (await db(`SELECT id, type, at, value, props, source FROM mk_events WHERE profile_id=$1 ORDER BY at DESC LIMIT 300`, [p.id])).rows;
  const lists = (await db(`SELECT l.id, l.name, l.archived, m.added_at FROM mk_list_members m JOIN mk_lists l ON l.id=m.list_id WHERE m.profile_id=$1 ORDER BY l.name`, [p.id])).rows;
  const segments = (await db(`SELECT s.id, s.name, m.added_at FROM mk_segment_members m JOIN mk_segments s ON s.id=m.segment_id WHERE m.profile_id=$1 AND NOT COALESCE(s.archived,false) ORDER BY s.name`, [p.id]).catch(() => ({ rows: [] }))).rows;
  const tickets = p.email ? (await db(`SELECT id, subject, status, last_message_at FROM hd_tickets WHERE lower(customer_email)=$1 ORDER BY last_message_at DESC NULLS LAST LIMIT 10`, [p.email]).catch(() => ({ rows: [] }))).rows : [];
  const coupons = (await db(`SELECT c.code, c.percent, c.amount, c.expires_at, c.redeemed_at, c.removed_at, c.real, c.created_at, f.name AS form, fl.name AS flow
      FROM mk_coupons c LEFT JOIN mk_forms f ON f.id=c.form_id LEFT JOIN mk_flows fl ON fl.id=c.flow_id WHERE c.profile_id=$1 AND c.real ORDER BY c.id DESC LIMIT 30`, [p.id]).catch(() => ({ rows: [] }))).rows;
  const sends = (await db(`SELECT s.id, s.channel, s.subject, s.status, s.reason, s.to_addr, COALESCE(s.sent_at, s.created_at) AS at, s.flow_id, s.campaign_id, fl.name AS flow, c.name AS campaign,
      (SELECT array_agg(DISTINCT e.type) FROM mk_send_events e WHERE e.send_id=s.id AND NOT e.machine) AS events
      FROM mk_sends s LEFT JOIN mk_flows fl ON fl.id=s.flow_id LEFT JOIN mk_campaigns c ON c.id=s.campaign_id WHERE s.profile_id=$1 ORDER BY s.id DESC LIMIT 200`, [p.id]).catch(() => ({ rows: [] }))).rows;
  const metrics = (await db(`SELECT type, count(*)::int AS all_n, count(*) FILTER (WHERE at > now() - interval '30 days')::int AS n30,
      COALESCE(sum(value),0)::float AS all_v, COALESCE(sum(value) FILTER (WHERE at > now() - interval '30 days'),0)::float AS v30 FROM mk_events WHERE profile_id=$1 GROUP BY type`, [p.id]).catch(() => ({ rows: [] }))).rows;
  const reviews = p.email ? (await db(`SELECT id, store, rating, title, body, product_title, product_handle, product_image, status, source, reply, created_at FROM rv_reviews WHERE lower(email)=$1 AND store=$2 ORDER BY created_at DESC LIMIT 50`, [p.email, p.store]).catch(() => ({ rows: [] }))).rows : [];
  return { ...p, consent, events, lists, segments, tickets, coupons, sends, metrics, reviews };
}

async function listCounts0() {
  const r = (await db(`SELECT m.list_id, count(*)::int members, count(*) FILTER (WHERE p.email_consent='subscribed')::int email_ok
    FROM mk_list_members m JOIN mk_lists l ON l.id=m.list_id AND NOT COALESCE(l.archived,false) JOIN mk_profiles p ON p.id=m.profile_id GROUP BY m.list_id`)).rows;
  return Object.fromEntries(r.map((x) => [String(x.list_id), x]));
}
async function lists(store) {
  const a = store ? [store] : [];
  const rows = (await db(`SELECT l.* FROM mk_lists l WHERE NOT COALESCE(l.archived, false) ${store ? "AND l.store=$1" : ""} ORDER BY l.name`, a)).rows;
  const counts = await memo("list_counts", 600e3, listCounts0);
  return rows.map((l) => ({ ...l, members: (counts[String(l.id)] || {}).members || 0, email_ok: (counts[String(l.id)] || {}).email_ok || 0 }));
}

/** Record something a person did (from the store script, forms, Buzzin). Used by flows and segments. */
async function track(store, type, { profileId, email, phone, at, value, props, source, extId } = {}) {
  let pid = profileId || null;
  if (!pid && (email || phone)) { const p = await findProfile(store, { email: normEmail(email), phone: normPhone(phone) }); pid = p ? p.id : null; }
  const r = await db(`INSERT INTO mk_events (profile_id, store, type, at, value, props, source, ext_id) VALUES ($1,$2,$3,COALESCE($4, now()),$5,$6,$7,$8)
                      ON CONFLICT (store, type, ext_id) WHERE ext_id IS NOT NULL DO NOTHING RETURNING id`,
    [pid, store, type, at || null, value == null ? null : Number(value), JSON.stringify(props || {}), source || null, extId || null]);
  if (pid && /^(opened|clicked|active_on_site|viewed_product|added_to_cart|submitted_form)/.test(type)) await db(`UPDATE mk_profiles SET last_engaged_at=GREATEST(last_engaged_at, COALESCE($2, now())) WHERE id=$1`, [pid, at || null]);
  try { require("./mk-flows").onEvent && require("./mk-flows").onEvent(store, type, pid, props || {}); } catch (_) {}
  if (r.rows[0] && pid && /^(placed_order|refunded_order|cancelled_order|left_review)$/.test(type)) require("./loyalty").onEvent(store, type, pid, props || {}, value, extId).catch((e) => console.error("rewards:", e.message));   // points (only when the program is on)
  return r.rows[0] ? r.rows[0].id : null;
}

/** One-time: profiles whose latest consent history entry is an opt-out but show subscribed — put them back to the opt-out. */
async function optoutRepair2() {
  if (await core.syncGet("optout_fix_v2").catch(() => null)) return;
  let total = 0;
  for (const ch of ["email", "sms"]) {
    const col = ch === "sms" ? "sms_consent" : "email_consent", atCol = ch === "sms" ? "sms_consent_at" : "email_consent_at";
    const bad = (await db(`SELECT p.id, l.state FROM mk_profiles p JOIN LATERAL (SELECT state FROM mk_consent_log x WHERE x.profile_id=p.id AND x.channel=$1 ORDER BY at DESC, id DESC LIMIT 1) l ON true
      WHERE p.${col}='subscribed' AND l.state IN ('unsubscribed','stopped')`, [ch])).rows;
    for (const b of bad) {
      await db(`UPDATE mk_profiles SET ${col}=$2, ${atCol}=now(), updated_at=now() WHERE id=$1`, [b.id, b.state]);
      await db(`INSERT INTO mk_consent_log (profile_id, channel, state, previous, source, detail, at) VALUES ($1,$2,$3,'subscribed','opt-out repair','latest history entry was an opt-out', now())`, [b.id, ch, b.state]);
    }
    total += bad.length; console.log(`🚫 opt-out repair ${ch}: ${bad.length} profiles put back to opted out`);
  }
  await core.syncSet("optout_fix_v2", String(total), {});
}

/** Every 20 min: pick up consent changes made on the Shopify side (customer unsubscribed in Shopify, staff edited it, a new checkout opt-in).
 *  The one-time bulk import only ran once, so without this a Shopify-side unsubscribe would never reach Buzzin. setConsent's rules still apply
 *  (an unsubscribe is never undone unless the opt-in is dated after it). */
async function syncShopifyConsent() {
  for (const store of ["lb", "lbo"]) {
    let st; try { st = R().shopFor(store); } catch (_) { continue; }
    if (!st) continue;
    const key = `mk_shopify_consent_${store}`;
    const prev = await core.syncGet(key).catch(() => null);
    const since = (prev && prev.cursor) || "2026-10-15T00:00:00Z";   // first run: catch up from just before the one-time import
    const started = new Date().toISOString(); let after = null, n = 0, changed = 0, latest = since;
    try {
      for (let page = 0; page < 40; page++) {
        const r = await R().gql(st, `query C($q: String!, $a: String) { customers(first: 100, after: $a, query: $q, sortKey: UPDATED_AT) { pageInfo { hasNextPage endCursor }
          nodes { id email phone firstName lastName updatedAt emailMarketingConsent { marketingState consentUpdatedAt } smsMarketingConsent { marketingState consentUpdatedAt consentCollectedFrom } } } }`,
          { q: `updated_at:>'${since}'`, a: after });
        const c = r && r.customers; if (!c) break;
        for (const x of c.nodes) {
          n++; if (x.updatedAt > latest) latest = x.updatedAt;
          const ec = shopifyConsent(x.emailMarketingConsent), sc = shopifyConsent(x.smsMarketingConsent);
          if (!ec && !sc) continue;
          const prof = await upsertProfile(store, { email: x.email, phone: x.phone, first_name: x.firstName, last_name: x.lastName, shopify_id: x.id }, "shopify");
          if (!prof) continue;
          if (ec && ec.state !== "never" && await setConsent(prof, "email", ec.state, { source: "shopify", detail: ec.detail, at: ec.at })) changed++;
          if (sc && sc.state !== "never" && await setConsent(prof, "sms", sc.state, { source: "shopify", detail: sc.detail, at: sc.at })) changed++;
        }
        if (!c.pageInfo.hasNextPage) break; after = c.pageInfo.endCursor;
      }
      await core.syncSet(key, latest > since ? latest : started, { n, changed });
      if (changed) console.log(`👥 shopify consent ${store}: ${n} customers checked · ${changed} consent changes`);
    } catch (e) { console.error(`shopify consent ${store}:`, e.message); }
  }
}

async function init() {
  await migrate();
  await require("./mk-merge").init();
  setTimeout(() => optoutRepair2().catch((e) => console.error("opt-out repair:", e.message)), 60 * 1000);
  setTimeout(() => syncShopifyConsent().catch(() => {}), 3 * 60 * 1000);
  setInterval(() => syncShopifyConsent().catch(() => {}), 20 * 60 * 1000);
  // Start the first sync shortly after boot; each step runs once and is remembered.
  setTimeout(() => syncAll({ who: "boot" }).catch(() => {}), 90 * 1000);
  // While the Klaviyo copy is still in progress, check again every 10 minutes so the merge runs when it finishes.
  setInterval(() => { syncAll({ who: "retry" }).catch(() => {}); }, 10 * 60 * 1000);   // finished steps are skipped
  setInterval(() => recomputeTiers().catch(() => {}), 6 * 3600 * 1000);
  const warmAll = async () => { await warm("stats", 600e3, profileStats0); await warm("list_counts", 600e3, listCounts0); await warm("overview:", 600e3, () => overview0("")); await warm("count::[]", 600e3, async () => (await db(`SELECT count(*)::int n FROM mk_profiles p`)).rows[0].n);
    try { await warm("flow_counts", 600e3, require("./mk-flows").flowCounts); await warm("form_stats", 600e3, require("./mk-forms").formStats);
      for (const k of ["flow", "campaign"]) await warm(`rev:${k}:7`, 600e3, () => require("./mk-analytics").revenueBy0(k, 7)); } catch (_) {} };
  setTimeout(warmAll, 45 * 1000); setInterval(warmAll, 2 * 60 * 1000);
  setTimeout(() => pollOrders().catch(() => {}), 2 * 60 * 1000); setInterval(() => pollOrders().catch(() => {}), 5 * 60 * 1000);
  // Keep the all-contacts list complete (catches imports and merges that skip upsertProfile).
  const fill = () => fillAllContacts().then((n) => n && console.log(`📋 ${ALL_LIST}: added ${n} contacts`)).catch((e) => console.log(`📋 ${ALL_LIST} failed: ${e.message}`));
  setTimeout(fill, 30 * 1000); setInterval(fill, 30 * 60 * 1000);
}

module.exports = { pushOptOutToShopify, syncShopifyQueryList, memo, clearMemo, pollOrders, profileStats, STORES, init, migrate, settings, saveSettings, normEmail, normPhone, findProfile, upsertProfile, setConsent, ensureList, addToList, track, allContactsList, fillAllContacts,
  recomputeTiers, syncAll, syncFromKlaviyo, syncShopifyCustomers, syncShopifyConsent, syncShopifyOrders, overview, search, profile, lists, sizeOf };
