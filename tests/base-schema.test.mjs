import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureBaseSchema, ensureInfluencerSearchSchema } from '../data-access/base-schema.mjs';

test('base schema initializes an empty database and preserves existing influencer rows', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(`
      CREATE TABLE influencers (
        id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        phone_key TEXT UNIQUE
      );
      INSERT INTO influencers (id, record_json, phone_key)
      VALUES ('synthetic-id', '{"Name":"Synthetic Creator"}', 'synthetic-phone-key');
    `);

    ensureBaseSchema(database);
    ensureInfluencerSearchSchema(database);

    assert.equal(database.prepare('SELECT record_json FROM influencers WHERE id = ?')
      .get('synthetic-id').record_json, '{"Name":"Synthetic Creator"}');
    assert.ok(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'campaigns'").get());
    assert.ok(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'influencer_accounts'").get());
    assert.equal(database.prepare('SELECT influencer_id FROM influencer_search').get().influencer_id, 'synthetic-id');
  } finally {
    database.close();
  }
});
