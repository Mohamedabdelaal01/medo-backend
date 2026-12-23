// services/pageBranch.js — a number left on a BRANCH's own Facebook page with
// no area or branch named goes to that page's branch (owner's choice
// 2026-12-23, «لفرع الصفحة»). The main page's stay with the admin, on «طلبات من
// غير فرع» (his 2026-12-09 rule: «أقرب فرع، والباقي عند الأدمن»).
//
// Written like the admin's own routing (POST /api/admin/unrouted-leads/…): a
// branch_selected with no raw_payload (honest numbers count it as no chat
// step), 0 points — source 'page'. A branch the customer names himself later
// replaces it: undoPageBranch, before /api/events reads or writes anything.
'use strict';

const crypto = require('crypto');
const { branchPageOf } = require('../manychat/pages');

// A customer (alias lp) nobody has a branch for: he left a number, named no
// branch, visited none, and is no walk-in. The admin's page reads the same.
const NO_BRANCH_WHERE = `
      EXISTS (SELECT 1 FROM lead_phones ph WHERE ph.user_id = lp.user_id)
      AND NOT EXISTS (SELECT 1 FROM events b WHERE b.user_id = lp.user_id AND b.event_type = 'branch_selected')
      AND NOT EXISTS (SELECT 1 FROM events l WHERE l.user_id = lp.user_id AND l.event_type = 'location_request'
                      AND NULLIF(TRIM(COALESCE(l.branch, '')), '') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM lead_visits v WHERE v.user_id = lp.user_id)
      AND COALESCE(lp.manychat_source, '') != 'walkin'`;

/** Routes him to his page's branch when he waits for one; the branch, or null. `isActive(branch)`: a closed branch gets no one. */
function routeToPageBranch(db, userId, isActive) {
  const lead = db.prepare(`
    SELECT lp.user_id, lp.first_name, lp.total_score, lp.page_id FROM lead_profiles lp
    WHERE lp.user_id = ? AND lp.page_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM events r WHERE r.user_id = lp.user_id AND r.event_type IN ('contact_request', 'location_request'))
      AND ${NO_BRANCH_WHERE}
  `).get(userId);
  const page = lead && branchPageOf(lead.page_id);
  if (!page || !isActive(page.branch)) return null;
  db.transaction(() => {
    db.prepare(`
      INSERT INTO events (event_id, user_id, first_name, event_type, event_value, score_delta, current_score, branch, source)
      VALUES (?, ?, ?, 'branch_selected', ?, 0, ?, ?, 'page')
    `).run(crypto.randomUUID(), userId, lead.first_name, page.branch, lead.total_score || 0, page.branch);
    db.prepare(`UPDATE lead_profiles SET preferred_branch = COALESCE(preferred_branch, ?) WHERE user_id = ?`).run(page.branch, userId);
  })();
  return page.branch;
}

/**
 * He named a branch himself: the page's guess goes, with the salesperson of
 * that branch he was handed to by it — unless the branch already works on him
 * (a follow-up row), then both keep him.
 */
function undoPageBranch(db, userId, chosen) {
  const row = db.prepare(`SELECT id, branch FROM events WHERE user_id = ? AND event_type = 'branch_selected' AND source = 'page' LIMIT 1`).get(userId);
  if (!row) return;
  if (row.branch !== chosen && db.prepare(`SELECT 1 FROM branch_customer_followups WHERE user_id = ? AND branch = ?`).get(userId, row.branch)) return;
  db.transaction(() => {
    db.prepare(`DELETE FROM events WHERE id = ?`).run(row.id);
    if (row.branch === chosen) return;
    db.prepare(`UPDATE lead_profiles SET preferred_branch = NULL WHERE user_id = ? AND preferred_branch = ?`).run(userId, row.branch);
    db.prepare(`UPDATE lead_profiles SET assigned_rep = NULL WHERE user_id = ? AND assigned_rep IN
                (SELECT name FROM users WHERE role = 'sales' AND LOWER(TRIM(COALESCE(branch, ''))) = LOWER(?))`).run(userId, row.branch);
  })();
}

module.exports = { NO_BRANCH_WHERE, routeToPageBranch, undoPageBranch };
