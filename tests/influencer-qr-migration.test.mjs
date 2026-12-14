import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { openSQLiteDatabase } from '../data-access/sqlite.mjs';
import { applyInfluencerQrMigration } from '../data-access/influencer-qr-migration.mjs';
import { assertSafeDbPath } from './db-guard.mjs';

test('permanent influencer QR migration is backed up and additive', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fikratak-influencer-qr-'));
  const databasePath = join(directory, 'synthetic.sqlite');
  const backupDir = join(directory, 'backups');
  assertSafeDbPath(databasePath, 'synthetic database');
  const database = openSQLiteDatabase(databasePath);
  try {
    database.exec(`CREATE TABLE influencers (
      id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      archived_at TEXT
    ); INSERT INTO influencers (id, record_json) VALUES ('synthetic-influencer', '{}');`);
    const before = database.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name);
    const result = await applyInfluencerQrMigration(database, { backupDir });
    assert.equal(result.applied, true);
    assert.match(result.backupPath, /fikratak-pre-influencer-qr-/);
    const backup = openSQLiteDatabase(result.backupPath, { readOnly: true });
    try {
      assert.deepEqual(
        backup.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name),
        before
      );
      assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, 1);
      assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    } finally {
      backup.close();
    }
    const after = database.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name);
    assert.ok(before.every((column) => after.includes(column)));
    assert.ok(['qr_token_hash', 'qr_link_ciphertext', 'qr_enabled', 'qr_issued_at', 'qr_id', 'qr_url'].every((column) => after.includes(column)));
    assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(await applyInfluencerQrMigration(database, { backupDir }), {
      applied: false, version: 3, backupPath: ''
    });
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('management UI exposes permanent QR controls and all three presentation types', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="influencer-qr-dialog"/);
  assert.match(html, /id="reissue-influencer-qr"/);
  assert.match(html, /id="influencer-qr-reissue-password"[^>]+type="password"/);
  assert.match(html, /id="influencer-qr-reissue-form"[^>]+hidden/);
  assert.match(html, /نسخ الرابط/);
  assert.match(html, /نسخ صورة QR/);
  assert.match(html, /تحميل QR/);
  assert.match(html, /مشاركة عبر WhatsApp/);
  assert.match(html, /عميل محتمل/);
  assert.match(html, /عميل زيارات/);
  assert.match(html, /عميل توصيل/);
});
