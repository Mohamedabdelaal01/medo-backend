/**
 * What the customer service system (after-sales: installation, complaints,
 * maintenance) reads from the CRM (owner, 2026-12-29: «باب للقراءة بس»).
 *
 * GET /api/customer-service/feed answers readFeed() as JSON: every customer who
 * visited a showroom or has a contract, with his phones, visits and contracts.
 * The full lists each time: contracts are edited and deleted here with no
 * «updated at», so the reader compares them with its own copy.
 *
 * READ ONLY: SELECTs only, in one transaction. No write, no message.
 * MONEY: no price, paid amount or estimate is selected at all.
 * ACCESS: a key of its own, CUSTOMER_SERVICE_KEY in the environment. Not set =
 * the door is closed. The key opens nothing else, and no other login opens it.
 */
'use strict';
const crypto = require('crypto');

const MIN_KEY = 32;
const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();

function requireFeedKey(req, res, next) {
  const expected = process.env.CUSTOMER_SERVICE_KEY || '';
  if (expected.length < MIN_KEY) return res.status(503).json({ error: 'not_configured' });
  const given = req.headers['x-customer-service-key'];
  if (typeof given !== 'string' || !crypto.timingSafeEqual(digest(given), digest(expected))) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

const text = (v) => { const s = v == null ? '' : String(v).trim(); return s || null; };
const group = (rows, key) => {
  const out = new Map();
  for (const r of rows) { if (!out.has(r[key])) out.set(r[key], []); out.get(r[key]).push(r); }
  return out;
};

// helpers: { cairoDay, sqlUtcToDate, normalizeBranch } from server.js.
function readFeed(db, { cairoDay, sqlUtcToDate, normalizeBranch }) {
  const when = (v) => { const d = sqlUtcToDate(v); return d && !Number.isNaN(d.getTime()) ? d : null; };
  const read = db.transaction(() => ({
    // A customer the branch manager flagged as a duplicate counts nowhere, unless he bought.
    profiles: db.prepare(`
      SELECT lp.user_id, lp.first_name, lp.phone FROM lead_profiles lp
      WHERE EXISTS (SELECT 1 FROM purchases p WHERE p.user_id = lp.user_id)
         OR (COALESCE(lp.is_duplicate, 0) = 0
             AND (EXISTS (SELECT 1 FROM lead_visits v WHERE v.user_id = lp.user_id)
               OR EXISTS (SELECT 1 FROM visit_checkins c WHERE c.user_id = lp.user_id)))
      ORDER BY lp.user_id`).all(),
    phones: db.prepare(`SELECT user_id, phone FROM lead_phones ORDER BY id`).all(),
    visits: db.prepare(`SELECT user_id, branch, sales_rep, visited_at FROM lead_visits ORDER BY id`).all(),
    checkins: db.prepare(`SELECT user_id, branch, visit_day, checked_in_at FROM visit_checkins ORDER BY id`).all(),
    sales: db.prepare(`SELECT id, user_id, contract_number, branch, rep, created_at FROM purchases ORDER BY id`).all(),
    lines: db.prepare(`
      SELECT purchase_id, COALESCE(NULLIF(TRIM(title), ''), model_title) AS title, qty
      FROM purchase_lines ORDER BY purchase_id, line_index`).all(),
    items: db.prepare(`
      SELECT pi.purchase_id, p.name AS title, 1 AS qty
      FROM purchase_items pi JOIN products p ON p.id = pi.product_id ORDER BY pi.purchase_id, pi.id`).all(),
  }))();

  const phones = group(read.phones, 'user_id');
  const sales = group(read.sales, 'user_id');
  const lines = group(read.lines, 'purchase_id');
  const items = group(read.items, 'purchase_id');
  const known = new Set(read.profiles.map((p) => p.user_id));

  // One visit per customer, branch and Cairo day. visit_checkins has every day
  // since it was added; lead_visits has one row per branch, also from before.
  const visits = new Map();
  const reps = new Map();
  for (const v of read.visits) {
    const at = when(v.visited_at);
    if (!known.has(v.user_id) || !at) continue;
    const branch = normalizeBranch(v.branch);
    reps.set(`${v.user_id}|${branch}`, text(v.sales_rep));
    const id = `${v.user_id}|${branch || ''}|${cairoDay(at)}`;
    visits.set(id, { id, customer_id: v.user_id, branch, at: at.toISOString(), sales_rep: text(v.sales_rep) });
  }
  for (const c of read.checkins) {
    const at = when(c.checked_in_at);
    if (!known.has(c.user_id) || !at) continue;
    const branch = normalizeBranch(c.branch);
    const id = `${c.user_id}|${branch || ''}|${c.visit_day}`;
    if (visits.has(id)) continue;
    visits.set(id, { id, customer_id: c.user_id, branch, at: at.toISOString(), sales_rep: reps.get(`${c.user_id}|${branch}`) || null });
  }
  const lastVisit = new Map();
  for (const v of visits.values()) {
    const last = lastVisit.get(v.customer_id);
    if (!last || v.at > last.at) lastVisit.set(v.customer_id, v);
  }

  return {
    customers: read.profiles.map((p) => {
      const bought = sales.get(p.user_id) || [];
      const last = bought.reduce((a, b) => (!a || when(b.created_at) >= when(a.created_at) ? b : a), null);
      return {
        id: p.user_id,
        name: text(p.first_name) || '',
        phones: [...new Set([p.phone, ...(phones.get(p.user_id) || []).map((r) => r.phone)].map(text).filter(Boolean))],
        // the CRM's rule: the seller of the last contract, or else of the last visit
        sales_rep: last ? text(last.rep) : (lastVisit.get(p.user_id) || {}).sales_rep || null,
      };
    }),
    visits: [...visits.values()],
    contracts: read.sales.filter((s) => known.has(s.user_id) && when(s.created_at)).map((s) => ({
      id: String(s.id),
      customer_id: s.user_id,
      number: text(s.contract_number),
      branch: normalizeBranch(s.branch),
      signed_on: cairoDay(when(s.created_at)),
      sales_rep: text(s.rep),
      items: (lines.get(s.id) || items.get(s.id) || [])
        .filter((l) => text(l.title)).map((l) => ({ title: text(l.title), qty: Number(l.qty) > 0 ? Number(l.qty) : 1 })),
    })),
  };
}

module.exports = { requireFeedKey, readFeed };
