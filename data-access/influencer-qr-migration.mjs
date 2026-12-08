import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openSQLiteDatabase } from './sqlite.mjs';

export const influencerQrSchemaVersion = 3;

function migrationBackupName(now = new Date()) {
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `fikratak-pre-influencer-qr-${timestamp}-${randomBytes(4).toString('hex')}.sqlite`;
}

async function createVerifiedBackup(database, backupDir, now) {
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  const name = migrationBackupName(now);
  const destination = resolve(backupDir, name);
  const temporary = resolve(backupDir, `.${name}.${process.pid}.tmp`);
  try {
    await database.backup(temporary);
    await chmod(temporary, 0o600);
    const snapshot = openSQLiteDatabase(temporary, { readOnly: true });
    try {
      if (snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
        throw new Error('فشل التحقق من نسخة ما قبل ترحيل رمز المؤثر.');
      }
    } finally {
      snapshot.close();
    }
    await rename(temporary, destination);
    return destination;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function applyInfluencerQrMigration(database, { backupDir, now = new Date() }) {
  if (!backupDir) throw new Error('يلزم تحديد مجلد النسخ الاحتياطي قبل ترحيل رموز المؤثرين.');
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'influencers'").get()) {
    throw new Error('لا يوجد جدول influencers؛ أوقف الترحيل قبل أي تغيير.');
  }
  const columns = new Set(database.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name));
  if (columns.has('qr_token_hash') && columns.has('qr_link_ciphertext')
    && columns.has('qr_id') && columns.has('qr_url')) {
    return { applied: false, version: influencerQrSchemaVersion, backupPath: '' };
  }
  const backupPath = await createVerifiedBackup(database, backupDir, now);
  try {
    database.exec('BEGIN IMMEDIATE');
    if (!columns.has('qr_token_hash')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_token_hash TEXT');
    }
    if (!columns.has('qr_link_ciphertext')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_link_ciphertext TEXT');
    }
    if (!columns.has('qr_enabled')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_enabled INTEGER NOT NULL DEFAULT 1');
    }
    if (!columns.has('qr_issued_at')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_issued_at TEXT');
    }
    if (!columns.has('qr_id')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_id TEXT');
    }
    if (!columns.has('qr_url')) {
      database.exec('ALTER TABLE influencers ADD COLUMN qr_url TEXT');
    }
    database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_influencers_qr_token_hash
      ON influencers(qr_token_hash) WHERE qr_token_hash IS NOT NULL`);
    database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_influencers_qr_id
      ON influencers(qr_id) WHERE qr_id IS NOT NULL`);
    database.exec(`CREATE TABLE IF NOT EXISTS influencer_qr_scan_attempts (
      id TEXT PRIMARY KEY,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      visit_id TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('confirmed','invalid','cancelled','already_confirmed','no_visit','rate_limited')),
      reason TEXT NOT NULL DEFAULT '',
      attempted_at TEXT NOT NULL,
      device_type TEXT NOT NULL DEFAULT 'unknown',
      latitude REAL,
      longitude REAL,
      accuracy REAL
    )`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_influencer_qr_attempts_influencer ON influencer_qr_scan_attempts(influencer_id, attempted_at DESC)');
    database.exec('COMMIT');
    return { applied: true, version: influencerQrSchemaVersion, backupPath };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw new Error(`فشل ترحيل رموز المؤثرين؛ النسخة الاحتياطية محفوظة في ${backupPath}. ${error.message}`, { cause: error });
  }
}
