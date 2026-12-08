import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openSQLiteDatabase } from './sqlite.mjs';

export const visitQrSchemaVersion = 1;

function migrationBackupName(now = new Date()) {
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `fikratak-pre-visit-qr-${timestamp}-${randomBytes(4).toString('hex')}.sqlite`;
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
        throw new Error('فشل التحقق من نسخة ما قبل ترحيل QR.');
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

export async function applyVisitQrMigration(database, { backupDir, now = new Date() }) {
  const version = Number(database.prepare('PRAGMA user_version').get().user_version);
  if (version === visitQrSchemaVersion) return { applied: false, version, backupPath: '' };
  if (version > visitQrSchemaVersion) {
    throw new Error(`قاعدة البيانات تستخدم مخططًا أحدث (${version}) من إصدار QR المدعوم.`);
  }
  for (const table of ['users', 'public_visit_schedules', 'public_visits']) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      throw new Error(`لا يوجد جدول ${table}؛ أوقف الترحيل قبل أي تغيير.`);
    }
  }
  if (!backupDir) throw new Error('يلزم تحديد مجلد النسخ الاحتياطي قبل ترحيل QR.');

  const backupPath = await createVerifiedBackup(database, backupDir, now);
  try {
    database.exec('BEGIN IMMEDIATE');
    database.exec(`
      ALTER TABLE public_visits ADD COLUMN qr_token_hash TEXT;
      ALTER TABLE public_visits ADD COLUMN qr_link_ciphertext TEXT;
      ALTER TABLE public_visits ADD COLUMN qr_enabled INTEGER NOT NULL DEFAULT 1 CHECK (qr_enabled IN (0,1));
      ALTER TABLE public_visits ADD COLUMN confirmed_at TEXT;
      ALTER TABLE public_visits ADD COLUMN confirmation_source TEXT CHECK (confirmation_source IN ('qr','manual'));
      ALTER TABLE public_visits ADD COLUMN confirmation_actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE public_visits ADD COLUMN confirmation_actor_username TEXT NOT NULL DEFAULT '';
      ALTER TABLE public_visits ADD COLUMN confirmation_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE public_visits ADD COLUMN branch_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE public_visits ADD COLUMN internal_notes TEXT NOT NULL DEFAULT '';
      ALTER TABLE public_visit_schedules ADD COLUMN client_latitude REAL;
      ALTER TABLE public_visit_schedules ADD COLUMN client_longitude REAL;
      CREATE UNIQUE INDEX idx_public_visits_qr_token_hash
        ON public_visits(qr_token_hash) WHERE qr_token_hash IS NOT NULL;
      CREATE TABLE public_visit_scan_attempts (
        id TEXT PRIMARY KEY,
        visit_id TEXT NOT NULL REFERENCES public_visits(id) ON DELETE CASCADE,
        outcome TEXT NOT NULL CHECK (outcome IN ('accepted','already_confirmed','rejected')),
        reason TEXT NOT NULL DEFAULT '',
        attempted_at TEXT NOT NULL,
        latitude REAL,
        longitude REAL,
        accuracy REAL,
        geolocation_at TEXT,
        geolocation_status TEXT NOT NULL DEFAULT 'unavailable'
          CHECK (geolocation_status IN ('available','unavailable')),
        device_type TEXT NOT NULL DEFAULT 'unknown'
      );
      CREATE INDEX idx_public_visit_scan_attempts_visit
        ON public_visit_scan_attempts(visit_id, attempted_at DESC);
      CREATE TABLE public_visit_change_history (
        id TEXT PRIMARY KEY,
        visit_id TEXT NOT NULL REFERENCES public_visits(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK (event_type IN
          ('appointment_updated','status_updated','manual_confirm','qr_confirm','qr_reissued','qr_disabled')),
        old_date TEXT,
        old_start_time TEXT,
        old_end_time TEXT,
        new_date TEXT,
        new_start_time TEXT,
        new_end_time TEXT,
        old_status TEXT,
        new_status TEXT,
        reason TEXT NOT NULL DEFAULT '',
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_username TEXT NOT NULL,
        event_at TEXT NOT NULL
      );
      CREATE INDEX idx_public_visit_change_history_visit
        ON public_visit_change_history(visit_id, event_at DESC);
      UPDATE public_visits SET
        confirmed_at = status_override_updated_at,
        confirmation_source = 'manual'
        WHERE status_override = 'completed' AND status_override_updated_at IS NOT NULL;
      PRAGMA user_version = 1;
    `);
    database.exec('COMMIT');
    return { applied: true, version: visitQrSchemaVersion, backupPath };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw new Error(`فشل ترحيل QR؛ النسخة الاحتياطية محفوظة في ${backupPath}. ${error.message}`, { cause: error });
  }
}
