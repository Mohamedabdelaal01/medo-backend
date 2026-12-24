// services/botSend.js — a text the prices system's bot sends a customer LATER
// (owner 2026-12-22: «لو مسابش رقمه خلال دقيقة ونص يتبعتله العناوين كلها
// باللوكيشنات»). A Dynamic Block can only answer the message that called it;
// the ManyChat API key lives here, so grand-system
// (src/server/addressFollowUp.ts) asks the CRM to send.
//
//   POST /api/bot/send-text   Authorization: Bearer <CRM_CATALOG_SECRET>
//   { user_id, channel: 'fb'|'ig', asked_at: ISO, texts: ['…'], page_id? }
//   (page_id: the Facebook page he wrote to — its ManyChat key sends)
//   → 200 { sent: true } | { sent: false, reason: 'served' } |
//         { sent: false, error: 'http_400' | 'timeout' | … }
//   → 401 unauthorized · 503 not_configured · 400 bad_request · 409 stale
//
// The key is the one the two systems already share (services/grandCatalog.js
// sends it the other way). No key set → nothing is ever sent.
//
// Meta's 24 h window: asked_at is when the customer's own message was
// answered; older than MAX_AGE_MS → 409, nothing sent. So a send is always
// minutes after the customer wrote, and never carries a message tag.
//
// served: since asked_at the CRM heard a phone from him, a branch chosen or a
// map opened (the ManyChat branches flow gives the address by itself) → no
// second address. His page's own branch (services/pageBranch.js) gave him none.
//
// purpose: 'next_day' (owner 2026-12-24, his card «شغّلها بالنص ده»): the one
// offers + address text to a customer who wrote the day before and left no
// number (grand-system src/server/nextDay.ts; sent up to 22 h 50 min after he
// wrote). Then: asked_at up to 23 h old, and before the send
//   served  — he has a number here, a visit or a purchase, whenever it was;
//   window  — ManyChat says he did not write on that channel in the last 23 h;
//   active  — he wrote after asked_at (+ last_at): the wait starts again there;
//   branch  — branch_known is false and he chose one in the ManyChat flow
//             (+ branch): asked again with that branch's address.
// ManyChat not answering getInfo → error 'window_unknown', nothing sent.
//
// Nothing here logs the contact, his number or the text (a failure ManyChat
// answers is logged by manychat/realClient.js, as every call of it is).
'use strict';

const crypto = require('crypto');
const { getManyChatClient } = require('../manychat/client');
const { knownPageId } = require('../manychat/pages');
const { parseWithOffset } = require('../manychat/time');
const { WINDOW_HOURS } = require('./windowGuard');

const MAX_AGE_MS   = 60 * 60 * 1000;
const WINDOW_MS    = WINDOW_HOURS * 60 * 60 * 1000;
const ACTIVE_MS    = 5 * 60 * 1000;  // ManyChat's clock beside asked_at
const FUTURE_MS    = 60 * 1000;      // the two servers' clocks
const MAX_TEXTS    = 6;
const MAX_TEXT_LEN = 950;            // grand-system BOT_LIMITS.text

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest();

/** 'ok' | 'not_configured' | 'unauthorized' */
function checkBearer(header) {
  const want = String(process.env.CRM_CATALOG_SECRET || '').trim();
  if (want.length < 32) return 'not_configured';
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || '').trim());
  return m && crypto.timingSafeEqual(sha(m[1]), sha(want)) ? 'ok' : 'unauthorized';
}

/** The body, checked: { ok, value } or { ok: false, status, error }. */
function readBody(body, nowMs = Date.now()) {
  const bad = { ok: false, status: 400, error: 'bad_request' };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad;
  const { user_id, channel, asked_at, texts } = body;
  const page_id = body.page_id === undefined ? null : knownPageId(body.page_id);
  if (body.page_id !== undefined && !page_id) return bad;
  if (typeof user_id !== 'string' || !/^\d{1,25}$/.test(user_id)) return bad;
  if (channel !== 'fb' && channel !== 'ig') return bad;
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_TEXTS) return bad;
  if (!texts.every(t => typeof t === 'string' && t.trim() && t.length <= MAX_TEXT_LEN)) return bad;
  if (typeof asked_at !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(asked_at)) return bad;
  const nextDay = body.purpose === 'next_day';
  if (body.purpose !== undefined && !nextDay) return bad;
  if (nextDay && typeof body.branch_known !== 'boolean') return bad;
  const askedMs = Date.parse(asked_at);
  if (!Number.isFinite(askedMs)) return bad;
  if (nowMs - askedMs > (nextDay ? WINDOW_MS : MAX_AGE_MS) || askedMs - nowMs > FUTURE_MS) return { ok: false, status: 409, error: 'stale' };
  return { ok: true, value: { user_id, page_id, channel, askedMs, texts, nextDay, branchKnown: body.branch_known === true } };
}

/** Has he left a number, chosen a branch or opened a map since askedMs? */
function servedSince(db, userId, askedMs) {
  const since = new Date(askedMs).toISOString().slice(0, 19).replace('T', ' ');
  return !!(db.prepare(`SELECT 1 FROM lead_phones WHERE user_id = ? AND created_at >= ? LIMIT 1`).get(userId, since)
    || db.prepare(`SELECT 1 FROM events WHERE user_id = ? AND created_at >= ?
                   AND event_type IN ('branch_selected', 'map_click') AND COALESCE(source, '') != 'page' LIMIT 1`).get(userId, since));
}

/** Is he past a next-day text: a number of his, a visit or a purchase? */
function reached(db, userId) {
  return !!(db.prepare(`SELECT 1 FROM lead_phones WHERE user_id = ? LIMIT 1`).get(userId)
    || db.prepare(`SELECT 1 FROM lead_visits WHERE user_id = ? LIMIT 1`).get(userId)
    || db.prepare(`SELECT 1 FROM purchases WHERE user_id = ? LIMIT 1`).get(userId));
}

/** The branch he chose himself last (never his page's own, services/pageBranch.js), or null. */
function chosenBranch(db, userId) {
  const row = db.prepare(`SELECT branch FROM events WHERE user_id = ? AND event_type = 'branch_selected'
    AND COALESCE(source, '') != 'page' AND NULLIF(TRIM(COALESCE(branch, '')), '') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(userId);
  return row ? row.branch : null;
}

/** Why a next-day text must not go now (see the top), or null. */
async function nextDayStop(db, { user_id, page_id, channel, askedMs, branchKnown }) {
  if (reached(db, user_id)) return { sent: false, reason: 'served' };
  const info = await getManyChatClient().getInfo({ user_id, page_id });
  if (!info || !info.ok) return { sent: false, error: 'window_unknown' };
  const last = parseWithOffset(channel === 'ig' ? info.ig_last_interaction : info.last_interaction);
  if (last == null || Date.now() - last >= WINDOW_MS) return { sent: false, reason: 'window' };
  if (last - askedMs > ACTIVE_MS) return { sent: false, reason: 'active', last_at: new Date(last).toISOString() };
  const branch = branchKnown ? null : chosenBranch(db, user_id);
  return branch ? { sent: false, reason: 'branch', branch } : null;
}

/** Sends the texts, one ManyChat message each. Never throws. */
async function sendTexts(db, value) {
  const { user_id, page_id, channel, askedMs, texts, nextDay } = value;
  try {
    const stop = nextDay ? await nextDayStop(db, value) : servedSince(db, user_id, askedMs) ? { sent: false, reason: 'served' } : null;
    if (stop) return stop;
    const r = await getManyChatClient().sendTexts({ user_id, page_id, channel, texts });
    return r && r.ok ? { sent: true } : { sent: false, error: (r && r.error) || 'send_failed' };
  } catch (e) {
    console.error(`[bot-send] failed — ${e && e.name}`);
    return { sent: false, error: 'send_error' };
  }
}

module.exports = { MAX_AGE_MS, checkBearer, readBody, servedSince, sendTexts };
