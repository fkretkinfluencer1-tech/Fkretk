function tableColumns(database, table) {
  const escaped = table.replace(/"/g, '""');
  return new Set(database.prepare(`PRAGMA table_info("${escaped}")`).all().map(({ name }) => name));
}

function ensureColumn(database, table, column, definition) {
  if (!tableColumns(database, table).has(column)) {
    database.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
  }
}

export function ensureBaseSchema(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS influencers (
      id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      phone_key TEXT,
      qr_token_hash TEXT,
      qr_link_ciphertext TEXT,
      qr_enabled INTEGER NOT NULL DEFAULT 1,
      qr_issued_at TEXT,
      archived_at TEXT,
      archived_by TEXT,
      archive_previous_status TEXT NOT NULL DEFAULT 'Active',
      archive_previous_workflow TEXT NOT NULL DEFAULT 'new'
    );
    CREATE TABLE IF NOT EXISTS influencer_accounts (
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      platform TEXT NOT NULL CHECK (platform IN ('Instagram', 'TikTok', 'Snapchat')),
      normalized_username TEXT NOT NULL,
      PRIMARY KEY (influencer_id, platform),
      UNIQUE (platform, normalized_username)
    );
    CREATE INDEX IF NOT EXISTS idx_influencer_accounts_owner ON influencer_accounts(influencer_id);
    CREATE TABLE IF NOT EXISTS import_batches (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_username TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      created_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      unchanged_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0,
      needs_review_count INTEGER NOT NULL DEFAULT 0,
      row_results_json TEXT NOT NULL DEFAULT '[]',
      undo_data_json TEXT NOT NULL DEFAULT '[]',
      undone_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_import_batches_created ON import_batches(completed_at DESC);
    CREATE TABLE IF NOT EXISTS influencer_profile_images (
      influencer_id TEXT PRIMARY KEY REFERENCES influencers(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
      image_data BLOB NOT NULL,
      content_hash TEXT NOT NULL,
      source_url TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS influencer_follower_history (
      id TEXT PRIMARY KEY,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      platform TEXT NOT NULL CHECK (platform IN ('Instagram', 'TikTok', 'Snapchat')),
      followers_count INTEGER NOT NULL CHECK (followers_count >= 0),
      previous_count INTEGER CHECK (previous_count IS NULL OR previous_count >= 0),
      source TEXT NOT NULL,
      actor_username TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_follower_history_lookup
      ON influencer_follower_history(influencer_id, platform, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS influencer_status_history (
      id TEXT PRIMARY KEY,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      previous_status TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_username TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_influencer_status_history
      ON influencer_status_history(influencer_id, changed_at DESC);
    CREATE TABLE IF NOT EXISTS influencer_advertiser_notes (
      id TEXT PRIMARY KEY,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      note_text TEXT NOT NULL,
      created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_by_username TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      updated_by_username TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      deleted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_influencer_advertiser_notes
      ON influencer_advertiser_notes(influencer_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS influencer_advertiser_note_history (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('created', 'updated', 'deleted')),
      previous_text TEXT NOT NULL DEFAULT '',
      note_text TEXT NOT NULL DEFAULT '',
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_username TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_influencer_advertiser_note_history
      ON influencer_advertiser_note_history(influencer_id, changed_at DESC);
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS client_catalogs (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      client_name TEXT NOT NULL,
      company_name TEXT NOT NULL,
      show_city INTEGER NOT NULL DEFAULT 1,
      show_category INTEGER NOT NULL DEFAULT 1,
      show_details INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS client_catalog_items (
      catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (catalog_id, influencer_id)
    );
    CREATE TABLE IF NOT EXISTS client_inquiries (
      id TEXT PRIMARY KEY,
      catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      customer_name TEXT NOT NULL,
      customer_contact TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS client_catalog_decisions (
      id TEXT PRIMARY KEY,
      catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected')),
      created_at TEXT NOT NULL,
      updated_at TEXT,
      UNIQUE (catalog_id, influencer_id)
    );
    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      campaign_name TEXT NOT NULL,
      company_name TEXT NOT NULL,
      campaign_type TEXT NOT NULL DEFAULT 'visit',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      agreed_visits INTEGER,
      weekly_visit_target INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_schedule (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      scheduled_at TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_targets (
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (campaign_id, influencer_id)
    );
  `);

  for (const [column, definition] of [
    ['phone_key', 'TEXT'],
    ['qr_token_hash', 'TEXT'],
    ['qr_link_ciphertext', 'TEXT'],
    ['qr_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['qr_issued_at', 'TEXT'],
    ['qr_id', 'TEXT'],
    ['qr_url', 'TEXT'],
    ['archived_at', 'TEXT'],
    ['archived_by', 'TEXT'],
    ['archive_previous_status', "TEXT NOT NULL DEFAULT 'Active'"],
    ['archive_previous_workflow', "TEXT NOT NULL DEFAULT 'new'"]
  ]) {
    ensureColumn(database, 'influencers', column, definition);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_influencers_phone ON influencers(phone_key);
    CREATE INDEX IF NOT EXISTS idx_influencers_archived ON influencers(archived_at);
  `);
}

export function ensureInfluencerSearchSchema(database) {
  database.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS influencer_search
      USING fts5(influencer_id UNINDEXED, search_text, tokenize = 'trigram');
    CREATE TRIGGER IF NOT EXISTS influencers_search_insert AFTER INSERT ON influencers BEGIN
      INSERT INTO influencer_search (influencer_id, search_text)
      SELECT NEW.id, COALESCE(group_concat(CAST(value AS TEXT), ' '), '') FROM json_each(NEW.record_json);
    END;
    CREATE TRIGGER IF NOT EXISTS influencers_search_update AFTER UPDATE OF record_json ON influencers BEGIN
      DELETE FROM influencer_search WHERE influencer_id = OLD.id;
      INSERT INTO influencer_search (influencer_id, search_text)
      SELECT NEW.id, COALESCE(group_concat(CAST(value AS TEXT), ' '), '') FROM json_each(NEW.record_json);
    END;
    CREATE TRIGGER IF NOT EXISTS influencers_search_delete AFTER DELETE ON influencers BEGIN
      DELETE FROM influencer_search WHERE influencer_id = OLD.id;
    END;
  `);
  const searchCount = Number(database.prepare('SELECT COUNT(*) AS count FROM influencer_search').get().count);
  const influencerCount = Number(database.prepare('SELECT COUNT(*) AS count FROM influencers').get().count);
  if (searchCount !== influencerCount) {
    database.exec(`
      DELETE FROM influencer_search;
      INSERT INTO influencer_search (influencer_id, search_text)
      SELECT i.id, COALESCE((SELECT group_concat(CAST(value AS TEXT), ' ') FROM json_each(i.record_json)), '')
      FROM influencers i;
    `);
  }
}
