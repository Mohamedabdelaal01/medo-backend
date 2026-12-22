// services/healthCounters.js — in-memory counters shown on GET /health (C1.12).
//
// Counts only, since boot: no user ids, no names, no phones, no keys. They make
// the bot↔CRM work checkable from outside with a plain GET /health:
//   test_events    — test-mode intake requests by known event_type (else "other"), with how
//                    many carried a phone (present/absent only, never the value);
//   manychat_api   — real ManyChat API calls (getInfo / setCustomField / addTag /
//                    sendFlow / sendContent): ok, and failed by HTTP status or error code
//                    (getInfo: ok only with a readable timestamp, else no_value);
//   window_skips   — sends the 24 h window guard stopped, by site and reason;
//   lead_rule      — CAPI Leads not fired because the phone already sits on
//                    another profile (C1.6);
//   branch_repeats — branch_selected repeats inside 6 h (R1) answered as skips;
//   rate_limited   — intake requests answered 429 (20 a minute per contact), by
//                    known event_type (else "other"); a request with a phone is never one.
// Reset on every restart (a Railway redeploy) — they are a since-boot view.

const API_NAMES = ['getInfo', 'setCustomField', 'addTag', 'sendFlow', 'sendContent'];
// test_events keys are capped (review r2): /api/events is public, so an
// unknown event_type goes into "other" and can't grow memory or /health.
const KNOWN_EVENT_TYPES = new Set([
  'entry_offer', 'entry_catalog', 'entry_location', 'category_request', 'product_details',
  'location_request', 'contact_request', 'branch_selected', 'map_click', 'visit_planned', 'visit_confirmed',
]);
const SITES     = ['visit', 'purchase', 'rep', 'reminder'];

const state = {
  since: new Date().toISOString(),
  test_events: {},                       // type → { n, phone_present }
  manychat_api: Object.fromEntries(API_NAMES.map(n => [n, { ok: 0, failed: {} }])),
  window_skips: Object.fromEntries(SITES.map(s => [s, {}])),   // site → reason → n
  lead_rule: { skipped_other_profile: 0 },
  branch_repeats: 0,
  rate_limited: {},                      // type → n
  // Phase 0 — hits since boot on the features the overhaul plan marks
  // «نتأكد الأول» (check use before removing): key → { n, by_role }, live
  // sessions only (a demo_ session's hits go to `demo`). Roles only, no names.
  usage: {},
  // 2026-12-05 — Meta's Purchase «from the conversation» (business_messaging):
  // the switch's mode, then counts only: sent / rejected by Meta (HTTP status) /
  // skipped (reason codes: walkin, no_platform, no_ids, off, …). No ids.
  msg_purchase: { sent: 0, sent_test: 0, rejected: {}, skipped: {},
    // which ids ManyChat's getInfo carried (presence only): proves the field names live
    manychat_ids: { asked: 0, ok: 0, id: 0, page_id: 0, ig_id: 0, switched: 0 },
    rejected_shapes: {},
    // «ربط تلقائي»: walk-ins linked to a chat (made), not (none / ambiguous), links an event used (sale or visit)
    links: { made: 0, none: 0, ambiguous: 0, used: 0 } },
  // 2026-12-05 — the same «from the conversation» path for the phone left in
  // the chat (LeadSubmitted) and the branch visit (QualifiedLead). Counts only.
  msg_events: {
    LeadSubmitted: { sent: 0, sent_test: 0, rejected: {}, skipped: {} },
    QualifiedLead: { sent: 0, sent_test: 0, rejected: {}, skipped: {} },
  },
};
const USAGE_KEYS = new Set([
  'rep_dashboard', 'ai_pages', 'ai_brief', 'ai_sql', 'mcp', 'mcp_tool',
  'analytics_campaigns', 'analytics_advanced', 'ad_funnel', 'catalog_read', 'catalog_write',
]);

function countTestEvent(type, phonePresent) {
  const key = KNOWN_EVENT_TYPES.has(type) ? type : 'other';
  const row = state.test_events[key] || (state.test_events[key] = { n: 0, phone_present: 0 });
  row.n++;
  if (phonePresent) row.phone_present++;
}

// name: one of API_NAMES (others are ignored — removeTag is not
// part of the guard's proof). error: 'http_401', 'timeout', 'missing_api_key', …
function countManyChatApi(name, ok, error) {
  const row = state.manychat_api[name];
  if (!row) return;
  if (ok) { row.ok++; return; }
  const key = String(error || 'request_failed').slice(0, 40);
  row.failed[key] = (row.failed[key] || 0) + 1;
}

function countWindowSkip(site, reason) {
  const bySite = state.window_skips[site] || (state.window_skips[site] = {});
  bySite[reason] = (bySite[reason] || 0) + 1;
}

function countLeadSkipped() { state.lead_rule.skipped_other_profile++; }
function countBranchRepeat() { state.branch_repeats++; }
function countRateLimited(type) {
  const key = KNOWN_EVENT_TYPES.has(type) ? type : 'other';
  state.rate_limited[key] = (state.rate_limited[key] || 0) + 1;
}

function countUsage(key, role, demo = false) {
  if (!USAGE_KEYS.has(key)) return;
  const row = state.usage[key] || (state.usage[key] = { n: 0, demo: 0, by_role: {} });
  if (demo) { row.demo++; return; }
  row.n++;
  const r = ['admin', 'branch_manager', 'sales', 'rep', 'reception', 'mcp'].includes(role) ? role : 'other';
  row.by_role[r] = (row.by_role[r] || 0) + 1;
}

const MSG_SKIP_REASONS = new Set(['off', 'not_configured', 'no_test_code', 'demo', 'no_lead', 'walkin',
  'no_platform', 'no_ids', 'manychat_failed', 'no_page', 'deleted', 'error', 'no_chat']);
function countMsgPurchase(outcome, detail) {
  const m = state.msg_purchase;
  if (outcome === 'sent') { m.sent++; return; }
  if (outcome === 'sent_test') { m.sent_test++; return; }
  if (outcome === 'rejected') {
    const k = String(detail || 'request_failed').slice(0, 40);
    m.rejected[k] = (m.rejected[k] || 0) + 1;
    return;
  }
  const k = MSG_SKIP_REASONS.has(detail) ? detail : 'other';
  m.skipped[k] = (m.skipped[k] || 0) + 1;
}

function countMsgEvent(name, outcome, detail) {
  const m = state.msg_events[name];
  if (!m) return;
  if (outcome === 'sent') { m.sent++; return; }
  if (outcome === 'sent_test') { m.sent_test++; return; }
  if (outcome === 'rejected') {
    const k = String(detail || 'request_failed').slice(0, 40);
    m.rejected[k] = (m.rejected[k] || 0) + 1;
    return;
  }
  const k = MSG_SKIP_REASONS.has(detail) ? detail : 'other';
  m.skipped[k] = (m.skipped[k] || 0) + 1;
}

function countMsgIds(r) {
  const c = state.msg_purchase.manychat_ids;
  c.asked++;
  if (!r || !r.ok) return;
  c.ok++;
  if (r.id) c.id++;
  if (r.page_id) c.page_id++;
  if (r.ig_id) c.ig_id++;
}

// a chat customer whose event went on his other channel (messagingIdsFor)
function countMsgSwitch() { state.msg_purchase.manychat_ids.switched++; }
// a refused messaging event, by what the contact looked like (messagingIdsFor
// shape: "messenger:m-g" …) — the evidence for the next fix, no id in it
const SHAPE_RE = /^(messenger|instagram):[m-][i-][g-]$/;
function countMsgRejectedShape(shape) {
  const r = state.msg_purchase.rejected_shapes;
  const k = SHAPE_RE.test(String(shape)) ? shape : 'other';
  r[k] = (r[k] || 0) + 1;
}

function countMsgLink(kind) {
  const l = state.msg_purchase.links;
  if (kind in l) l[kind]++;
}

function snapshot() {
  return JSON.parse(JSON.stringify(state));
}

module.exports = {
  countTestEvent, countManyChatApi, countWindowSkip, countLeadSkipped, countBranchRepeat, countRateLimited, countUsage, countMsgPurchase, countMsgEvent, countMsgIds, countMsgSwitch, countMsgRejectedShape, countMsgLink, snapshot,
};
