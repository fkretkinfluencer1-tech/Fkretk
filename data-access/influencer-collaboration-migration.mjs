import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openSQLiteDatabase } from './sqlite.mjs';

export const influencerCollaborationSchemaVersion = 2;

function migrationBackupName(now = new Date()) {
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `fikratak-pre-collaborations-${timestamp}-${randomBytes(4).toString('hex')}.sqlite`;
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
        throw new Error('فشل التحقق من نسخة ما قبل ترحيل سجل التعاون.');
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

function tableExists(database, name) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(database, table) {
  return new Set(database.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((column) => column.name));
}

function legacyCampaignDate(campaignDates, row) {
  const snapshot = campaignDates instanceof Map
    ? campaignDates.get(row.campaignId)
    : campaignDates?.[row.campaignId];
  const startDate = String(snapshot ? snapshot.startDate || '' : row.startDate || '').trim();
  const createdAt = String(snapshot ? snapshot.createdAt || '' : row.campaignCreatedAt || '').trim();
  return startDate || createdAt || null;
}

function legacyVisitStatus(row) {
  if (row.executionType !== 'visit') return 'added';
  if (row.visitStatus === 'cancelled') return 'cancelled';
  if (row.visitStatus === 'not_done') return 'not_done';
  if (row.visitStatus === 'completed' || row.visitedAt || row.hasVisitCheckin) return 'visit_confirmed';
  return 'added';
}

export async function applyInfluencerCollaborationMigration(database, {
  backupDir,
  campaignDates = new Map(),
  now = new Date()
}) {
  const version = Number(database.prepare('PRAGMA user_version').get().user_version);
  const hasLedger = tableExists(database, 'influencer_collaborations');
  if (version === influencerCollaborationSchemaVersion) {
    if (!hasLedger) throw new Error('إصدار سجل التعاون مسجل لكن جدوله غير موجود؛ أوقف التشغيل وراجع النسخة الاحتياطية.');
    return { applied: false, version, backupPath: '' };
  }
  if (version > influencerCollaborationSchemaVersion) {
    throw new Error(`قاعدة البيانات تستخدم مخططًا أحدث (${version}) من إصدار سجل التعاون المدعوم.`);
  }
  if (hasLedger) throw new Error('جدول سجل التعاون موجود مع رقم مخطط غير متوقع؛ أوقف الترحيل للمراجعة.');
  for (const table of ['influencers', 'campaigns', 'campaign_targets']) {
    if (!tableExists(database, table)) throw new Error(`لا يوجد جدول ${table}؛ أوقف الترحيل قبل أي تغيير.`);
  }
  if (!backupDir) throw new Error('يلزم تحديد مجلد النسخ الاحتياطي قبل ترحيل سجل التعاون.');

  const campaignColumns = tableColumns(database, 'campaigns');
  const targetColumns = tableColumns(database, 'campaign_targets');
  for (const column of ['id', 'campaign_name', 'company_name', 'created_at']) {
    if (!campaignColumns.has(column)) throw new Error(`عمود الحملات المطلوب ${column} غير موجود؛ أوقف الترحيل.`);
  }
  for (const column of ['campaign_id', 'influencer_id']) {
    if (!targetColumns.has(column)) throw new Error(`عمود أعضاء الحملات المطلوب ${column} غير موجود؛ أوقف الترحيل.`);
  }

  const beforeTargets = Number(database.prepare('SELECT COUNT(*) AS count FROM campaign_targets').get().count);
  const beforeInfluencers = Number(database.prepare('SELECT COUNT(*) AS count FROM influencers').get().count);
  const backupPath = await createVerifiedBackup(database, backupDir, now);
  try {
    database.exec('BEGIN IMMEDIATE');
    database.exec(`
      CREATE TABLE influencer_collaborations (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        campaign_name TEXT NOT NULL,
        client_name TEXT NOT NULL,
        added_at TEXT,
        added_at_is_approximate INTEGER NOT NULL DEFAULT 0 CHECK (added_at_is_approximate IN (0, 1)),
        legacy_migrated INTEGER NOT NULL DEFAULT 0 CHECK (legacy_migrated IN (0, 1)),
        participation_type TEXT NOT NULL CHECK (participation_type IN ('visit', 'ugc', 'coverage', 'other')),
        status TEXT NOT NULL CHECK (status IN ('added', 'visit_confirmed', 'not_done', 'cancelled', 'removed')),
        internal_note TEXT NOT NULL DEFAULT '',
        removed_at TEXT,
        campaign_deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (campaign_id, influencer_id)
      );
      CREATE INDEX idx_influencer_collaborations_profile
        ON influencer_collaborations(influencer_id, added_at DESC, campaign_name COLLATE NOCASE);
      CREATE INDEX idx_influencer_collaborations_campaign
        ON influencer_collaborations(campaign_id, influencer_id);
    `);

    const startDateSql = campaignColumns.has('start_date') ? 'c.start_date' : 'NULL';
    const executionTypeSql = targetColumns.has('execution_type') ? "COALESCE(t.execution_type, 'visit')" : "'visit'";
    const visitStatusSql = targetColumns.has('visit_status') ? "COALESCE(t.visit_status, 'pending_confirmation')" : "'pending_confirmation'";
    const visitedAtSql = targetColumns.has('visited_at') ? 't.visited_at' : 'NULL';
    const hasCheckinHistory = tableExists(database, 'campaign_checkin_history');
    const checkinSql = hasCheckinHistory
      ? `EXISTS (SELECT 1 FROM campaign_checkin_history h
          WHERE h.campaign_id = t.campaign_id AND h.influencer_id = t.influencer_id AND h.action_type = 'visit')`
      : '0';
    const rows = database.prepare(`SELECT c.id AS campaignId, t.influencer_id AS influencerId,
        c.campaign_name AS campaignName, c.company_name AS clientName, ${startDateSql} AS startDate,
        c.created_at AS campaignCreatedAt, ${executionTypeSql} AS executionType,
        ${visitStatusSql} AS visitStatus, ${visitedAtSql} AS visitedAt, ${checkinSql} AS hasVisitCheckin
      FROM campaign_targets t JOIN campaigns c ON c.id = t.campaign_id
      ORDER BY c.id, t.influencer_id`).all();
    const insert = database.prepare(`INSERT INTO influencer_collaborations
      (id, campaign_id, influencer_id, campaign_name, client_name, added_at,
       added_at_is_approximate, legacy_migrated, participation_type, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
    const migratedAt = now.toISOString();
    for (const row of rows) {
      const addedAt = legacyCampaignDate(campaignDates, row);
      insert.run(
        `${row.campaignId}:${row.influencerId}`, row.campaignId, row.influencerId,
        String(row.campaignName || ''), String(row.clientName || ''), addedAt,
        Number(Boolean(addedAt)), row.executionType === 'visit' ? 'visit' : 'other',
        legacyVisitStatus(row), migratedAt, migratedAt
      );
    }
    const afterTargets = Number(database.prepare('SELECT COUNT(*) AS count FROM campaign_targets').get().count);
    const afterInfluencers = Number(database.prepare('SELECT COUNT(*) AS count FROM influencers').get().count);
    if (afterTargets !== beforeTargets || afterInfluencers !== beforeInfluencers) {
      throw new Error('تغير عدد المؤثرين أو أعضاء الحملات أثناء ترحيل سجل التعاون.');
    }
    database.exec(`PRAGMA user_version = ${influencerCollaborationSchemaVersion}`);
    database.exec('COMMIT');
    return {
      applied: true,
      version: influencerCollaborationSchemaVersion,
      backupPath,
      migratedCount: rows.length,
      influencerCount: afterInfluencers,
      targetCount: afterTargets
    };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw new Error(`فشل ترحيل سجل التعاون؛ النسخة الاحتياطية محفوظة في ${backupPath}. ${error.message}`, { cause: error });
  }
}
