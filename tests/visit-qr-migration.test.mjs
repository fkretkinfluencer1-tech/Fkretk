import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSQLiteDatabase } from '../data-access/sqlite.mjs';
import { applyVisitQrMigration, visitQrSchemaVersion } from '../data-access/visit-qr-migration.mjs';
import { assertSafeDbPath } from './db-guard.mjs';

test('visit QR migration backs up first, is additive, and runs once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fikratak-visit-qr-migration-'));
  const databasePath = join(directory, 'synthetic.sqlite');
  const backupDir = join(directory, 'backups');
  assertSafeDbPath(databasePath, 'synthetic database');
  const database = openSQLiteDatabase(databasePath);
  try {
    database.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE public_visit_schedules (id TEXT PRIMARY KEY);
      CREATE TABLE public_visits (
        id TEXT PRIMARY KEY, visit_date TEXT, start_time TEXT, end_time TEXT,
        status_override TEXT, status_override_updated_at TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO public_visits (id, visit_date, start_time, created_at)
        VALUES ('synthetic-visit', '2026-12-03', '10:00', '2026-12-01T10:00:00.000Z');
    `);
    const beforeColumns = database.prepare('PRAGMA table_info(public_visits)').all().map((column) => column.name);
    const result = await applyVisitQrMigration(database, { backupDir, now: new Date('2026-12-03T08:00:00Z') });
    assert.equal(result.applied, true);
    assert.equal(result.version, visitQrSchemaVersion);
    assert.match(result.backupPath, /fikratak-pre-visit-qr-/);
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, visitQrSchemaVersion);
    const visit = database.prepare(`SELECT id, visit_date, start_time, branch_name, internal_notes,
      qr_enabled FROM public_visits WHERE id = 'synthetic-visit'`).get();
    assert.deepEqual({ ...visit }, {
      id: 'synthetic-visit', visit_date: '2026-12-03', start_time: '10:00',
      branch_name: '', internal_notes: '', qr_enabled: 1
    });
    const afterColumns = database.prepare('PRAGMA table_info(public_visits)').all().map((column) => column.name);
    assert.ok(beforeColumns.every((column) => afterColumns.includes(column)));
    assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);

    const backup = openSQLiteDatabase(result.backupPath, { readOnly: true });
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 0);
      assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM public_visits').get().count, 1);
      assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.deepEqual(
        backup.prepare('PRAGMA table_info(public_visits)').all().map((column) => column.name),
        beforeColumns
      );
    } finally {
      backup.close();
    }

    const backupsBefore = await readdir(backupDir);
    assert.deepEqual(await applyVisitQrMigration(database, { backupDir }), {
      applied: false, version: visitQrSchemaVersion, backupPath: ''
    });
    assert.deepEqual(await readdir(backupDir), backupsBefore);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('visit QR migration does not run when pre-migration backup cannot be created', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fikratak-visit-qr-no-backup-'));
  const databasePath = join(directory, 'synthetic.sqlite');
  const backupPath = join(directory, 'not-a-directory');
  assertSafeDbPath(databasePath, 'synthetic database');
  const database = openSQLiteDatabase(databasePath);
  try {
    database.exec(`CREATE TABLE users (id TEXT PRIMARY KEY);`);
    database.exec(`CREATE TABLE public_visit_schedules (id TEXT PRIMARY KEY);`);
    database.exec(`CREATE TABLE public_visits (id TEXT PRIMARY KEY);`);
    database.exec(`CREATE TABLE blocker (value TEXT NOT NULL);`);
    const blocker = openSQLiteDatabase(backupPath);
    blocker.close();
    await assert.rejects(applyVisitQrMigration(database, { backupDir: backupPath }));
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 0);
    assert.deepEqual(database.prepare('PRAGMA table_info(public_visits)').all().map((column) => column.name), ['id']);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
