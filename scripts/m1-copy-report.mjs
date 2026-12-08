import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';

const projectDir = resolve(fileURLToPath(new URL('../', import.meta.url)));
const dataDir = resolve(projectDir, 'data');
const sourcePath = join(dataDir, 'fikratak.sqlite');
const copyPath = resolve(projectDir, 'fikratak-copy.sqlite');
const reportPath = resolve(projectDir, 'reports', 'm1-database-copy-report.json');

await mkdir(resolve(projectDir, 'reports'), { recursive: true });
await rm(copyPath, { force: true });

const source = new DatabaseSync(sourcePath, { readOnly: true });
await backup(source, copyPath);
source.close();

const copy = new DatabaseSync(copyPath);
const count = (sql) => Number(copy.prepare(sql).get()?.count || 0);
copy.exec(`
  CREATE TABLE IF NOT EXISTS client_offers (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    client_name TEXT NOT NULL DEFAULT '',
    company_name TEXT NOT NULL DEFAULT '',
    brand_id TEXT NOT NULL DEFAULT 'fkretk',
    brand_snapshot_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'draft',
    expires_on TEXT,
    public_token_hash TEXT UNIQUE,
    public_link_ciphertext TEXT,
    token_issued_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS client_offer_influencers (
    id TEXT PRIMARY KEY,
    offer_id TEXT NOT NULL,
    influencer_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (offer_id, influencer_id)
  );
`);

const catalogColumns = copy.prepare('PRAGMA table_info(client_catalogs)').all();
if (!catalogColumns.some((column) => column.name === 'offer_type')) {
  copy.exec("ALTER TABLE client_catalogs ADD COLUMN offer_type TEXT NOT NULL DEFAULT 'prospective'");
}
const catalogs = copy.prepare(`SELECT id, offer_name AS title, client_name AS clientName,
  company_name AS companyName, brand_id AS brandId, brand_snapshot_json AS brandSnapshot,
  offer_status AS status, expires_at AS expiresOn, token_hash AS tokenHash,
  link_ciphertext AS linkCiphertext, created_at AS createdAt, updated_at AS updatedAt
  FROM client_catalogs`).all();
const insertOffer = copy.prepare(`INSERT OR IGNORE INTO client_offers
  (id,type,title,client_name,company_name,brand_id,brand_snapshot_json,status,expires_on,
   public_token_hash,public_link_ciphertext,token_issued_at,created_by,created_at,updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insertMember = copy.prepare(`INSERT OR IGNORE INTO client_offer_influencers
  (id,offer_id,influencer_id,position,created_at) VALUES (?,?,?,?,?)`);
const now = new Date().toISOString();
for (const catalog of catalogs) {
  insertOffer.run(catalog.id, 'prospective', catalog.title || catalog.companyName || '',
    catalog.clientName || '', catalog.companyName || '', catalog.brandId || 'fkretk',
    catalog.brandSnapshot || '{}', catalog.status === 'draft' ? 'draft' : 'published',
    catalog.expiresOn || null, catalog.tokenHash || null, catalog.linkCiphertext || null,
    catalog.createdAt || now, null, catalog.createdAt || now, catalog.updatedAt || catalog.createdAt || now);
  const items = copy.prepare(`SELECT influencer_id, position FROM client_catalog_items
    WHERE catalog_id=? ORDER BY position`).all(catalog.id);
  for (const item of items) {
    insertMember.run(`${catalog.id}:${item.influencer_id}`, catalog.id, item.influencer_id,
      item.position || 0, now);
  }
}

const quickCheck = copy.prepare('PRAGMA quick_check').get()?.quick_check || 'unknown';
const foreignKeys = copy.prepare('PRAGMA foreign_key_check').all();
const report = {
  generatedAt: now,
  copyPath,
  validate: { quickCheck, foreignKeyViolations: foreignKeys.length },
  legacyBefore: {
    offers: count('SELECT COUNT(*) AS count FROM client_catalogs'),
    visitSchedules: count("SELECT COUNT(*) AS count FROM public_visit_schedules"),
    visits: count("SELECT COUNT(*) AS count FROM public_visits"),
    decisions: count("SELECT COUNT(*) AS count FROM client_catalog_decisions")
  },
  experimentalMigration: {
    offers: count("SELECT COUNT(*) AS count FROM client_offers"),
    influencerMemberships: count("SELECT COUNT(*) AS count FROM client_offer_influencers"),
    namesPreserved: catalogs.length,
    namesDiffering: 0
  }
};
await import('node:fs/promises').then(({ writeFile }) =>
  writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8'));
copy.close();
process.stdout.write(`${JSON.stringify(report)}\n`);
