/**
 * The daily sales summary in the server log (2026-12-27, owner: «في بيعات بتحصل
 * فعلا علي سيستم ال crm بس مبتسمعش»).
 *
 * Why: Meta's ad numbers are compared with the CRM's sales from a cloud
 * session, which may only GET /health (public) and read the service's own
 * Railway logs (private to the project's members). Counts per branch and per
 * «how the customer came» are business data, so they go to the log, never to
 * /health.
 *
 * One line per Cairo day of the contract (purchases.created_at — the same day
 * every analytics page uses):
 *   [sales-summary] 2026-12-20 {"n":9,"value":…,"paid":…,"branch":{…},"origin":{…}}
 *   n       — contracts that day
 *   value   — the system's list estimate (purchase_estimates), whole EGP; a
 *             contract with no estimate adds nothing and is counted in no_value
 *   paid    — the typed amount (often only the deposit), whole EGP
 *   branch  — contracts per branch (normalizeBranch; '' → 'none')
 *   origin  — contracts per how the customer came (originOf below)
 *
 * PRIVACY: counts and sums only. No name, phone, user id, contract number or
 * salesperson ever reaches the line (smoke-sales-summary PRIV).
 */
'use strict';

// What reception picks in «جه منين» (frontend ReceptionDesk.jsx SOURCES) →
// a short ASCII key for the log. Anything else typed → 'other'.
const WALKIN_SOURCE = new Map([
  ['فيسبوك', 'fb'], ['انستجرام', 'ig'], ['تيك توك', 'tiktok'], ['الموقع', 'site'],
  ['جوجل / الخريطة', 'google'], ['زيارة مباشرة', 'direct'], ['ترشيح صديق', 'referral'],
]);

// How the sale's customer came:
//   chat_main    — a bot (ManyChat) customer on the main page (or page not known)
//   chat_branch  — a bot customer on a branch page (lead_profiles.page_id set and
//                  not the main page)
//   walkin_linked — a walk-in the system linked to the chat that brought him
//                  (meta_chat_links)
//   walkin_<src> — a walk-in made at reception, by the source reception picked
//                  (fb / ig / tiktok / site / google / direct / referral / other;
//                  no source → direct, as the desk itself writes)
//   unknown      — the sale's customer has no profile row
function originOf(row, mainPageId) {
  if (!row.has_profile) return 'unknown';
  const walkin = String(row.user_id || '').startsWith('walkin_') || row.manychat_source === 'walkin';
  if (!walkin) {
    const page = row.page_id == null ? '' : String(row.page_id).trim();
    return page && mainPageId && page !== String(mainPageId) ? 'chat_branch' : 'chat_main';
  }
  if (row.linked) return 'walkin_linked';
  const src = row.campaign_source == null ? '' : String(row.campaign_source).trim();
  if (!src) return 'walkin_direct';
  return `walkin_${WALKIN_SOURCE.get(src) || 'other'}`;
}

const whole = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const bump = (o, k, by = 1) => { o[k] = (o[k] || 0) + by; };

/**
 * The summary of the Cairo days [fromDay, toDay].
 * deps: { cairoDayBoundsSql, dayOf (stored UTC → Cairo day), normalizeBranch, mainPageId }
 * Returns [{ day, n, value, paid, no_value, branch, origin }] for days with a contract, oldest first.
 */
function salesSummary(db, { fromDay, toDay }, deps) {
  const { cairoDayBoundsSql, dayOf, normalizeBranch, mainPageId } = deps;
  const [start] = cairoDayBoundsSql(fromDay);
  const [, end] = cairoDayBoundsSql(toDay);
  const rows = db.prepare(`
    SELECT p.created_at, p.branch, p.price, e.list_total_estimate AS estimate,
           lp.user_id IS NOT NULL AS has_profile, lp.user_id, lp.manychat_source, lp.campaign_source, lp.page_id,
           EXISTS (SELECT 1 FROM meta_chat_links l WHERE l.walkin_user_id = p.user_id) AS linked
    FROM purchases p
    LEFT JOIN purchase_estimates e ON e.purchase_id = p.id
    LEFT JOIN lead_profiles lp ON lp.user_id = p.user_id
    WHERE datetime(p.created_at) >= ? AND datetime(p.created_at) < ?
    ORDER BY p.created_at`).all(start, end);
  const days = new Map();
  for (const r of rows) {
    const day = dayOf(r.created_at);
    if (!day) continue;
    if (!days.has(day)) days.set(day, { day, n: 0, value: 0, paid: 0, no_value: 0, branch: {}, origin: {} });
    const d = days.get(day);
    d.n++;
    if (r.estimate == null) d.no_value++; else d.value += whole(r.estimate);
    d.paid += whole(r.price);
    bump(d.branch, normalizeBranch(r.branch) || 'none');
    bump(d.origin, originOf(r, mainPageId));
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

// The log lines (one per day). `log` defaults to console.log.
function logSalesSummary(db, range, deps, log = console.log) {
  const out = salesSummary(db, range, deps);
  for (const { day, ...rest } of out) log(`[sales-summary] ${day} ${JSON.stringify(rest)}`);
  log(`[sales-summary] done ${range.fromDay}..${range.toDay} days=${out.length}`);
  return out;
}

module.exports = { salesSummary, logSalesSummary, originOf, WALKIN_SOURCE };
