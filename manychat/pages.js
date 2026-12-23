// manychat/pages.js — Grand's Facebook pages that have a ManyChat account of
// their own (2026-12-23). The main page's bot was cloned into the four
// branches' accounts on 2026-12-16; a contact lives in ONE account, and only
// that account's API key can write to him (another key answers HTTP 400).
//
//   main          settings.manychat_api_key (as before)
//   branch pages  settings.manychat_page_<page id>_api_key — a secret row
//                 (services/secrets.js matches `_key`), typed by the admin on
//                 the portal's «مفاتيح API», checked with ManyChat before it is
//                 kept (checkPageKey below).
//
// The list is grand-system's src/domain/manychatFacts.ts BRANCH_PAGES.
'use strict';

const MAIN_PAGE_ID = '104618799302186';
const BRANCH_PAGES = [
  { id: '1134188323121155', branch: 'nasr_city', name: 'فرع مدينة نصر' },
  { id: '1180570301809768', branch: 'maadi',     name: 'فرع زهراء المعادي' },
  { id: '1288885744298083', branch: 'helwan',    name: 'فرع حلوان' },
  { id: '1246513711876352', branch: 'ain_shams', name: 'فرع عين شمس' },
];
const CHECK_TIMEOUT_MS = 8000;

const branchPageOf = (id) => BRANCH_PAGES.find(p => p.id === id) || null;
/** One of Grand's page ids as a string, else null (a public endpoint sends it). */
function knownPageId(v) {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  return s === MAIN_PAGE_ID || branchPageOf(s) ? s : null;
}

const keySettingOf = (pageId) => `manychat_page_${pageId}_api_key`;
const PAGE_KEY_RE = /^manychat_page_(.*)_api_key$/;
/** The page a settings key is about: a page, null (no such page), or undefined (not a page's key). */
function pageOfSetting(key) {
  const m = PAGE_KEY_RE.exec(String(key || ''));
  return m ? branchPageOf(m[1]) : undefined;
}

function readSetting(db, key) {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
  return row && row.value ? String(row.value).trim() || null : null;
}
/** The API key of a page (null = main), or null when none is set. */
const apiKeyOf = (db, pageId) => readSetting(db, branchPageOf(pageId) ? keySettingOf(pageId) : 'manychat_api_key');

/** GET /health: which branch pages have a key — yes / no only. */
const pagesSnapshot = (db) => Object.fromEntries(BRANCH_PAGES.map(p => [p.branch, { key_set: !!apiKeyOf(db, p.id) }]));

/**
 * Is this key that page's? Asked of ManyChat itself (GET /fb/page/getInfo),
 * so a key pasted in another page's box is refused instead of failing every
 * send in silence. { ok } or { ok: false, status, error, message }.
 */
async function checkPageKey(page, apiKey) {
  const bad = (status, error, message) => ({ ok: false, status, error, message });
  let res;
  let data = null;
  try {
    res = await fetch('https://api.manychat.com/fb/page/getInfo', {
      headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    data = JSON.parse(await res.text());
  } catch (_) { /* no answer, or not JSON: below */ }
  if (res && [400, 401, 403].includes(res.status)) {
    return bad(400, 'key_refused', `ManyChat رفض المفتاح ده — انسخه تاني كامل من صفحة «${page.name}»: Settings ← API`);
  }
  const id = res && res.ok && data && data.status === 'success' && data.data ? String(data.data.id || '') : '';
  if (!id) return bad(502, 'manychat_unreachable', 'مش قادرين نتأكد من المفتاح مع ManyChat دلوقتي — المفتاح ما اتحفظش، جرّب تاني بعد شوية');
  if (id !== page.id) {
    const other = id === MAIN_PAGE_ID ? 'الصفحة الرئيسية' : (branchPageOf(id) || {}).name;
    return bad(400, 'key_other_page', `المفتاح ده بتاع ${other ? `«${other}»` : 'صفحة تانية'} مش «${page.name}» — حطه في خانته، وهات مفتاح «${page.name}» من حسابها`);
  }
  return { ok: true };
}

module.exports = { MAIN_PAGE_ID, BRANCH_PAGES, branchPageOf, knownPageId, keySettingOf, pageOfSetting, apiKeyOf, pagesSnapshot, checkPageKey };
