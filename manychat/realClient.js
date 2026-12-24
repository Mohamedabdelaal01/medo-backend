// backend/manychat/realClient.js
const { getDb } = require('../db');
const counters = require('../services/healthCounters');
const { parseWithOffset } = require('./time');
const { blockInDemo } = require('../services/outbound');
const pages = require('./pages');

// getInfo must answer well inside the portal's 10 s request timeout, with
// sendFlow after it (review r2).
const GETINFO_TIMEOUT_MS = 4000;

// endpoint → the /health counter name (C1.12). Others are not counted.
const COUNTED = {
  '/sending/sendFlow': 'sendFlow',
  '/sending/sendContent': 'sendContent',
  '/subscriber/setCustomFieldByName': 'setCustomField',
  '/subscriber/addTagByName': 'addTag',
  // getInfo is counted by realClient.getInfo itself: ok only for a valid
  // payload (status success + a readable timestamp), else failed.no_value.
};
function count(endpoint, result) {
  const name = COUNTED[endpoint];
  if (name) counters.countManyChatApi(name, result.ok, result.error);
  return result;
}

// Whose key? (2026-12-23) A contact lives in one page's ManyChat account
// (manychat/pages.js). `pageId` (the caller's) or lead_profiles.page_id says
// which: that page's key and no other — with none set, 'no_page_key' and no
// call. Not known (an old customer, or a cloned flow's own request, which names
// no page): main's key, and only when ManyChat says it does not know him
// (400 / 404 — nothing was sent) the branch pages that have a key are asked
// (getInfo); the one that has him is kept on his profile and the call made
// once with its key. A timeout is never tried again (it may have been sent).
const PROBE_TIMEOUT_MS = 3000;
const NOT_FOUND = new Set(['http_400', 'http_404']);
const nowhere = new Set();       // contacts no page has: not asked about again until a key changes
const NOWHERE_MAX = 5000;

function pageOfLead(userId) {
  const row = getDb().prepare(`SELECT page_id FROM lead_profiles WHERE user_id = ?`).get(String(userId));
  return pages.knownPageId(row && row.page_id);
}
async function withKey(userId, pageId, endpoint, call) {
  const db = getDb();
  const page = pages.knownPageId(pageId) || pageOfLead(userId);
  const apiKey = pages.apiKeyOf(db, page);
  if (!apiKey) {
    console.warn(`[ManyChat] ⚠️ Missing API Key — skipping ${endpoint} (no message sent)`);
    return { ok: false, data: null, error: pages.branchPageOf(page) ? 'no_page_key' : 'missing_api_key' };
  }
  const r = await call(apiKey);
  if (r.ok || page || !NOT_FOUND.has(r.error) || nowhere.has(String(userId))) return r;
  const found = await findPage(db, userId);
  return found ? call(pages.apiKeyOf(db, found)) : r;
}
async function findPage(db, userId) {
  const withKeys = pages.BRANCH_PAGES.filter(p => pages.apiKeyOf(db, p.id));
  if (!withKeys.length) return null;
  const asked = await Promise.all(withKeys.map(p =>
    getWith(pages.apiKeyOf(db, p.id), '/subscriber/getInfo', { subscriber_id: userId }, PROBE_TIMEOUT_MS)));
  const at = asked.findIndex(r => r.ok && r.data && r.data.status === 'success' && r.data.data);
  if (at < 0) {
    if (asked.every(r => NOT_FOUND.has(r.error))) {
      if (nowhere.size >= NOWHERE_MAX) nowhere.clear();
      nowhere.add(String(userId));
    }
    return null;
  }
  const found = withKeys[at].id;
  db.prepare(`UPDATE lead_profiles SET page_id = ? WHERE user_id = ? AND page_id IS NULL`).run(found, String(userId));
  return found;
}

// Always resolves to { ok, data, error } — never throws, never hangs.
async function apiCall(endpoint, payload) {
  return count(endpoint, await apiPost(endpoint, payload));
}
async function apiPost(endpoint, payload, pageId = null) {
  // Phase 0 backstop: getManyChatClient() already hands a demo session the
  // demo client; this refuses even if the real client is reached directly.
  if (blockInDemo('manychat.post')) return { ok: false, data: null, error: 'demo' };
  return withKey(payload.subscriber_id, pageId, endpoint, (apiKey) => postWith(apiKey, endpoint, payload));
}
async function postWith(apiKey, endpoint, payload) {
  // 10s timeout so a stalled ManyChat call can't hang the whole request.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(`https://api.manychat.com/fb${endpoint}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    // Body may not be JSON (HTML error page, empty 502, etc.) — guard it.
    let data = null;
    const raw = await response.text();
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { data = { raw }; }
    }

    if (!response.ok) {
      // JSON.stringify so nested validation detail (e.g. details.messages) is
      // printed in full on one line — Node's console truncates objects to [Object].
      let detail;
      try { detail = JSON.stringify(data); } catch { detail = String(data); }
      console.error(`[ManyChat] ❌ ${endpoint} → HTTP ${response.status}: ${detail}`);
      return { ok: false, data, error: `http_${response.status}` };
    }
    return { ok: true, data, error: null };
  } catch (error) {
    const isAbort = error && error.name === 'AbortError';
    console.error(`[ManyChat] ❌ ${endpoint} →`, isAbort ? 'timeout' : error.message);
    return { ok: false, data: null, error: isAbort ? 'timeout' : (error.message || 'request_failed') };
  } finally {
    clearTimeout(timer);
  }
}

// GET twin of apiCall (C1.9): ManyChat's Page API reads (subscriber/getInfo)
// are GETs with the parameters in the query string — no body, no
// Content-Type. Same 10 s timeout, same never-throws { ok, data, error } shape,
// same «Missing API Key» short-cut. The answer of getInfo is a customer's
// profile, so it is NEVER logged — failures log the endpoint and status only.
async function apiGet(endpoint, query, timeoutMs = 10000, pageId = null) {
  return count(endpoint, await apiGetRaw(endpoint, query, timeoutMs, pageId));
}
async function apiGetRaw(endpoint, query, timeoutMs = 10000, pageId = null) {
  if (blockInDemo('manychat.get')) return { ok: false, data: null, error: 'demo' };
  return withKey(query && query.subscriber_id, pageId, endpoint, (apiKey) => getWith(apiKey, endpoint, query, timeoutMs));
}
async function getWith(apiKey, endpoint, query, timeoutMs) {
  const qs = Object.entries(query || {})
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`https://api.manychat.com/fb${endpoint}${qs ? '?' + qs : ''}`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    let data = null;
    const raw = await response.text();
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { data = null; }
    }
    if (!response.ok) {
      console.error(`[ManyChat] ❌ GET ${endpoint} → HTTP ${response.status}`);
      return { ok: false, data: null, error: `http_${response.status}` };
    }
    return { ok: true, data, error: null };
  } catch (error) {
    const isAbort = error && error.name === 'AbortError';
    console.error(`[ManyChat] ❌ GET ${endpoint} →`, isAbort ? 'timeout' : 'request_failed');
    return { ok: false, data: null, error: isAbort ? 'timeout' : 'request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

const realClient = {
  mode: 'real',
  // { ok, last_interaction, ig_last_interaction, error } — the raw strings;
  // windowGuard parses them (with their offset only).
  async getInfo({ user_id, page_id = null }) {
    const fail = (error) => {
      counters.countManyChatApi('getInfo', false, error);
      return { ok: false, last_interaction: null, ig_last_interaction: null, error };
    };
    const r = await apiGet('/subscriber/getInfo', { subscriber_id: user_id }, GETINFO_TIMEOUT_MS, page_id);
    if (!r.ok) return fail(r.error);
    const d = r.data;
    if (!d || d.status !== 'success' || !d.data || typeof d.data !== 'object') return fail('no_value');
    const li  = typeof d.data.last_interaction === 'string' ? d.data.last_interaction : null;
    const ili = typeof d.data.ig_last_interaction === 'string' ? d.data.ig_last_interaction : null;
    if (parseWithOffset(li) == null && parseWithOffset(ili) == null) return fail('no_value');
    counters.countManyChatApi('getInfo', true);
    return { ok: true, last_interaction: li, ig_last_interaction: ili, error: null };
  },
  // 2026-12-05 — the ids Meta's Purchase «from the conversation» needs:
  // { ok, id, page_id, ig_id, error }. Each is a digits-only string or null
  // (ManyChat sends some as numbers). The profile itself is never returned or
  // logged — only these three ids leave this function.
  async getMessagingIds({ user_id }) {
    const r = await apiGetRaw('/subscriber/getInfo', { subscriber_id: user_id }, GETINFO_TIMEOUT_MS);
    if (!r.ok) return { ok: false, id: null, page_id: null, ig_id: null, error: r.error };
    const d = r.data;
    if (!d || d.status !== 'success' || !d.data || typeof d.data !== 'object') {
      return { ok: false, id: null, page_id: null, ig_id: null, error: 'no_value' };
    }
    const digits = (v) => ((typeof v === 'string' || typeof v === 'number') && /^\d{1,30}$/.test(String(v).trim()))
      ? String(v).trim() : null;
    // messenger / instagram: has the contact a conversation on that channel
    // (ManyChat's last_interaction / ig_last_interaction, as getLastInteraction
    // reads them). A contact with no Messenger conversation has a ManyChat id
    // that is no Page-scoped id (Meta: 2804068 «Invalid Page-scoped user ID»).
    const seen = (v) => typeof v === 'string' && v.trim() !== '';
    return { ok: true, id: digits(d.data.id), page_id: digits(d.data.page_id), ig_id: digits(d.data.ig_id),
      messenger: seen(d.data.last_interaction), instagram: seen(d.data.ig_last_interaction), error: null };
  },
  async sendFlow({ user_id, flow_id }) {
    if (!flow_id) return { ok: false, error: 'No flow_id provided' };
    return apiCall('/sending/sendFlow', {
      subscriber_id: user_id,
      flow_ns: flow_id
    });
  },
  // sendMessage (free text with message_tag ACCOUNT_UPDATE) was removed on
  // 2026-11-22: Meta retired that tag (ManyChat 2026-02-09; the Send API
  // answers error 100 since 2026-04-27) and nothing called it. Messages go out
  // as ManyChat flows only (sendFlow, inside the 24 h window). Do not add a
  // free-text sender back with a message tag.
  //
  // 2026-12-22 — sendTexts: plain texts with NO tag, for services/botSend.js
  // only (inside the 24 h window it checks). Dynamic Block v2; Instagram needs
  // its content type.
  async sendTexts({ user_id, page_id, channel, texts }) {
    const content = { messages: texts.map(text => ({ type: 'text', text })), actions: [], quick_replies: [] };
    const r = await apiPost('/sending/sendContent', {
      subscriber_id: user_id,
      data: { version: 'v2', content: channel === 'ig' ? { type: 'instagram', ...content } : content },
    }, page_id);
    // counted ok only when ManyChat itself says success
    return count('/sending/sendContent', r.ok && r.data?.status !== 'success' ? { ...r, ok: false, error: 'no_success' } : r);
  },
  async setCustomField({ user_id, field, value }) {
    return apiCall('/subscriber/setCustomFieldByName', {
      subscriber_id: user_id,
      field_name: field,
      field_value: value
    });
  },
  async addTag({ user_id, tag }) {
    return apiCall('/subscriber/addTagByName', {
      subscriber_id: user_id,
      tag_name: tag
    });
  },
  async removeTag({ user_id, tag }) {
    return apiCall('/subscriber/removeTagByName', {
      subscriber_id: user_id,
      tag_name: tag
    });
  },
};

realClient._apiGet = apiGet; // for the smoke's unit test
realClient.forgetPages = () => nowhere.clear(); // a page's key was just saved
module.exports = realClient;
