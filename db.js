// db.js — Database Setup & Schema
// Uses SQLite via better-sqlite3 (no separate DB server needed)

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { classifyLead } = require('./scoring');
const { scrubSettingsSecrets } = require('./services/secrets');

// ── Persistent DB path resolution ─────────────────────────────────────────
// Priority:
//   1. DB_PATH env var (explicit override)
//   2. A writable /data dir → the Railway Volume mount convention. Once a
//      volume is attached at /data in the Railway dashboard, the DB lives
//      there and SURVIVES redeploys — no env var needed.
//   3. Local file next to the code (dev, or prod without a volume = EPHEMERAL)
function resolveDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  try {
    if (fs.existsSync('/data')) {
      fs.accessSync('/data', fs.constants.W_OK);
      return '/data/grand_furniture.db';
    }
  } catch (_) { /* /data not writable — fall through */ }
  return path.join(__dirname, 'grand_furniture.db');
}

const DB_PATH = resolveDbPath();
const DB_PERSISTENT = !!process.env.DB_PATH || DB_PATH.startsWith('/data');

function initializeDatabase(dbPath = DB_PATH) {
  const db = new Database(dbPath);

  // Enable WAL mode for better performance
  db.pragma('journal_mode = WAL');

  // ── Table 1: Raw Events ────────────────────────────────────────────────
  // Every webhook call from ManyChat stores one row here.
  // event_id: persistent unique identifier — used for DB-level idempotency (Phase 2).
  // Declared UNIQUE so a duplicate INSERT attempt is detectable before it happens.
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id      TEXT UNIQUE,
      user_id       TEXT NOT NULL,
      first_name    TEXT,
      event_type    TEXT NOT NULL,
      event_value   TEXT,
      score_delta   INTEGER DEFAULT 0,
      session_count INTEGER DEFAULT 0,
      current_score INTEGER DEFAULT 0,
      branch        TEXT,
      product_id    TEXT,
      raw_payload   TEXT,
      created_at    DATETIME DEFAULT (datetime('now'))
    )
  `);

  // ── Phase 2 Migration — add event_id to existing events table ─────────
  // ALTER TABLE fails silently if the column already exists (caught below).
  // This makes the migration safe to run on every startup against an existing DB.
  try {
    db.exec(`ALTER TABLE events ADD COLUMN event_id TEXT`);
    console.log('✅ Migration: event_id column added to events table');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // ── Category Migration — per-event product category ───────────────────
  // Stores the furniture category (غرف النوم / السفرة / الانتريهات / الأطفال)
  // on EVERY product_details & category_request event so analytics can break
  // demand down per category instead of mixing all products together.
  try {
    db.exec(`ALTER TABLE events ADD COLUMN category TEXT`);
    console.log('✅ Migration: category column added to events table');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  // ── C1.8 — visit_planned's stated day as a Cairo date ('YYYY-MM-DD') ──
  // Filled only for «النهارده» / «بكره»; NULL for every other event. Additive.
  try {
    db.exec(`ALTER TABLE events ADD COLUMN planned_day TEXT`);
    console.log('✅ Migration: planned_day column added to events table');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  // ── 2026-11-22 «أرقام حقيقية» — who wrote the event ────────────────────
  // NULL = the chat (ManyChat → POST /api/events). 'walkin' = the reception's
  // walk-in route (POST /api/reception/walkin) — the ONE branch_selected it
  // writes for a NEW walk-in profile, so the lists find him. Funnels and
  // demand counts leave 'walkin' rows out (they are not a chat step). Older
  // walk-in rows (before this column) are never rewritten; they are told
  // apart by raw_payload IS NULL — see WALKIN_EVENT in server.js.
  try {
    db.exec(`ALTER TABLE events ADD COLUMN source TEXT`);
    console.log('✅ Migration: source column added to events table');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  // O6 «جايين النهارده» looks visit_planned up by its day (partial: only the
  // few rows that carry one).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_planned_day ON events(planned_day) WHERE planned_day IS NOT NULL`);
  // Composite index powers the per-user "already scored this product/category"
  // dedup lookups in POST /api/events without a full table scan.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_user_type_prod
      ON events(user_id, event_type, product_id);
    CREATE INDEX IF NOT EXISTS idx_events_user_type_cat
      ON events(user_id, event_type, category);
    CREATE INDEX IF NOT EXISTS idx_events_category
      ON events(category);
  `);

  // ── Table 2: Lead Profiles ─────────────────────────────────────────────
  // One row per user — updated on every event.
  // visit_at: timestamp of the first confirmed showroom visit (Phase 3).
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_profiles (
      user_id            TEXT PRIMARY KEY,
      first_name         TEXT,
      total_score        INTEGER DEFAULT 0,
      lead_class         TEXT DEFAULT 'cold',
      preferred_branch   TEXT,
      last_product       TEXT,
      product_view_count INTEGER DEFAULT 0,
      session_count      INTEGER DEFAULT 0,
      visit_confirmed    INTEGER DEFAULT 0,
      location_requested INTEGER DEFAULT 0,
      visit_at           DATETIME,
      last_activity      DATETIME DEFAULT (datetime('now')),
      created_at         DATETIME DEFAULT (datetime('now'))
    )
  `);

  // ── Phase 3 Migration — add visit_at to existing lead_profiles table ───
  // Same safe try/catch pattern as the event_id migration above.
  // Existing rows get NULL — correct, as they have not confirmed a visit.
  try {
    db.exec(`ALTER TABLE lead_profiles ADD COLUMN visit_at DATETIME`);
    console.log('✅ Migration: visit_at column added to lead_profiles table');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // ── ManyChat enrichment columns ────────────────────────────────────────
  // These hold the extra profile fields ManyChat can attach to events
  // (some are already sent, others become available once the admin adds
  // them to the External Request payload — see ManyChat setup guide).
  for (const col of [
    `last_name        TEXT`,
    `gender           TEXT`,
    `locale           TEXT`,
    `timezone         TEXT`,
    `last_input_text  TEXT`,
    `subscribed_at    DATETIME`,
    `growth_tool_id   TEXT`,
    `manychat_source  TEXT`,   // 'manychat' channel marker
    `extra_fields     TEXT`,   // JSON dump of anything new ManyChat sends
    // What the prices system's bot understood from the customer's typed words
    // (its bot_interest: the model / budget / branch asked; its hot reason).
    // Newest wins; bot_at = when the bot last said something about him.
    `bot_interest     TEXT`,
    `bot_reason       TEXT`,
    `bot_at           DATETIME`,
    // Whose ManyChat account he is in (manychat/pages.js): the Facebook page id.
    // NULL = not known (every customer before 2026-12-23) → main's key first.
    `page_id          TEXT`,
  ]) {
    try {
      db.exec(`ALTER TABLE lead_profiles ADD COLUMN ${col}`);
    } catch (e) {
      if (!e.message.includes('duplicate column name')) throw e;
    }
  }

  // ── Indexes for fast dashboard queries ────────────────────────────────
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_user_id    ON events(user_id);
    CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
    CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
    CREATE INDEX IF NOT EXISTS idx_leads_lead_class  ON lead_profiles(lead_class);
    CREATE INDEX IF NOT EXISTS idx_leads_branch      ON lead_profiles(preferred_branch);
  `);

  // ── Phase 2: Unique index on event_id ─────────────────────────────────
  // Partial WHERE event_id IS NOT NULL ensures existing NULL rows (from
  // the ALTER TABLE path) are excluded — avoids false UNIQUE violations.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_event_id ON events(event_id)
    WHERE event_id IS NOT NULL
  `);

  // ── Phase 3: Index on visit_at for fast visit metric queries ──────────
  // Used by visits_today and visits_this_week dashboard queries.
  // Partial WHERE visit_at IS NOT NULL skips the majority of rows that
  // have never confirmed a visit, keeping the index tight.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_leads_visit_at ON lead_profiles(visit_at)
    WHERE visit_at IS NOT NULL
  `);

  // ── RBAC: assigned_rep migration ─────────────────────────────────────────
  // Stores the name of the sales rep this lead is assigned to.
  // NULL = unassigned (admin sees all; reps only see their assigned leads).
  try {
    db.exec(`ALTER TABLE lead_profiles ADD COLUMN assigned_rep TEXT`);
    console.log('✅ Migration: assigned_rep column added to lead_profiles');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // ── O2O Attribution Migrations ────────────────────────────────────────────
  // campaign_source: which Meta/ManyChat campaign brought this lead
  // ad_id:           specific ad creative ID for deeper ROI analysis
  // visit_code:      short unique code the receptionist enters to confirm arrival
  // purchased_at:    timestamp of first recorded offline purchase
  const o2oColumns = [
    { col: 'campaign_source',         type: 'TEXT'     },
    { col: 'ad_id',                   type: 'TEXT'     },
    { col: 'visit_code',              type: 'TEXT'     },
    { col: 'purchased_at',            type: 'DATETIME' },
    { col: 'location_reminder_sent',  type: 'DATETIME' },
    { col: 'last_category',           type: 'TEXT'     }, // product category from ManyChat
    { col: 'phone',                   type: 'TEXT'     }, // normalized phone → reception lookup
    // Re-visit follow-up — for customers who visited but did NOT buy.
    { col: 'revisit_status',          type: 'TEXT'     }, // NULL=pending re-followup, 'lost'=closed
    { col: 'revisit_note',            type: 'TEXT'     }, // free-text reason when closed
    { col: 'revisit_updated_by',      type: 'TEXT'     },
    { col: 'revisit_updated_at',      type: 'DATETIME' },
    // platform: which ManyChat channel the lead first contacted us on
    // ('instagram' | 'facebook'). Set once on first event and preserved.
    { col: 'platform',                type: 'TEXT'     },
    // ig_username: the Instagram handle (@user) for IG leads — shown to the
    // sales team so they recognize the customer on Instagram.
    { col: 'ig_username',             type: 'TEXT'     },
    // is_duplicate: the branch manager flags a junk / duplicate lead from the
    // "عملاء الفرع" view. A flagged lead is EXCLUDED from every sales-rep queue
    // and KPI (pre-visit list, post-visit/revisit list, served-visits, follow-up
    // counts) so it never inflates a rep's numbers — but the row itself is kept,
    // so the flag is fully reversible. 0 = normal, 1 = duplicate.
    { col: 'is_duplicate',            type: 'INTEGER DEFAULT 0' },
  ];
  for (const { col, type } of o2oColumns) {
    try {
      db.exec(`ALTER TABLE lead_profiles ADD COLUMN ${col} ${type}`);
      console.log(`✅ Migration: ${col} column added to lead_profiles`);
    } catch (e) {
      if (!e.message.includes('duplicate column name')) throw e;
    }
  }

  // Partial index: the duplicate-exclusion subquery only ever looks for the
  // flagged rows, so index just those (keeps it tiny — duplicates are rare).
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_lead_profiles_is_duplicate
    ON lead_profiles(user_id) WHERE is_duplicate = 1
  `);

  // ── One-time backfill: existing leads predate the Instagram flow, so all
  // historic ManyChat leads came from Facebook. Idempotent — only fills NULLs.
  // Walk-ins (manychat_source = 'walkin') are skipped so they stay platform-less.
  const backfill = db.prepare(`
    UPDATE lead_profiles
    SET    platform = 'facebook'
    WHERE  platform IS NULL
      AND  (manychat_source IS NULL OR manychat_source != 'walkin')
  `).run();
  if (backfill.changes > 0) {
    console.log(`✅ Backfill: ${backfill.changes} legacy leads marked as platform='facebook'`);
  }

  // Unique partial index on visit_code — skips NULLs so old rows are unaffected
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_profiles_visit_code
    ON lead_profiles(visit_code)
    WHERE visit_code IS NOT NULL
  `);

  // Non-unique index on phone — reception looks leads up by phone. NOT unique
  // because two FB users could share a phone (family); we match the most recent.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_lead_profiles_phone
    ON lead_profiles(phone)
    WHERE phone IS NOT NULL
  `);

  // purchases: one row per offline sale, linked by user_id
  db.exec(`
    CREATE TABLE IF NOT EXISTS purchases (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     TEXT NOT NULL,
      product_id  TEXT,
      price       REAL,
      branch      TEXT,
      notes       TEXT,
      rep         TEXT,
      created_at  DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_purchases_user    ON purchases(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_purchases_product ON purchases(product_id);
  `);

  // purchases.contract_number — the paper/contract reference for the sale.
  try {
    db.exec(`ALTER TABLE purchases ADD COLUMN contract_number TEXT`);
    console.log('✅ Migration: contract_number column added to purchases');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // purchases.entered_* — WHO typed the sale in (not who it's credited to).
  // rep stays the salesperson the sale counts for; since 2026-11-16 reception
  // records sales FOR a salesperson, so the person who entered it is kept here.
  //   entered_via: 'reception' (POST /api/reception/sales) | 'staff' (POST /api/purchases)
  // No defaults: NULL means the row is older than this feature.
  for (const { col, type } of [
    { col: 'entered_by',      type: 'TEXT'    },
    { col: 'entered_by_id',   type: 'INTEGER' },
    { col: 'entered_by_role', type: 'TEXT'    },
    { col: 'entered_via',     type: 'TEXT'    },
  ]) {
    try {
      db.exec(`ALTER TABLE purchases ADD COLUMN ${col} ${type}`);
      console.log(`✅ Migration: ${col} added to purchases`);
    } catch (e) {
      if (!e.message.includes('duplicate column name')) throw e;
    }
  }

  // purchases.recorded_at (2026-11-25 «تعديل تاريخ التعاقد»): the moment the
  // sale was TYPED, kept when a branch manager / the admin corrects the
  // contract's date (created_at). NULL = the date was never edited, so the
  // moment is created_at itself — read it as COALESCE(recorded_at, created_at).
  // Analytics follow created_at (the contract's day); what is about the moment
  // of typing follows recorded_at: Meta's Purchase re-send window and event
  // time (backfillPurchaseEstimates), the reception desk's «اتسجّلت النهارده»
  // and the duplicate guards.
  try {
    db.exec(`ALTER TABLE purchases ADD COLUMN recorded_at DATETIME`);
    console.log('✅ Migration: recorded_at added to purchases');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // ── Product catalog — categories + products + per-purchase line items ────
  // The catalog is admin/branch-manager managed. Sales reps pick from it when
  // recording a purchase. A single contract can include multiple products, so
  // purchase_items is a many-to-many join between purchases and products.
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_categories (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      active      INTEGER NOT NULL DEFAULT 1,
      created_at  DATETIME NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id  INTEGER NOT NULL,
      name         TEXT NOT NULL,
      active       INTEGER NOT NULL DEFAULT 1,
      created_at   DATETIME NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (category_id) REFERENCES product_categories(id)
    );
    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);

    CREATE TABLE IF NOT EXISTS purchase_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id   INTEGER NOT NULL,
      product_id    INTEGER NOT NULL,
      created_at    DATETIME NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id)  REFERENCES products(id)
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items(purchase_id);
    CREATE INDEX IF NOT EXISTS idx_purchase_items_product  ON purchase_items(product_id);
  `);

  // ── One-time seed: backfill catalog from historical events ───────────────
  // The events table has been tracking (category, event_value=product name)
  // pairs from ManyChat product views for months — that's the merchant's
  // implicit catalog. Hydrate the new explicit tables from it on first run
  // so the admin doesn't have to retype everything. Idempotent: only inserts
  // names that aren't already there.
  const catalogIsEmpty = db.prepare(`SELECT COUNT(*) AS n FROM product_categories`).get().n === 0;
  if (catalogIsEmpty) {
    const distinctCats = db.prepare(`
      SELECT category, COUNT(*) AS n
      FROM events
      WHERE event_type IN ('product_details', 'category_request')
        AND category IS NOT NULL AND category != ''
      GROUP BY category
      ORDER BY n DESC
    `).all();

    const seed = db.transaction(() => {
      const insertCat = db.prepare(`
        INSERT INTO product_categories (name, sort_order) VALUES (?, ?)
      `);
      const insertProd = db.prepare(`
        INSERT INTO products (category_id, name) VALUES (?, ?)
      `);

      let totalCats = 0, totalProducts = 0;
      let sortOrder = 0;
      for (const { category } of distinctCats) {
        const catResult = insertCat.run(category, sortOrder++);
        totalCats++;
        const catId = catResult.lastInsertRowid;

        const products = db.prepare(`
          SELECT event_value, COUNT(*) AS n
          FROM events
          WHERE event_type = 'product_details'
            AND category = ?
            AND event_value IS NOT NULL AND event_value != ''
          GROUP BY event_value
          ORDER BY n DESC
        `).all(category);

        for (const { event_value } of products) {
          insertProd.run(catId, event_value);
          totalProducts++;
        }
      }
      return { totalCats, totalProducts };
    });

    const { totalCats, totalProducts } = seed();
    if (totalCats > 0) {
      console.log(`✅ Catalog seed: ${totalCats} categories + ${totalProducts} products imported from events history`);
    }
  }

  // ── «قسم الأسعار» (2026-11-22): a sale's lines from the prices system ─────
  // The manual catalogue above (product_categories / products / purchase_items)
  // stays, read-only, so old contracts keep their products. New sales record
  // the prices system's models / pieces (services/grandCatalog.js):
  //   purchase_lines     — what was sold (ids + titles + qty). Staff may see it.
  //   purchase_estimates — today's LIST-price estimate («تقريبي»), ADMIN ONLY.
  //                        A table of its own, so no `SELECT * FROM purchases`
  //                        anywhere can ever carry it to a non-admin.
  db.exec(`
    CREATE TABLE IF NOT EXISTS purchase_lines (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id  INTEGER NOT NULL,
      line_index   INTEGER NOT NULL,
      kind         TEXT NOT NULL,          -- 'set' | 'piece' | 'custom' («مخصوص», 2026-11-26: typed, no ids)
      model_id     TEXT,                   -- gid://shopify/Product/… (the room / set)
      variant_id   TEXT,                   -- gid://shopify/ProductVariant/… (a piece; null for a set by model)
      with_json    TEXT,                   -- a set's changed pieces: ["gid://shopify/ProductVariant/…"]
      with_titles_json TEXT,
      qty          INTEGER NOT NULL DEFAULT 1,
      title        TEXT,
      model_title  TEXT,
      created_at   DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_lines_purchase ON purchase_lines(purchase_id, line_index);
    CREATE INDEX IF NOT EXISTS idx_purchase_lines_model    ON purchase_lines(model_id);

    CREATE TABLE IF NOT EXISTS purchase_estimates (
      purchase_id          INTEGER PRIMARY KEY,
      list_total_estimate  INTEGER,        -- whole EGP at that day's LIST prices; NULL = could not be priced
      estimate_complete    INTEGER NOT NULL DEFAULT 0,
      catalog_version      TEXT,
      source               TEXT,           -- 'quote' | 'catalog_cache' | 'custom' (custom lines only) | 'none'
      lines_json           TEXT,           -- [{ index, unit_price, line_total, warnings[] }]
      warnings_json        TEXT,
      computed_at          DATETIME NOT NULL DEFAULT (datetime('now'))
    );

    -- The last good catalogue from the prices system (one row, id = 1), so a
    -- CRM restart while grand-system is down still shows prices and takes
    -- sales (services/grandCatalog.js configureStore). SERVER-SIDE ONLY: not
    -- on the sqlGuard allowlist, in no CSV / export, read by nothing but
    -- grandCatalog (its body holds his sales notes and hidden models).
    CREATE TABLE IF NOT EXISTS grand_catalog_cache (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      body_json   TEXT NOT NULL,
      etag        TEXT,
      scope       TEXT NOT NULL,           -- 'public' | 'staff'
      version     TEXT,
      fetched_at  INTEGER NOT NULL,        -- ms since epoch (the 200)
      checked_at  INTEGER NOT NULL,        -- ms since epoch (the last 200 / 304)
      saved_at    DATETIME NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Added after the first prices-section build (review 2026-11-22):
  //   purchase_lines.category / category_ar — the catalogue's category code +
  //     Arabic name at sale time (the analytics' best sellers per category);
  //   purchase_estimates.lines_version — which write of the lines the estimate
  //     priced (MAX(purchase_lines.id) then): an older in-flight estimate never
  //     overwrites a newer one.
  for (const [table, col, type] of [
    ['purchase_lines', 'category', 'TEXT'],
    ['purchase_lines', 'category_ar', 'TEXT'],
    ['purchase_estimates', 'lines_version', 'INTEGER'],
    // r2: which secret fetched a saved staff copy (a 16-hex hash, never the
    // secret) — a boot shows it as staff only when it is the current one's.
    ['grand_catalog_cache', 'secret_fp', 'TEXT'],
    // «مخصوص» (2026-11-26): a piece in the showroom that is in no catalogue,
    // typed on the contract (kind = 'custom'; title = its name). Its piece kind
    // (free text, optional) and its typed price (whole EGP, optional). Never a
    // products row, never sent to the prices system.
    ['purchase_lines', 'custom_piece', 'TEXT'],
    ['purchase_lines', 'custom_price', 'INTEGER'],
  ]) {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
    if (!have) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }

  // ── Intelligence layer — additive tables ─────────────────────────────────
  // messages_sent: every ManyChat flow we trigger is recorded here for audit
  // and to drive the weekly send counter. Joined back to lead_profiles by user_id.
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages_sent (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      TEXT NOT NULL,
      sent_by_rep  TEXT,
      action_type  TEXT NOT NULL,
      flow_id      TEXT,
      message_text TEXT,
      sent_at      DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_messages_sent_user ON messages_sent(user_id, sent_at DESC);
  `);

  // tasks: rep follow-up reminders. due_at is a plain YYYY-MM-DD (showroom
  // reps think in days, not timestamps). status: 'pending' | 'done'.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id      TEXT NOT NULL,
      lead_name    TEXT,
      rep_name     TEXT NOT NULL,
      due_at       TEXT NOT NULL,
      note         TEXT,
      source       TEXT NOT NULL DEFAULT 'manual',
      status       TEXT NOT NULL DEFAULT 'pending',
      created_at   DATETIME NOT NULL DEFAULT (datetime('now')),
      completed_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_rep    ON tasks(rep_name, status, due_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_lead   ON tasks(lead_id);
  `);

  // lead_phones: EVERY phone a customer ever gave (they may have several, or
  // re-enter a different one). Never overwritten — reception can match ANY.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_phones (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    TEXT NOT NULL,
      phone      TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, phone)
    );
    CREATE INDEX IF NOT EXISTS idx_lead_phones_phone ON lead_phones(phone);
    CREATE INDEX IF NOT EXISTS idx_lead_phones_user  ON lead_phones(user_id);
  `);
  // lead_phones.source (2026-11-22 «أرقام حقيقية» r2): who wrote the row —
  // 'chat' (the chat intake, storeChatPhone), 'walkin' (the reception's walk-in
  // route), 'staff' (a number a manager typed on the customer's card). Only
  // 'chat' is «ساب رقم» in the funnels. Older rows stay NULL (never rewritten);
  // services/honestNumbers.js tells them apart by the 5-minute walk-in rule.
  if (!db.prepare(`PRAGMA table_info(lead_phones)`).all().some(c => c.name === 'source')) {
    db.exec(`ALTER TABLE lead_phones ADD COLUMN source TEXT`);
  }

  // lead_visits: one row per branch the customer actually visited. Visiting
  // فيصل then later picking حلوان must NOT erase the فيصل visit.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_visits (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    TEXT NOT NULL,
      branch     TEXT,
      visited_at DATETIME NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, branch)
    );
    CREATE INDEX IF NOT EXISTS idx_lead_visits_user ON lead_visits(user_id);
  `);

  // sales_rep — the showroom salesperson reception attached to this visit
  try {
    db.exec(`ALTER TABLE lead_visits ADD COLUMN sales_rep TEXT`);
    console.log('✅ Migration: sales_rep column added to lead_visits');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_visits_sales ON lead_visits(sales_rep)`);

  // pre_visit_rep — the rep who followed the lead up ONLINE before the visit
  // (may differ from sales_rep, the showroom rep who actually served them).
  try {
    db.exec(`ALTER TABLE lead_visits ADD COLUMN pre_visit_rep TEXT`);
    console.log('✅ Migration: pre_visit_rep column added to lead_visits');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_visits_prerep ON lead_visits(pre_visit_rep)`);

  // sales_rep_set_at — WHEN reception (or a sale) linked sales_rep to this visit.
  // lead_visits keeps one row per (customer, branch), so for a returning customer
  // sales_rep may be last time's salesperson: «زيارة اليوم» only treats it as
  // today's when sales_rep_set_at >= today's check-in. NULL for older rows.
  try {
    db.exec(`ALTER TABLE lead_visits ADD COLUMN sales_rep_set_at DATETIME`);
    console.log('✅ Migration: sales_rep_set_at column added to lead_visits');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // visit_checkins — one row per customer, per branch, per CAIRO calendar day
  // the visit was confirmed (reception confirm or walk-in). lead_visits only
  // keeps the FIRST visit per branch, so a returning customer would be missing
  // from reception's «قايمة العملاء زيارة اليوم» without this.
  // Keyed by (user_id, branch, visit_day) — never by lead_visits.id: the boot
  // branch normalizer (UPDATE OR REPLACE) can delete lead_visits rows.
  //   visit_day     — Cairo day 'YYYY-MM-DD', computed in JS (Intl, summer time aware)
  //   checked_in_at — UTC, the FIRST arrival that day (a second confirm keeps it)
  //   source        — 'confirm' | 'walkin'
  //   recorded_by   — users.name of who confirmed
  db.exec(`
    CREATE TABLE IF NOT EXISTS visit_checkins (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       TEXT NOT NULL,
      branch        TEXT NOT NULL,
      visit_day     TEXT NOT NULL,
      checked_in_at DATETIME NOT NULL DEFAULT (datetime('now')),
      source        TEXT NOT NULL,
      recorded_by   TEXT,
      UNIQUE(user_id, branch, visit_day)
    );
    CREATE INDEX IF NOT EXISTS idx_visit_checkins_branch_day ON visit_checkins(branch, visit_day);
  `);

  // visit_outcomes (phase 2, 2026-11-22) — «مشي من غير شراء + السبب»: reception
  // records why a customer who came today left without buying, so the reasons
  // can be counted. One row per check-in (a second answer replaces the first;
  // reception can take it back the same day).
  //   reason — 'price' | 'model_missing' | 'comparing' | 'will_return' | 'other'
  //   note   — optional free words (≤ 300 chars)
  db.exec(`
    CREATE TABLE IF NOT EXISTS visit_outcomes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      checkin_id  INTEGER NOT NULL UNIQUE,
      user_id     TEXT NOT NULL,
      branch      TEXT NOT NULL,
      visit_day   TEXT NOT NULL,
      reason      TEXT NOT NULL,
      note        TEXT,
      recorded_by TEXT,
      created_at  DATETIME NOT NULL DEFAULT (datetime('now')),
      updated_at  DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_visit_outcomes_branch_day ON visit_outcomes(branch, visit_day);
    CREATE INDEX IF NOT EXISTS idx_visit_outcomes_user ON visit_outcomes(user_id);
  `);

  // anonymous_visits (owner 2026-12-14: «الريسبشن يقدر يسجل زيارة بدون بيانات
  // للعميل اللي مرضاش يسيب بياناته ... نعرف كام واحد فعليا دخل الفرع»): one row
  // per person who came in and left no name or phone — a count only. No
  // customer, no lead, no Meta / ManyChat event; never in the visitors, the
  // closing rate or the funnel (honest.anonymousVisits counts it apart).
  //   visit_day   — Cairo day 'YYYY-MM-DD' (JS Intl)
  //   recorded_by — users.name of who tapped it
  db.exec(`
    CREATE TABLE IF NOT EXISTS anonymous_visits (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      branch         TEXT NOT NULL,
      visit_day      TEXT NOT NULL,
      created_at     DATETIME NOT NULL DEFAULT (datetime('now')),
      recorded_by    TEXT,
      recorded_by_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_anonymous_visits_branch_day ON anonymous_visits(branch, visit_day);
  `);

  // branch_customer_followups: live follow-up state per (branch, user_id).
  // The branch manager assigns the customer to a sales rep; that sales rep
  // (or the manager) then marks the follow-up done and writes a call summary.
  db.exec(`
    CREATE TABLE IF NOT EXISTS branch_customer_followups (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      branch        TEXT NOT NULL,
      user_id       TEXT NOT NULL,
      followed_up   INTEGER NOT NULL DEFAULT 0,
      followed_up_at DATETIME,
      followed_up_by TEXT,
      UNIQUE(branch, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bcf_branch ON branch_customer_followups(branch);
  `);

  // Assignment + call-summary columns (idempotent migration).
  // assigned_sales: the sales rep the manager handed this customer to.
  // auto_assigned : 1 → reception auto-assigned (the rep stood with the customer
  //                 in the showroom before the manager distributed). 0 → manual.
  for (const { col, type } of [
    { col: 'assigned_sales', type: 'TEXT'                       },
    { col: 'assigned_at',    type: 'DATETIME'                   },
    { col: 'assigned_by',    type: 'TEXT'                       },
    { col: 'call_summary',   type: 'TEXT'                       },
    { col: 'auto_assigned',  type: 'INTEGER NOT NULL DEFAULT 0' },
    // sent: the rep ticked "بعت" — they sent the first outreach message (e.g.
    // WhatsApp) to this customer. A lightweight step BEFORE a full "تابعت", so
    // the rep can see who they've already messaged vs not. Distinct from followed_up.
    { col: 'sent',           type: 'INTEGER NOT NULL DEFAULT 0' },
    { col: 'sent_at',        type: 'DATETIME'                   },
    // attempt_count / last_attempt_at: "اتصلت — العميل لم يرد". The rep TRIED to
    // call but the customer didn't answer, so no follow-up could be logged. Kept
    // separate from followed_up so managers can tell "never called" apart from
    // "called but customer didn't pick up" (the rep isn't blamed for the latter).
    { col: 'attempt_count',   type: 'INTEGER NOT NULL DEFAULT 0' },
    { col: 'last_attempt_at', type: 'DATETIME'                   },
    // snoozed_until: "اتصل بعدين" — the rep defers this customer to a later date.
    // While in the future the customer is hidden from the daily queue; once the
    // date passes they RESURFACE with a boost (never silently forgotten).
    { col: 'snoozed_until',   type: 'DATETIME'                   },
  ]) {
    try {
      db.exec(`ALTER TABLE branch_customer_followups ADD COLUMN ${col} ${type}`);
      console.log(`✅ Migration: ${col} added to branch_customer_followups`);
    } catch (e) {
      if (!e.message.includes('duplicate column name')) throw e;
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bcf_assigned ON branch_customer_followups(assigned_sales)`);

  // Backfill — for any customer whose reception linked them to a sales rep
  // (lead_visits.sales_rep) but the branch manager never distributed them,
  // create a branch_customer_followups row flagged auto_assigned=1 so the
  // manager sees the auto-assignment tag instead of "مش متوزّع".
  try {
    const backfilled = db.prepare(`
      INSERT INTO branch_customer_followups
        (branch, user_id, assigned_sales, assigned_at, assigned_by, auto_assigned)
      SELECT v.branch, v.user_id, v.sales_rep,
             COALESCE(v.visited_at, datetime('now')),
             'reception_backfill', 1
      FROM lead_visits v
      WHERE v.sales_rep IS NOT NULL
        AND v.branch    IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM branch_customer_followups f
          WHERE f.branch = v.branch AND f.user_id = v.user_id
        )
    `).run();
    if (backfilled.changes > 0) {
      console.log(`✅ Backfill: ${backfilled.changes} reception-assigned customers auto-distributed`);
    }
  } catch (e) {
    console.warn('[backfill auto_assigned] skipped:', e.message);
  }

  // ── Backfill: heal branch-less contracts ────────────────────────────────
  // A purchase recorded without a branch is invisible to every branch manager.
  // Derive it from the rep's current branch, else the customer's latest visit
  // branch, else their preferred branch. Idempotent (only touches NULL/empty).
  try {
    const healed = db.prepare(`
      UPDATE purchases
      SET branch = COALESCE(
        (SELECT u.branch FROM users u WHERE TRIM(u.name) = TRIM(purchases.rep) AND u.branch IS NOT NULL LIMIT 1),
        (SELECT v.branch FROM lead_visits v WHERE v.user_id = purchases.user_id AND v.branch IS NOT NULL ORDER BY v.visited_at DESC LIMIT 1),
        (SELECT lp.preferred_branch FROM lead_profiles lp WHERE lp.user_id = purchases.user_id)
      )
      WHERE (branch IS NULL OR TRIM(branch) = '')
        AND COALESCE(
          (SELECT u.branch FROM users u WHERE TRIM(u.name) = TRIM(purchases.rep) AND u.branch IS NOT NULL LIMIT 1),
          (SELECT v.branch FROM lead_visits v WHERE v.user_id = purchases.user_id AND v.branch IS NOT NULL ORDER BY v.visited_at DESC LIMIT 1),
          (SELECT lp.preferred_branch FROM lead_profiles lp WHERE lp.user_id = purchases.user_id)
        ) IS NOT NULL
    `).run();
    if (healed.changes > 0) {
      console.log(`✅ Backfill: ${healed.changes} branch-less contract(s) assigned a branch`);
    }
  } catch (e) {
    console.warn('[backfill purchase branch] skipped:', e.message);
  }

  // followup_log: append-only history. One row per COMPLETED follow-up so
  // reassigning a customer to another sales rep never erases what was done
  // before — the old call summaries stay visible in the customer profile.
  db.exec(`
    CREATE TABLE IF NOT EXISTS followup_log (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      branch         TEXT NOT NULL,
      user_id        TEXT NOT NULL,
      sales          TEXT,
      call_summary   TEXT,
      followed_up_at DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fulog_user ON followup_log(user_id, followed_up_at DESC);
  `);
  // kind (2026-11-25 review): NULL = a follow-up someone did; 'handoff' = the
  // showroom handoff's note (server.js logFollowup) — not a call, so the
  // branch manager's range «تابع» (followup_log) never counts it. Rows written
  // before the column existed are recognised by the handoff's fixed opening.
  try { db.exec(`ALTER TABLE followup_log ADD COLUMN kind TEXT`); } catch (_) { /* already there */ }
  try {
    db.prepare(`UPDATE followup_log SET kind = 'handoff'
                WHERE kind IS NULL AND call_summary LIKE 'العميل زار الفرع. تابعه قبل الزيارة [%'`).run();
  } catch (e) { console.warn('[followup_log kind backfill] skipped:', e.message); }

  // revisit_followups: append-only log of re-visit follow-up attempts for
  // customers who visited but didn't buy — so we can see WHEN and HOW MANY
  // times a customer was followed up, and who did it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS revisit_followups (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id        TEXT NOT NULL,
      followed_up_by TEXT,
      note           TEXT,
      created_at     DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_revisit_fu_user ON revisit_followups(user_id, created_at DESC);
  `);

  // system_audit_log: an undo ledger for admin/manager assignment actions.
  // old_state stores the pre-change row as JSON so the action can be reverted.
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_audit_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      operator_name TEXT,
      action_type   TEXT,
      target_id     TEXT,
      old_state     TEXT,
      created_at    DATETIME DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON system_audit_log(created_at DESC);
  `);
  // reverted — 1 once the action has been undone (so the UI can show it).
  try {
    db.exec(`ALTER TABLE system_audit_log ADD COLUMN reverted INTEGER NOT NULL DEFAULT 0`);
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // notifications: backend-generated alerts. audience = role bucket ('admin').
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      audience    TEXT NOT NULL,
      type        TEXT,
      message     TEXT NOT NULL,
      read        INTEGER NOT NULL DEFAULT 0,
      created_at  DATETIME DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_notif_audience ON notifications(audience, created_at DESC);
  `);

  // sales_targets: MONTHLY revenue goals per branch / per sales rep.
  // scope_type = 'branch' | 'sales_rep' ; scope_name = branch / rep name ;
  // target_month = 'YYYY-MM'. One target per (scope, month).
  db.exec(`
    CREATE TABLE IF NOT EXISTS sales_targets (
      scope_type    TEXT,
      scope_name    TEXT,
      target_month  TEXT,
      target_amount REAL,
      PRIMARY KEY (scope_type, scope_name, target_month)
    );
  `);

  // Migrate a pre-monthly sales_targets table (no target_month column) →
  // recreate with the monthly schema, stamping old rows with the current month.
  try {
    const stCols = db.prepare(`PRAGMA table_info(sales_targets)`).all().map(c => c.name);
    if (!stCols.includes('target_month')) {
      const curMonth = new Date().toISOString().slice(0, 7); // YYYY-MM
      db.exec(`ALTER TABLE sales_targets RENAME TO sales_targets_legacy`);
      db.exec(`
        CREATE TABLE sales_targets (
          scope_type    TEXT,
          scope_name    TEXT,
          target_month  TEXT,
          target_amount REAL,
          PRIMARY KEY (scope_type, scope_name, target_month)
        );
      `);
      const legacy = db.prepare(
        `SELECT scope_type, scope_name, target_amount FROM sales_targets_legacy`
      ).all();
      const ins = db.prepare(`
        INSERT OR REPLACE INTO sales_targets (scope_type, scope_name, target_month, target_amount)
        VALUES (?, ?, ?, ?)
      `);
      for (const r of legacy) ins.run(r.scope_type, r.scope_name, curMonth, r.target_amount);
      db.exec(`DROP TABLE sales_targets_legacy`);
      console.log(`✅ Migration: sales_targets → monthly schema (${legacy.length} rows kept)`);
    }
  } catch (e) {
    console.error('[migration] sales_targets monthly:', e.message);
  }

  // follow_up_state: per-lead weekly send counter.
  // week_anchor is the ISO date of the Monday the counter belongs to;
  // the scheduler resets sends_this_week to 0 when week_anchor < this week's Monday.
  db.exec(`
    CREATE TABLE IF NOT EXISTS follow_up_state (
      user_id          TEXT PRIMARY KEY,
      sends_this_week  INTEGER NOT NULL DEFAULT 0,
      week_anchor      TEXT,
      last_sent_at     DATETIME
    );
  `);

  // ai_briefs: cached AI-generated pre-call briefs per customer. events_hash
  // fingerprints the data the brief was built from (latest event id + counts) —
  // when it changes the brief is stale and regenerated on next request. Keeping
  // it in the DB means one generation serves every rep/manager who opens the
  // customer, and a Railway redeploy doesn't wipe paid AI output.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_briefs (
      user_id       TEXT PRIMARY KEY,
      brief         TEXT,
      draft_message TEXT,
      events_hash   TEXT,
      model         TEXT,
      updated_at    DATETIME NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // achievement_badges: persisted recognitions for sales reps and branches.
  // entity_type = 'sales' (sales_rep name) or 'branch' (branch id).
  // badge_code is unique per (entity_type, entity_id) — re-awarding the same
  // weekly trophy to the same person is idempotent.
  db.exec(`
    CREATE TABLE IF NOT EXISTS achievement_badges (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('sales','branch')),
      entity_id   TEXT NOT NULL,
      badge_code  TEXT NOT NULL,
      badge_label TEXT NOT NULL,
      earned_at   DATETIME NOT NULL DEFAULT (datetime('now')),
      score       REAL,
      UNIQUE(entity_type, entity_id, badge_code)
    );
    CREATE INDEX IF NOT EXISTS idx_badges_entity
      ON achievement_badges(entity_type, entity_id);
  `);

  // ── Users & Settings (auth layer) ────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'rep',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // users.branch — which branch a "reception" account belongs to
  // (NULL for admin/rep). Migration is idempotent.
  try {
    db.exec(`ALTER TABLE users ADD COLUMN branch TEXT`);
    console.log('✅ Migration: branch column added to users');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // users.active — 1 = can log in, 0 = disabled (kept for history but blocked
  // at login). Existing rows default to 1 so nobody is locked out by the migration.
  try {
    db.exec(`ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1`);
    console.log('✅ Migration: active column added to users');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // users.demo_account — 1 only on the sandbox's training accounts (made by
  // POST /api/admin/generate-demo-accounts, in the demo DB). Login to the demo
  // DB and every demo session require it, so a cloned live account can never
  // log in there (phase 0 r2). Always 0 in the live DB.
  try {
    db.exec(`ALTER TABLE users ADD COLUMN demo_account INTEGER NOT NULL DEFAULT 0`);
    console.log('✅ Migration: demo_account column added to users');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }

  // users.token_version (phase 0 r4, 2026-11-22) — signed into every session
  // token (claim tv) and compared on every request (middleware/auth.js
  // requireAuth): a token made before a change to the account's password,
  // role, branch or active flag is dead at once (401 → one login). Bumped by
  // the trigger below, so EVERY route that writes one of those columns —
  // today's and any later one — logs the old sessions out without remembering
  // to. Existing rows start at 0 and a token without tv counts as 0, so this
  // migration alone logs nobody out.
  try {
    db.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0`);
    console.log('✅ Migration: token_version column added to users');
  } catch (e) {
    if (!e.message.includes('duplicate column name')) throw e;
  }
  // Phase 1 (2026-11-22): name and email bump it too (a renamed account was
  // already logged out by requireAuth's name check; an email change — the
  // login identity — now is as well). The trigger is re-created on every boot
  // so an old DB with the r4 version (4 columns) gets the 6-column one.
  db.exec(`
    DROP TRIGGER IF EXISTS users_token_version_bump;
    CREATE TRIGGER users_token_version_bump
    AFTER UPDATE OF password_hash, role, branch, active, name, email ON users
    FOR EACH ROW
    WHEN OLD.password_hash IS NOT NEW.password_hash
      OR OLD.role          IS NOT NEW.role
      OR OLD.branch        IS NOT NEW.branch
      OR OLD.active        IS NOT NEW.active
      OR OLD.name          IS NOT NEW.name
      OR OLD.email         IS NOT NEW.email
    BEGIN
      UPDATE users SET token_version = COALESCE(OLD.token_version, 0) + 1 WHERE id = NEW.id;
    END;
  `);

  // New performance indexes
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_type_date ON events(event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_purchases_created ON purchases(created_at);
    CREATE INDEX IF NOT EXISTS idx_events_branch_type ON events(branch, event_type);
    CREATE INDEX IF NOT EXISTS idx_lead_profiles_class_activity ON lead_profiles(lead_class, last_activity);
  `);

  // ── Seed default admin (idempotent) ───────────────────────────────────────
  const existingAdmin = db.prepare(`SELECT id FROM users WHERE email = ?`)
    .get('admin@grandfurniture.eg');
  if (!existingAdmin) {
    db.prepare(
      `INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)`
    ).run('مدير النظام', 'admin@grandfurniture.eg', bcrypt.hashSync('Grand@2025', 10), 'admin');
    console.log('✅ Seed: admin user created');
  }

  // ── Seed default settings (idempotent) ────────────────────────────────────
  const defaultSettings = [
    ['active_branches',        '[{"id":"nasr_city","name":"نصر سيتي"},{"id":"maadi","name":"المعادي"},{"id":"new_cairo","name":"القاهرة الجديدة"},{"id":"october","name":"أكتوبر"},{"id":"alexandria","name":"الإسكندرية"}]'],
    ['weekly_message_limit',   '2'],
    ['manychat_api_key',           ''],
    // Event-triggered flows (fired automatically on lead state changes)
    ['manychat_visit_flow',        ''],
    ['manychat_purchase_flow',     ''],
    // Intelligent trigger flows (fired by /api/trigger-message decision engine)
    ['manychat_flow_immediate',    ''],   // hot lead — active in last 6 hours
    ['manychat_flow_branch_info',  ''],   // confirmed visit or location request
    ['manychat_flow_offer',        ''],   // recent product_details event
    ['manychat_flow_reengage',     ''],   // warm/hot lead inactive ≥ 3 days
    ['scoring_hot_threshold',  '75'],
    ['scoring_warm_threshold', '31'],
    ['lead_expiry_days',       '30'],
    // Per-event scoring rules — admin-editable list mirroring scoring.js's
    // DEFAULT_SCORE_MAP. Read by scoring.getScoringConfig(); falls back to
    // the hardcoded defaults if this row is missing/corrupt.
    ['scoring_rules', JSON.stringify([
      { event_type: 'entry_offer',      points: 5,   active: true },
      { event_type: 'entry_catalog',    points: 5,   active: true },
      { event_type: 'category_request', points: 10,  active: true },
      { event_type: 'entry_location',   points: 10,  active: true },
      { event_type: 'product_details',  points: 20,  active: true },
      { event_type: 'contact_request',  points: 15,  active: true },
      { event_type: 'branch_selected',  points: 30,  active: true },
      { event_type: 'location_request', points: 40,  active: true },
      { event_type: 'visit_confirmed',  points: 100, active: true },
      { event_type: 'map_click',        points: 25,  active: true },
    ])],
    // Score decay for dormant leads — off by default (zero behavior change
    // until an admin opts in). See scoring.computeDecayedScore.
    ['scoring_decay_enabled',           'false'],
    ['scoring_decay_points_per_day',    '2'],
    // Webhook security — secret is auto-generated below; enforcement is opt-in
    // so existing ManyChat setups don't break the moment this ships.
    ['webhook_enforce',        'false'],
    // Auto-assign a lead to the least-loaded rep when it first turns warm.
    ['auto_assign_enabled',    'true'],
    // (phase 1: company_name, manychat_page_id, openai_api_key,
    // facebook_pixel_id, the 3-day reminder's two keys and the achievement
    // weights are no longer seeded or read — existing rows stay.)
    // Visit forecast — expected % of customers who picked a branch and
    // will actually show up, split by whether they shared a phone number.
    ['forecast_with_phone_weight',    '80'],
    ['forecast_without_phone_weight', '35'],
    // O4 — the follow-up SLA (hours) for a lead who said he comes today /
    // tomorrow (visit_planned): /api/branch/sla-alerts flags him after this
    // many hours with zero effort (the general SLA stays 48 h).
    ['sla_hours_planned',             '4'],
  ];
  const insertSetting = db.prepare(
    `INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`
  );
  for (const [key, value] of defaultSettings) {
    insertSetting.run(key, value);
  }

  // Auto-generate a strong webhook secret once (free, no env var needed).
  // Shown read-only in the dashboard so the admin can paste it into ManyChat.
  const whRow = db.prepare(`SELECT value FROM settings WHERE key = 'webhook_secret'`).get();
  if (!whRow || !whRow.value) {
    const wh = crypto.randomBytes(24).toString('hex');
    db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES ('webhook_secret', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(wh);
    console.log('🔐 Generated webhook secret (stored in settings)');
  }

  // ── Migrate active_branches: string[] → {id,name}[] ──────────────────────
  // Old format was '["nasr_city","maadi",...]'. Upgrade to [{id,name}] objects.
  const branchFallbackNames = {
    nasr_city:  'نصر سيتي',
    maadi:      'المعادي',
    new_cairo:  'القاهرة الجديدة',
    october:    'أكتوبر',
    alexandria: 'الإسكندرية',
    helwan:     'حلوان',
    faisal:     'فيصل',
    ain_shams:  'عين شمس',
  };
  const branchRow = db.prepare(`SELECT value FROM settings WHERE key = 'active_branches'`).get();
  if (branchRow) {
    try {
      const parsed = JSON.parse(branchRow.value);
      // If first element is a string, it's the old format — upgrade it
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'string') {
        const upgraded = parsed.map(id => ({
          id,
          name: branchFallbackNames[id] || id,
        }));
        db.prepare(
          `UPDATE settings SET value = ?, updated_at = datetime('now') WHERE key = 'active_branches'`
        ).run(JSON.stringify(upgraded));
        console.log('✅ Migrated active_branches to {id,name}[] format');
      }
    } catch (_) {}
  }

  // ── One-time correction: scoring_hot_threshold/scoring_warm_threshold ────
  // These settings were seeded but never read by any code — scoring.js used
  // hardcoded warm:31/hot:75 the whole time. Now that scoring.getScoringConfig
  // actually reads them, force them to match the behavior every user has
  // already experienced, so this deploy changes nothing observable. Runs once.
  const scoringV2 = db.prepare(`SELECT value FROM settings WHERE key = 'scoring_settings_v2'`).get();
  if (!scoringV2) {
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('scoring_hot_threshold', '75', datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = '75', updated_at = datetime('now')
    `).run();
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('scoring_warm_threshold', '31', datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = '31', updated_at = datetime('now')
    `).run();
    db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('scoring_settings_v2', '1', datetime('now'))`).run();
    console.log('✅ Migration: normalized dead scoring thresholds to match live behavior (warm=31, hot=75)');
  }

  // ── One-time backfill: retire the location-request hot override ─────────
  // classifyLead() used to grant 'hot' to any lead with total_score>=40 who
  // had requested a branch location — mixing a 40-point window-shopper with
  // a genuinely 75+ engaged lead under the same label (measured ~1.2% real
  // conversion for the inflated bucket). The override is now removed from
  // scoring.js, but lead_class only updates when a NEW event arrives — a
  // stored 'hot' row doesn't fix itself. Backfill once so this ships
  // corrected immediately rather than gradually as leads happen to re-engage.
  const scoringV3 = db.prepare(`SELECT value FROM settings WHERE key = 'scoring_settings_v3'`).get();
  if (!scoringV3) {
    const hotRow  = db.prepare(`SELECT value FROM settings WHERE key = 'scoring_hot_threshold'`).get();
    const warmRow = db.prepare(`SELECT value FROM settings WHERE key = 'scoring_warm_threshold'`).get();
    const thresholds = {
      hot:  parseInt(hotRow?.value, 10)  || 75,
      warm: parseInt(warmRow?.value, 10) || 31,
    };
    const candidates = db.prepare(`
      SELECT user_id, total_score, visit_confirmed FROM lead_profiles WHERE lead_class = 'hot'
    `).all();
    const updateClass = db.prepare(`UPDATE lead_profiles SET lead_class = ? WHERE user_id = ?`);
    let demoted = 0;
    for (const row of candidates) {
      const newClass = classifyLead(row.total_score, row.visit_confirmed === 1, 'hot', thresholds);
      if (newClass !== 'hot') { updateClass.run(newClass, row.user_id); demoted++; }
    }
    db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('scoring_settings_v3', '1', datetime('now'))`).run();
    console.log(`✅ Migration: reclassified ${demoted} lead(s) previously marked hot only via the retired location-request override`);
  }

  // 2026-12-05 — «ربط تلقائي بالتخمين» (owner chose it with the bot question):
  // a NEW walk-in who told reception he came from Facebook / Instagram, on a
  // day exactly ONE chat customer said he comes to this branch today, is
  // linked to that chat — for Meta's Purchase «from the conversation» ONLY
  // (the wife chats, the husband walks in with his own number). Never shown
  // to staff, never merges profiles. One link per walk-in; a chat customer is
  // linked once a day at most.
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_chat_links (
      walkin_user_id TEXT PRIMARY KEY,
      chat_user_id   TEXT NOT NULL,
      branch         TEXT NOT NULL,
      visit_day      TEXT NOT NULL,
      created_at     DATETIME NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_meta_chat_links_chat ON meta_chat_links(chat_user_id, visit_day);
  `);

  console.log('✅ Database initialized at:', dbPath);
  if (DB_PERSISTENT) {
    console.log('💾 Storage: PERSISTENT — data survives redeploys ✅');
  } else {
    console.warn('⚠️  Storage: EPHEMERAL — data is WIPED on every redeploy.');
    console.warn('⚠️  Fix (free): Railway → service → Variables/Volumes → add a Volume mounted at /data, then redeploy.');
  }
  return db;
}

// ── The demo sandbox: REMOVED (owner, 2026-11-22) ────────────────────────────
// There used to be a second DB (grand_furniture_demo.db): «وضع التدريب», a
// clone of production for demo_* training accounts, routed per request by a
// signed ctx 'demo' claim. It was a copy of every live customer and phone
// behind a second set of logins, and the phase 0 reviews kept finding ways
// across it (cloned live accounts, live-key demo tokens, re-clones by a
// sandbox admin). The owner approved removing it on 2026-11-22. Now:
//   • a demo_ login is 401 and a ctx 'demo' token is never accepted
//     (middleware/auth.js), so no request runs in the demo context;
//   • the file (+ -wal / -shm / -journal) is deleted at boot if present
//     (removeDemoDbAtBoot) and never copied by services/backup.js;
//   • getDemoDb() throws instead of making a file — any code path left that
//     still asks for the sandbox fails closed;
//   • the isDemoContext() guards stay (outbound, CAPI, settings): harmless.
// Webhooks / background jobs / startup have no context and hit production.
const { AsyncLocalStorage } = require('async_hooks');
const dbContext = new AsyncLocalStorage();

const DEMO_DB_PATH = path.join(path.dirname(DB_PATH), 'grand_furniture_demo.db');
const DEMO_DB_FILES = ['', '-wal', '-shm', '-journal'].map(x => DEMO_DB_PATH + x);

let liveDbInstance = null;

function getLiveDb() {
  if (!liveDbInstance) liveDbInstance = initializeDatabase(DB_PATH);
  return liveDbInstance;
}

function getDemoDb() {
  throw new Error('demo_sandbox_removed');
}

// Deletes the old sandbox's files. → how many were removed. Never throws.
function wipeDemoDb() {
  closeReadonlyDb('demo');
  let n = 0;
  for (const f of DEMO_DB_FILES) {
    try { if (fs.existsSync(f)) { fs.rmSync(f); n++; } }
    catch (_) { /* best-effort */ }
  }
  return n;
}
// Boot: the sandbox's file (a clone of production) is deleted if present.
function removeDemoDbAtBoot() { return wipeDemoDb() > 0; }

// getDb() — argument-free. Reads the per-request context set by requireAuth.
function getDb() {
  const store = dbContext.getStore();
  return store && store.demo ? getDemoDb() : getLiveDb();   // demo: throws (removed)
}

// Runs `fn` (the rest of a request) inside a live/demo DB context.
function runWithDbContext(isDemo, fn) {
  return dbContext.run({ demo: !!isDemo }, fn);
}

// True inside a demo_ session's request (and anything it started: promises,
// timers and fire-and-forget sends keep the context). The outbound guard
// (services/outbound.js) keys on it.
function isDemoContext() {
  const store = dbContext.getStore();
  return !!(store && store.demo);
}
function getDbContextName() { return isDemoContext() ? 'demo' : 'live'; }

// ── Read-only connections for the SQL readers (phase 0) ──────────────────────
// The MCP run_select_sql and the admin AI chat run model-written SELECTs on a
// connection opened readonly + query_only, separate from the app's handle, so
// even a statement that slipped past the guard cannot write. One per context.
const readonlyDbs = { live: null, demo: null };
function getReadonlyDb() {
  const name = getDbContextName();
  if (readonlyDbs[name]) return readonlyDbs[name];
  // Make sure the file exists and is migrated (the app's handle does that).
  if (name === 'demo') getDemoDb(); else getLiveDb();   // demo: throws (removed)
  const ro = new Database(name === 'demo' ? DEMO_DB_PATH : DB_PATH, { readonly: true, fileMustExist: true });
  ro.pragma('query_only = ON');
  ro.pragma('busy_timeout = 3000');
  readonlyDbs[name] = ro;
  return ro;
}
function closeReadonlyDb(name) {
  if (readonlyDbs[name]) { try { readonlyDbs[name].close(); } catch (_) {} readonlyDbs[name] = null; }
}

module.exports = {
  getDb, getLiveDb, getDemoDb, runWithDbContext,
  wipeDemoDb, removeDemoDbAtBoot, DEMO_DB_PATH, DEMO_DB_FILES,
  DB_PATH, isDemoContext, getDbContextName, getReadonlyDb,
};
