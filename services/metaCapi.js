/**
 * Meta (Facebook) Conversions API service — CRM (Conversion Leads) integration.
 *
 * Sends offline CRM signals (Lead / Purchase / stage changes) back to Meta so
 * the ad account can build high-quality Custom & Lookalike Audiences from
 * customers who left phone numbers via ManyChat — closing the offline loop.
 *
 * Follows Meta's official CRM integration spec (v25.0):
 *   - action_source MUST be "system_generated"
 *   - custom_data MUST carry { event_source: "crm", lead_event_source: <CRM name> }
 *   - event_time in UNIX SECONDS
 *   - user_data.ph MUST be an array of SHA-256 hashes (digits-only, with country
 *     code, no leading zeros); more identifiers (fn, external_id) improve matching.
 *
 * SAFETY CONTRACT (the most important thing in this file):
 *   sendMetaEvent is STRICTLY fire-and-forget. It never throws, never rejects,
 *   never blocks. If the token is bad / Meta is down / there's no network, it
 *   logs one line and the CRM flow continues untouched. Callers must NOT await
 *   it on the request path.
 *
 * Config (read at call time):
 *   META_PIXEL_ID        — the Dataset (formerly Pixel) id
 *   META_ACCESS_TOKEN    — a system-user token for the dataset
 *   META_TEST_EVENT_CODE (optional) — routes events to Test Events while wiring
 */
const crypto = require('crypto');
const { blockInDemo } = require('./outbound');
const { branchPageOf } = require('../manychat/pages');

const API_VERSION = 'v25.0';
const LEAD_EVENT_SOURCE = 'Grand Furniture CRM';
const EGYPT_CC = '20';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Branch canonical key → Meta city string (lowercase, no spaces, per Meta spec)
const BRANCH_CITY = {
  nasr_city: 'nasrcity',
  maadi:     'maadi',
  helwan:    'helwan',
  faisal:    'giza',
  ain_shams: 'ainshams',
};

/**
 * Normalize + hash a phone for Meta `ph`. Meta requires: digits only, WITH
 * country code, no leading zeros, no symbols — then SHA-256.
 *   "010 1234-5678"   → "201012345678" → sha256
 *   "+20 101 2345678" → "201012345678" → sha256
 * Returns null when the input can't yield a plausible number.
 */
function hashPhone(raw) {
  if (raw == null) return null;
  let d = String(raw).replace(/\D/g, '');     // digits only
  if (!d) return null;
  d = d.replace(/^0+(?=20)/, '');             // "0020…" → "20…"
  if (d.startsWith(EGYPT_CC) && d.length >= 12) {
    // already has the country code (e.g. 201012345678)
  } else {
    d = d.replace(/^0+/, '');                 // drop local leading zero(s)
    d = EGYPT_CC + d;                         // prepend Egypt country code
  }
  if (d.length < 11 || d.length > 15) return null; // not a plausible E.164
  return sha256(d);
}

/**
 * The Lead event_id — ONE format at every call site (review r2): the phone
 * never travels in plain text (Meta receives event_id as-is, and it is logged).
 *   lead_{user_id}_{first 16 hex of sha256(the canonical phone)}
 * Deterministic: the same user + phone, in any written form (+20…, 0020…,
 * Arabic-Indic digits), always gives the same id, so Meta still dedups the
 * live Lead against the bulk warm-up.
 */
function leadEventId(userId, phone) {
  const { canonPhone } = require('./phoneMask');
  const canon = canonPhone(phone) || '';
  return `lead_${userId}_${sha256(canon).slice(0, 16)}`;
}

/** Normalize + hash a name-ish field (Meta: lowercase, trimmed, then SHA-256). */
function hashText(raw) {
  if (raw == null) return null;
  const v = String(raw).trim().toLowerCase();
  return v ? sha256(v) : null;
}

/** City: lowercase, strip all non-alphanumeric (Meta spec), then SHA-256. */
function hashCity(raw) {
  if (raw == null) return null;
  const v = String(raw).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return v ? sha256(v) : null;
}

/** Split a full name into { first, last }: first word = first, the REST = last
 *  (e.g. "أحمد محمد علي" → first "أحمد", last "محمد علي"). Matches how IG
 *  full_name is split before hashing into fn / ln. */
function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return {
    first: parts[0] || null,
    last:  parts.length > 1 ? parts.slice(1).join(' ') : null,
  };
}

/** Normalize gender to 'm'/'f' that Meta expects, or null. */
function normalizeGender(raw) {
  if (!raw) return null;
  const g = String(raw).toLowerCase().trim();
  if (g === 'm' || g === 'male')   return 'm';
  if (g === 'f' || g === 'female') return 'f';
  return null;
}

/**
 * Fire one CRM event to Meta CAPI. Fire-and-forget — see the safety contract.
 *
 * @param {string} eventName   critical CRM stage, e.g. 'Lead' | 'Purchase'
 * @param {object} userData    { phone?, firstName?, externalId?, leadId? } — RAW values; hashed here
 * @param {string} [eventId]   stable id for Meta-side deduplication
 * @param {object} [custom]    extra custom_data merged over the required CRM
 *                             fields (e.g. { currency: 'EGP', value: 0 })
 * @param {object} [opts]      event-level overrides. opts.actionSource forces the
 *                             action_source for THIS event (e.g. 'physical_store'
 *                             for an in-store visit) — defaults to the env value
 *                             then 'website'. opts.eventTime (UNIX seconds): the
 *                             event's own time (a backfilled sale), within 7 days.
 */
function eventTimeOf(t) {
  const now = Math.floor(Date.now() / 1000);
  const n = Number(t);
  return Number.isInteger(n) && n <= now && n > now - 7 * 24 * 3600 ? n : now;
}
// The ph list of one event: userData.phones (in order, distinct hashes, at most
// MAX_PHONES) when given, else [hash(userData.phone)]. Unusable numbers dropped.
const MAX_PHONES = 5;
function phoneHashes(userData) {
  const list = Array.isArray(userData.phones) && userData.phones.length ? [userData.phone, ...userData.phones] : [userData.phone];
  const out = [];
  for (const raw of list) {
    const h = hashPhone(raw);
    if (h && !out.includes(h)) out.push(h);
    if (out.length >= MAX_PHONES) break;
  }
  return out;
}

function sendMetaEvent(eventName, userData = {}, eventId = undefined, custom = undefined, opts = {}) {
  try {
    if (!process.env.META_PIXEL_ID || !process.env.META_ACCESS_TOKEN) return; // not configured — skip
    // Phase 0: one guard for every caller — a demo_ session never reaches Meta
    // (the call sites' own demo_ checks stay as a first line).
    if (blockInDemo('capi')) return;

    // ── user_data: as many matchable identifiers as we have ──────────────────
    const user_data = {};
    // MUST be an array of SHA-256. userData.phones (the Purchase, 2026-12-27):
    // every number the customer has with us, distinct after hashing, at most
    // MAX_PHONES; otherwise the one userData.phone.
    const ph = phoneHashes(userData);
    if (ph.length) user_data.ph = ph;

    // Name: split into first/last for higher EMQ
    const { first: fnRaw, last: flnRaw } = splitName(userData.firstName);
    const fn = hashText(fnRaw);
    if (fn) user_data.fn = [fn];
    const lnCandidate = userData.lastName || (flnRaw && flnRaw !== fnRaw ? flnRaw : null);
    const ln = hashText(lnCandidate);
    if (ln) user_data.ln = [ln];

    // City from branch + country (always Egypt)
    const city = BRANCH_CITY[userData.branch] ?? null;
    const ct = hashCity(city);
    if (ct) user_data.ct = [ct];
    user_data.country = [sha256('eg')];

    // Gender when available
    const ge = normalizeGender(userData.gender);
    if (ge) user_data.ge = [sha256(ge)];

    if (userData.externalId) user_data.external_id = [sha256(String(userData.externalId))];
    // Meta-generated lead id (15-17 digits) when the lead came from a Lead Ad —
    // highest-priority matcher, sent UNHASHED per spec.
    if (userData.leadId && /^\d{15,17}$/.test(String(userData.leadId))) {
      user_data.lead_id = Number(userData.leadId);
    }

    // At least one identifier or the event can't be matched to anyone.
    if (!user_data.ph && !user_data.external_id && !user_data.lead_id) return;

    // ── Meta event payload ────────────────────────────────────────────────────
    // action_source: a per-event override (opts.actionSource) wins — e.g.
    // 'physical_store' for an in-store visit — otherwise the env value, otherwise
    // 'website' (aligns leads/purchases with the Website Conversion Location).
    // event_source_url is a WEBSITE-only field, so it's only attached when the
    // source is actually 'website'; for physical_store it's correctly omitted.
    const actionSource   = opts.actionSource || process.env.META_ACTION_SOURCE || 'website';
    const eventSourceUrl = process.env.META_EVENT_SOURCE_URL || 'https://portal.grandfurnitureeg.com';
    const payload = {
      data: [
        {
          action_source: actionSource,                 // event level (outside user_data)
          ...(actionSource === 'website' ? { event_source_url: eventSourceUrl } : {}),
          custom_data: {
            event_source: 'crm',
            lead_event_source: LEAD_EVENT_SOURCE,
            ...(custom || {}),
          },
          event_name: eventName,
          // UNIX seconds; opts.eventTime (a backfilled sale's own time) when it is
          // in the past 7 days (Meta refuses older), else now
          event_time: eventTimeOf(opts.eventTime),
          ...(eventId ? { event_id: String(eventId) } : {}),
          user_data,                                   // Advanced Matching — unchanged (incl. hashed external_id)
        },
      ],
      ...(process.env.META_TEST_EVENT_CODE
        ? { test_event_code: process.env.META_TEST_EVENT_CODE } : {}),
    };

    const url = `https://graph.facebook.com/v25.0/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_ACCESS_TOKEN}`;

    // Background send — deliberately NOT returned/awaited by callers.
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000), // never hang a socket forever
    })
      .then(async (res) => {
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          console.error(`[meta-capi] ${eventName} rejected (HTTP ${res.status}): ${text.slice(0, 300)}`);
        } else {
          const json = await res.json().catch(() => ({}));
          // Event ids carry no phone (Lead ids use leadEventId's hash).
          console.log(`[meta-capi] ${eventName} sent ✓${eventId ? ` (event_id=${eventId})` : ''}`);
          if (Array.isArray(json.messages) && json.messages.length > 0) {
            console.warn(`[meta-capi] ⚠️ Meta warnings: ${JSON.stringify(json.messages)}`);
          }
        }
      })
      .catch((err) => {
        console.error(`[meta-capi] ${eventName} failed: ${err.message}`);
      });
  } catch (err) {
    // Absolute last line of defense — a CAPI bug must never touch the CRM flow.
    console.error(`[meta-capi] ${eventName} error: ${err.message}`);
  }
}

/**
 * Pixel warm-up: bulk-sync historical CRM leads to the Meta dataset.
 *
 * Sends every lead as a "Lead" event in batches of 500 (Meta caps `data` at
 * 1000), SEQUENTIALLY to stay friendly with rate limits. event_time is NOW for
 * every lead — Meta rejects events older than 7 days, and for audience building
 * (the whole point of the warm-up) the match matters, not the date.
 *
 * event_id reuses the live trigger's format (leadEventId) so leads
 * that already fired a real-time Lead event are DEDUPLICATED by Meta, not
 * double-counted.
 *
 * Unlike sendMetaEvent this IS awaitable (it's an explicit admin action with a
 * progress UI) — but it still never throws: every failure is captured in the
 * returned summary.
 *
 * @param {Array<{user_id:string, phone:string, first_name?:string}>} leads
 * @returns {Promise<{configured:boolean,total:number,eligible:number,sent:number,batches:number,failed_batches:number,errors:string[]}>}
 */
async function bulkSyncHistoricalLeads(leads = []) {
  const summary = {
    configured: !!(process.env.META_PIXEL_ID && process.env.META_ACCESS_TOKEN),
    total: leads.length, eligible: 0, sent: 0, batches: 0, failed_batches: 0, errors: [],
  };
  try {
    if (!summary.configured) return summary;
    if (blockInDemo('capi.bulk')) { summary.errors.push('demo: nothing sent'); return summary; }

    // Build events, dropping leads whose phone can't be hashed to a valid number.
    const events = [];
    for (const lead of leads) {
      const ph = hashPhone(lead.phone);
      if (!ph) continue;
      const user_data = { ph: [ph] };

      // Name — split into first/last words for higher EMQ
      const { first: fnRaw, last: flnRaw } = splitName(lead.first_name);
      const fn = hashText(fnRaw);
      if (fn) user_data.fn = [fn];
      const lnCandidate = lead.last_name || (flnRaw && flnRaw !== fnRaw ? flnRaw : null);
      const ln = hashText(lnCandidate);
      if (ln) user_data.ln = [ln];

      // City from preferred_branch + country
      const city = BRANCH_CITY[lead.preferred_branch] ?? null;
      const ct = hashCity(city);
      if (ct) user_data.ct = [ct];
      user_data.country = [sha256('eg')];

      // Gender when available
      const ge = normalizeGender(lead.gender);
      if (ge) user_data.ge = [sha256(ge)];

      if (lead.user_id) user_data.external_id = [sha256(String(lead.user_id))];
      events.push({
        action_source: 'system_generated',
        custom_data: { event_source: 'crm', lead_event_source: LEAD_EVENT_SOURCE },
        event_name: 'Lead',
        event_time: Math.floor(Date.now() / 1000),
        event_id: leadEventId(lead.user_id, lead.phone),
        user_data,
      });
    }
    summary.eligible = events.length;
    if (!events.length) return summary;

    // Chunk into batches of 500 and send sequentially.
    const BATCH = 500;
    const url = `https://graph.facebook.com/v25.0/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_ACCESS_TOKEN}`;
    const chunks = [];
    for (let i = 0; i < events.length; i += BATCH) chunks.push(events.slice(i, i + BATCH));

    for (const chunk of chunks) {
      summary.batches++;
      try {
        const body = {
          data: chunk,
          ...(process.env.META_TEST_EVENT_CODE
            ? { test_event_code: process.env.META_TEST_EVENT_CODE } : {}),
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          summary.sent += json.events_received ?? chunk.length;
          console.log(`[meta-capi] warm-up batch ${summary.batches}/${chunks.length}: ${json.events_received ?? chunk.length} received ✓`);
        } else {
          const text = await res.text().catch(() => '');
          summary.failed_batches++;
          summary.errors.push(`batch ${summary.batches}: HTTP ${res.status} ${text.slice(0, 200)}`);
          console.error(`[meta-capi] warm-up batch ${summary.batches} rejected (HTTP ${res.status}): ${text.slice(0, 200)}`);
        }
      } catch (err) {
        summary.failed_batches++;
        summary.errors.push(`batch ${summary.batches}: ${err.message}`);
        console.error(`[meta-capi] warm-up batch ${summary.batches} failed: ${err.message}`);
      }
    }
  } catch (err) {
    summary.errors.push(err.message);
    console.error(`[meta-capi] warm-up error: ${err.message}`);
  }
  return summary;
}

// ════════════════════════════════════════════════════════════════════════════
// Purchase «from the conversation» — Conversions API for Business Messaging
// (2026-12-05, owner: «جهّزها وجرّبها الأول»).
//
// Grand's ads are click-to-Messenger / click-to-Instagram-Direct ads. The
// website-style Purchase above is matched by a hashed phone + name only, so
// Meta credits an ad with a sale only when the buyer's phone is on the same
// Facebook account that clicked (≈ 1 sale in 5, 2026-12-04). This event names
// the CONVERSATION itself (Messenger: page_id + page_scoped_user_id; Instagram:
// ig_account_id + ig_sid), so Meta knows exactly which person clicked the ad.
//
// Mode (Railway variable META_MSG_PURCHASE): 'off' (default) | 'test' | 'on'.
//   test → sent ONLY with a test_event_code (Events Manager → Test events):
//          it never reaches ads reporting or optimisation. No code → not sent.
//   on   → live. Its own event_id (purchase_msg_<id>), so it is never dropped
//          as a duplicate of the website Purchase (purchase_<id>).
// Config (Railway variables; each falls back to the website event's one):
//   META_MSG_DATASET_ID    — the dataset linked to the Page (else META_PIXEL_ID)
//   META_MSG_ACCESS_TOKEN  — a token with page_events (else META_ACCESS_TOKEN)
//   META_MSG_TEST_EVENT_CODE — test mode's code (else META_TEST_EVENT_CODE)
//   META_PAGE_ID / META_IG_ACCOUNT_ID — the Page / the Instagram account
// Like sendMetaEvent it never throws; unlike it, it resolves to an outcome
// ({ outcome: 'sent'|'sent_test'|'rejected'|'skipped', detail }) for /health.
// ════════════════════════════════════════════════════════════════════════════
const MSG_MODES = new Set(['off', 'test', 'on']);
const ID_RE = /^\d{5,25}$/;
function msgMode(env = process.env) {
  const m = String(env.META_MSG_PURCHASE || '').trim().toLowerCase();
  return MSG_MODES.has(m) ? m : 'off';
}
function msgConfig(env = process.env) {
  return {
    mode:      msgMode(env),
    datasetId: (env.META_MSG_DATASET_ID || env.META_PIXEL_ID || '').trim(),
    token:     (env.META_MSG_ACCESS_TOKEN || env.META_ACCESS_TOKEN || '').trim(),
    testCode:  (env.META_MSG_TEST_EVENT_CODE || env.META_TEST_EVENT_CODE || '').trim(),
    pageId:    (env.META_PAGE_ID || '').trim(),
    igAccountId: (env.META_IG_ACCOUNT_ID || '').trim(),
  };
}

// Business-messaging events this CRM sends (2026-12-05). Meta takes only its
// own names on business_messaging (no custom names, no 'Lead' / 'FindLocation'):
//   Purchase      — a sale (custom_data value, EGP)
//   LeadSubmitted — the customer left his phone in the chat («الأرقام»)
//   QualifiedLead — the customer visited a branch («الزيارات»: Meta has no
//                   visit event for chats; the owner's 2nd priority, 2026-12-05)
const MSG_EVENTS = new Set(['Purchase', 'LeadSubmitted', 'QualifiedLead']);

/**
 * One business-messaging event, or { skip: reason }. Pure.
 *   ids: { channel: 'messenger'|'instagram', psid?, pageId?, igsid?, igAccountId? }
 */
function buildMessagingEvent({ eventName, eventId, ids, value, eventTime }) {
  if (!MSG_EVENTS.has(eventName)) return { skip: 'bad_event' };
  if (!ids || (ids.channel !== 'messenger' && ids.channel !== 'instagram')) return { skip: 'no_platform' };
  let user_data;
  if (ids.channel === 'messenger') {
    if (!ID_RE.test(String(ids.psid || ''))) return { skip: 'no_ids' };
    if (!ID_RE.test(String(ids.pageId || ''))) return { skip: 'no_page' };
    user_data = { page_id: String(ids.pageId), page_scoped_user_id: String(ids.psid) };
  } else {
    if (!ID_RE.test(String(ids.igsid || ''))) return { skip: 'no_ids' };
    if (!ID_RE.test(String(ids.igAccountId || ''))) return { skip: 'no_page' };
    user_data = { ig_account_id: String(ids.igAccountId), ig_sid: String(ids.igsid) };
  }
  const event = {
    event_name: eventName,
    event_time: eventTimeOf(eventTime),
    action_source: 'business_messaging',
    messaging_channel: ids.channel,
    event_id: String(eventId),
    user_data,
  };
  if (eventName === 'Purchase') {
    const v = Number(value);
    event.custom_data = { currency: 'EGP', value: Number.isFinite(v) && v >= 0 ? Math.round(v) : 0 };
  }
  return { event };
}

/** The event for one sale, or { skip: reason }. Pure. */
function buildMessagingPurchase({ ids, purchaseId, value, eventTime }) {
  return buildMessagingEvent({ eventName: 'Purchase', eventId: `purchase_msg_${purchaseId}`, ids, value, eventTime });
}

async function sendMessagingEvent({ eventName, eventId, ids, value, eventTime }, env = process.env) {
  const label = MSG_EVENTS.has(eventName) ? eventName : 'event';
  try {
    const cfg = msgConfig(env);
    const m = cfg.mode;
    if (m === 'off') return { outcome: 'skipped', detail: 'off' };
    if (blockInDemo('capi.msg')) return { outcome: 'skipped', detail: 'demo' };
    if (!cfg.datasetId || !cfg.token) return { outcome: 'skipped', detail: 'not_configured' };
    if (m === 'test' && !cfg.testCode) return { outcome: 'skipped', detail: 'no_test_code' };
    const built = buildMessagingEvent({
      eventName, eventId,
      // a branch's own page (2026-12-23): his page-scoped id is that page's, never META_PAGE_ID's
      ids: ids && { ...ids, pageId: branchPageOf(ids.pageId) ? ids.pageId : cfg.pageId || ids.pageId, igAccountId: cfg.igAccountId || ids.igAccountId },
      value, eventTime,
    });
    if (built.skip) return { outcome: 'skipped', detail: built.skip };
    const body = { data: [built.event], ...(m === 'test' ? { test_event_code: cfg.testCode } : {}) };
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${cfg.datasetId}/events?access_token=${encodeURIComponent(cfg.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Meta's whole reason (title + message) is logged, not a cut prefix; its
      // text may quote the ids, so every long digit run is masked.
      let why = text.slice(0, 300);
      let sub = null;
      try {
        const e = JSON.parse(text).error || {};
        sub = e.error_subcode || null;
        why = `subcode ${sub || '-'} «${e.error_user_title || e.message || ''}»: ${String(e.error_user_msg || '').slice(0, 1000)}`;
      } catch { /* not JSON: keep the prefix */ }
      console.error(`[meta-capi] ${label} (messaging, ${m}, ${built.event.messaging_channel}) rejected (HTTP ${res.status}) ${why.replace(/\d{8,}/g, '…')}`);
      return { outcome: 'rejected', detail: sub ? `http_${res.status}_${sub}` : `http_${res.status}` };
    }
    console.log(`[meta-capi] ${label} (messaging, ${m}, ${built.event.messaging_channel}) sent ✓ (event_id=${built.event.event_id.replace(/\d{8,}/g, '…')})`);
    return { outcome: m === 'test' ? 'sent_test' : 'sent', detail: null };
  } catch (err) {
    console.error(`[meta-capi] ${label} (messaging) failed: ${err && err.message}`);
    return { outcome: 'rejected', detail: (err && err.name === 'TimeoutError') ? 'timeout' : 'request_failed' };
  }
}

function sendMessagingPurchase({ ids, purchaseId, value, eventTime }, env = process.env) {
  return sendMessagingEvent({ eventName: 'Purchase', eventId: `purchase_msg_${purchaseId}`, ids, value, eventTime }, env);
}

module.exports = { sendMetaEvent, bulkSyncHistoricalLeads, hashPhone, phoneHashes, MAX_PHONES, leadEventId, API_VERSION,
  buildMessagingPurchase, sendMessagingPurchase, buildMessagingEvent, sendMessagingEvent, MSG_EVENTS, msgConfig, msgMode };
