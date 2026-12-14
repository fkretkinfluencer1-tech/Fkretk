import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { chromium } from 'playwright';
import { applyInfluencerCollaborationMigration } from '../data-access/influencer-collaboration-migration.mjs';
import { openSQLiteDatabase } from '../data-access/sqlite.mjs';
import { assertSafeDbPath } from './db-guard.mjs';

const projectDir = new URL('..', import.meta.url);
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-collaboration-test-'));
const dataDir = join(tempDir, 'data');
const backupDir = join(tempDir, 'backups');
const databasePath = join(dataDir, 'fikratak.sqlite');

function containsPrivateCollaborationData(value) {
  if (value === 'Private synthetic note') return true;
  if (Array.isArray(value)) return value.some(containsPrivateCollaborationData);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    /collaboration|internalNote|legacyMigrated|campaignDeleted|influencer_collaborations/i.test(key)
    || containsPrivateCollaborationData(child)
  );
}

await mkdir(dataDir, { recursive: true });
assertSafeDbPath(databasePath, 'test database');

const fixture = new DatabaseSync(databasePath);
fixture.exec('CREATE TABLE influencers (id TEXT PRIMARY KEY, record_json TEXT NOT NULL, phone_key TEXT UNIQUE)');
fixture.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)').run('a'.repeat(32), JSON.stringify({
  Name: 'Synthetic Collaboration Creator', Main_Username: 'synthetic_collab_creator'
}));
fixture.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)').run('b'.repeat(32), JSON.stringify({
  Name: 'Synthetic Second Creator', Main_Username: 'synthetic_second_creator'
}));
fixture.close();

const portProbe = createServer();
await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', resolve);
});
const port = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));

const server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
  cwd: projectDir,
  env: {
    ...process.env,
    PORT: String(port),
    FIKRATAK_DATA_DIR: dataDir,
    FIKRATAK_BACKUP_DIR: backupDir,
    FIKRATAK_LINK_KEY: randomBytes(32).toString('base64url'),
    FIKRATAK_ENABLE_INFLUENCER_COLLABORATION_MIGRATION: '1'
  },
  stdio: ['ignore', 'ignore', 'pipe']
});
let serverErrors = '';
server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });
const baseUrl = `http://127.0.0.1:${port}`;

after(async () => {
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  await rm(tempDir, { recursive: true, force: true });
});

let ready = false;
for (let attempt = 0; attempt < 200 && !ready; attempt += 1) {
  if (server.exitCode !== null) throw new Error(`Test server stopped during startup: ${serverErrors}`);
  try { ready = (await fetch(baseUrl)).status === 200; } catch {}
  if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!ready) throw new Error(`Test server did not start: ${serverErrors}`);

const setup = await fetch(`${baseUrl}/api/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'collaboration-admin', password: 'Collaboration-admin-test-2026!' })
});
assert.equal(setup.status, 201);
let adminCookie = setup.headers.get('set-cookie')?.split(';')[0];

async function call(path, { cookie = adminCookie, ...options } = {}) {
  const headers = new Headers(options.headers || {});
  if (cookie) headers.set('cookie', cookie);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const contentType = response.headers.get('content-type') || '';
  return {
    status: response.status,
    body: contentType.includes('application/json') ? await response.json() : await response.text(),
    response
  };
}

async function login(username, password) {
  const result = await call('/api/login', {
    cookie: '',
    method: 'POST',
    body: { username, password }
  });
  assert.equal(result.status, 200);
  return result.response.headers.get('set-cookie')?.split(';')[0];
}

test('collaboration migration backs up, backfills snapshots, and is idempotent', async (t) => {
  const migrationDir = join(tempDir, 'migration');
  const migrationBackupDir = join(tempDir, 'migration-backups');
  await mkdir(migrationDir, { recursive: true });
  const path = join(migrationDir, 'legacy.sqlite');
  const database = openSQLiteDatabase(path);
  t.after(() => database.close());
  database.exec(`
    CREATE TABLE influencers (id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    CREATE TABLE campaigns (
      id TEXT PRIMARY KEY, campaign_name TEXT NOT NULL, company_name TEXT NOT NULL,
      created_at TEXT NOT NULL, start_date TEXT
    );
    CREATE TABLE campaign_targets (
      campaign_id TEXT NOT NULL, influencer_id TEXT NOT NULL, execution_type TEXT,
      visit_status TEXT, visited_at TEXT
    );
    INSERT INTO influencers VALUES ('creator', '{"Name":"Synthetic Creator"}');
    INSERT INTO campaigns VALUES ('campaign-a', 'Old visit', 'Old client', '2020-01-02T00:00:00.000Z', '2020-02-01');
    INSERT INTO campaigns VALUES ('campaign-b', 'Old UGC', 'Another client', '2020-03-04T00:00:00.000Z', NULL);
    INSERT INTO campaigns VALUES ('campaign-c', 'Undated', 'Unknown client', '2020-05-06T00:00:00.000Z', NULL);
    INSERT INTO campaign_targets VALUES ('campaign-a', 'creator', 'visit', 'completed', NULL);
    INSERT INTO campaign_targets VALUES ('campaign-b', 'creator', 'ugc', 'pending_confirmation', NULL);
    INSERT INTO campaign_targets VALUES ('campaign-c', 'creator', 'visit', 'cancelled', NULL);
  `);
  const originalRecord = database.prepare('SELECT record_json FROM influencers WHERE id = ?').get('creator').record_json;
  const result = await applyInfluencerCollaborationMigration(database, {
    backupDir: migrationBackupDir,
    campaignDates: new Map([
      ['campaign-a', { startDate: '2021-01-02', createdAt: '2021-01-03T00:00:00.000Z' }],
      ['campaign-b', { startDate: '', createdAt: '2022-04-05T00:00:00.000Z' }],
      ['campaign-c', { startDate: '', createdAt: '' }]
    ]),
    now: new Date('2026-03-01T12:00:00.000Z')
  });
  assert.equal(result.applied, true);
  assert.equal(result.migratedCount, 3);
  assert.equal(result.influencerCount, 1);
  assert.equal(result.targetCount, 3);
  assert.equal((await stat(result.backupPath)).isFile(), true);
  const migrationBackup = openSQLiteDatabase(result.backupPath, { readOnly: true });
  try {
    assert.equal(migrationBackup.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(migrationBackup.prepare('SELECT COUNT(*) AS count FROM campaign_targets').get().count, 3);
    assert.equal(migrationBackup.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, 1);
    assert.equal(migrationBackup.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'influencer_collaborations'"
    ).get(), undefined);
  } finally {
    migrationBackup.close();
  }
  assert.equal(database.prepare('SELECT record_json FROM influencers WHERE id = ?').get('creator').record_json, originalRecord);
  const rows = database.prepare(`SELECT campaign_id AS campaignId, added_at AS addedAt,
      added_at_is_approximate AS approximate, legacy_migrated AS migrated,
      participation_type AS participationType, status
    FROM influencer_collaborations ORDER BY campaign_id`).all();
  assert.deepEqual(rows.map((row) => [row.addedAt, row.approximate, row.migrated, row.participationType, row.status]), [
    ['2021-01-02', 1, 1, 'visit', 'visit_confirmed'],
    ['2022-04-05T00:00:00.000Z', 1, 1, 'other', 'added'],
    [null, 0, 1, 'visit', 'cancelled']
  ]);
  const repeated = await applyInfluencerCollaborationMigration(database, { backupDir: migrationBackupDir });
  assert.equal(repeated.applied, false);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM influencer_collaborations').get().count, 3);
});

test('campaign collaboration history is unique, retained on removal/deletion, and role-protected', async () => {
  const creatorId = 'a'.repeat(32);
  const editorCookie = await (async () => {
    const result = await call('/api/users', {
      method: 'POST',
      body: { username: 'collaboration-editor', password: 'Collaboration-editor-test-2026!', role: 'editor' }
    });
    assert.equal(result.status, 201);
    return login('collaboration-editor', 'Collaboration-editor-test-2026!');
  })();
  const viewerCreate = await call('/api/users', {
    method: 'POST',
    body: { username: 'collaboration-viewer', password: 'Collaboration-viewer-test-2026!', role: 'viewer' }
  });
  assert.equal(viewerCreate.status, 201);
  const viewerCookie = await login('collaboration-viewer', 'Collaboration-viewer-test-2026!');

  const campaign = (await call('/api/campaigns', {
    method: 'POST',
    body: {
      campaignName: 'Synthetic outreach campaign',
      companyName: 'Synthetic client',
      campaignType: 'visit',
      serviceType: 'influencer',
      startDate: '2026-10-11',
      endDate: '2026-10-20',
      targets: [{
        id: creatorId,
        visitDate: '2026-10-14',
        visitTime: '15:30',
        visitStatus: 'pending_confirmation'
      }, {
        id: 'b'.repeat(32),
        visitDate: '2026-10-15',
        visitTime: '15:30',
        visitStatus: 'pending_confirmation'
      }]
    }
  })).body.campaign;
  assert.ok(campaign?.id);

  const profilePath = `/api/influencers/${creatorId}/collaborations`;
  assert.equal((await call(profilePath, { cookie: '' })).status, 401);
  assert.equal((await call(`${profilePath}/${campaign.id}`, {
    cookie: '', method: 'PATCH', body: { internalNote: 'Unauthorized synthetic edit' }
  })).status, 401);
  let history = await call(profilePath);
  assert.equal(history.status, 200);
  assert.equal(history.body.collaborations.length, 1);
  assert.equal(history.body.collaborations[0].participationType, 'visit');
  assert.equal(history.body.collaborations[0].status, 'added');
  const collaborationId = history.body.collaborations[0].campaignId;
  const editPath = `${profilePath}/${collaborationId}`;
  assert.equal((await call(editPath, {
    cookie: viewerCookie, method: 'PATCH', body: { participationType: 'ugc' }
  })).status, 403);
  assert.equal((await call(editPath, {
    cookie: editorCookie, method: 'PATCH', body: { participationType: 'ugc', internalNote: 'Private synthetic note' }
  })).status, 200);
  history = await call(profilePath, { cookie: viewerCookie });
  assert.equal(history.status, 200);
  assert.equal(history.body.collaborations[0].participationType, 'ugc');
  assert.equal(history.body.collaborations[0].internalNote, 'Private synthetic note');

  const summary = await call('/api/influencers?scope=campaign&pageSize=50');
  assert.equal(summary.body.collaborationsEnabled, true);
  const candidate = summary.body.rows.find((row) => row.id === creatorId);
  assert.equal(candidate.collaborationSummary.campaignCount, 1);
  assert.equal(candidate.collaborationSummary.lastCampaignName, 'Synthetic outreach campaign');

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(baseUrl);
    await page.locator('#login-username').fill('collaboration-admin');
    await page.locator('#login-password').fill('Collaboration-admin-test-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.locator('#campaigns-tab').waitFor({ state: 'visible' });
    await page.locator('#campaigns-tab').click();
    await page.locator('.collaboration-candidate-summary').first().waitFor();
    const candidateSummary = await page.locator('#campaign-targets').innerText();
    assert.match(candidateSummary, /سبق التعاون/);
    await page.locator('#database-tab').click();
    await page.waitForFunction(() => document.querySelector('#database-tab').getAttribute('aria-selected') === 'true');
    await page.waitForFunction(() => !document.querySelector('#database-section').hidden);
    const databaseApi = await page.evaluate(async () => {
      const response = await fetch('/api/influencers');
      return response.json();
    });
    assert.equal(databaseApi.collaborationsEnabled, true);
    await page.locator('#influencer-rows tr').first().waitFor();
    assert.equal(await page.locator('#previous-collaboration-filter').evaluate((element) => element.hidden), false);
    await page.locator('.database-filter-panel summary').click();
    await page.locator('#previous-collaboration-filter').waitFor({ state: 'visible' });
    await page.locator('#previous-collaboration-filter').selectOption('yes');
    await page.locator('.database-filter-panel summary').click();
    const browserHistory = await page.evaluate(async (id) => {
      const response = await fetch(`/api/influencers/${id}/collaborations`);
      return response.json();
    }, creatorId);
    assert.equal(browserHistory.collaborations[0].internalNote, 'Private synthetic note');
    const historyButton = page.locator(`#influencer-rows [data-action="collaboration-history"][data-id="${creatorId}"]`);
    await historyButton.waitFor();
    await historyButton.click();
    await page.locator('#collaboration-dialog[open]').waitFor();
    assert.equal(await page.locator('#collaboration-rows [data-collaboration-note]').inputValue(), 'Private synthetic note');
    assert.equal(await page.locator('#collaboration-rows [data-collaboration-type]').count(), 1);
    const viewerPage = await browser.newPage();
    viewerPage.setDefaultTimeout(5000);
    await viewerPage.goto(baseUrl);
    await viewerPage.locator('#login-username').fill('collaboration-viewer');
    await viewerPage.locator('#login-password').fill('Collaboration-viewer-test-2026!');
    await viewerPage.locator('#login-form button[type="submit"]').click();
    await viewerPage.locator('#database-tab').click();
    await viewerPage.locator('.database-filter-panel summary').click();
    await viewerPage.locator('#previous-collaboration-filter').waitFor({ state: 'visible' });
    await viewerPage.locator('#previous-collaboration-filter').selectOption('yes');
    await viewerPage.locator('.database-filter-panel summary').click();
    const viewerHistoryButton = viewerPage.locator(`#influencer-rows [data-action="collaboration-history"][data-id="${creatorId}"]`);
    await viewerHistoryButton.waitFor();
    await viewerHistoryButton.click();
    await viewerPage.locator('#collaboration-dialog[open]').waitFor();
    assert.equal(await viewerPage.locator('#collaboration-rows [data-collaboration-type]').count(), 0);
    assert.equal(await viewerPage.locator('#collaboration-rows [data-collaboration-note]').count(), 0);
    assert.match(await viewerPage.locator('#collaboration-rows').innerText(), /Private synthetic note/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
  }

  const duplicateUpdate = await call(`/api/campaigns/${campaign.id}`, {
    method: 'PATCH',
    body: {
      campaignName: campaign.campaignName,
      companyName: campaign.companyName,
      campaignType: 'visit',
      serviceType: 'influencer',
      startDate: '2026-10-11',
      endDate: '2026-10-20',
      targets: [{
        id: creatorId,
        visitDate: '2026-10-14',
        visitTime: '15:30',
        visitStatus: 'pending_confirmation'
      }, {
        id: 'b'.repeat(32),
        visitDate: '2026-10-15',
        visitTime: '15:30',
        visitStatus: 'pending_confirmation'
      }]
    }
  });
  assert.equal(duplicateUpdate.status, 200);
  assert.equal((await call(profilePath)).body.collaborations.length, 1);

  const legacyAccount = await call('/api/client-accounts', { method: 'POST', body: {
    username: 'collaboration-client', clientName: 'Legacy', companyName: 'Legacy',
    password: 'Collaboration-client-test-2026!'
  }});
  assert.equal(legacyAccount.status, 410);
  const publicPortal = await call('/api/client-portal/campaigns', { cookie: '' });
  assert.equal(publicPortal.status, 410);

  const completed = await call(`/api/campaigns/${campaign.id}/targets/${creatorId}`, {
    method: 'PATCH', body: { visitStatus: 'completed' }
  });
  assert.equal(completed.status, 200);
  assert.equal((await call(profilePath)).body.collaborations[0].status, 'visit_confirmed');

  const removed = await call(`/api/campaigns/${campaign.id}`, {
    method: 'PATCH',
    body: {
      campaignName: campaign.campaignName,
      companyName: campaign.companyName,
      campaignType: 'visit',
      serviceType: 'influencer',
      startDate: '2026-10-11',
      endDate: '2026-10-20',
      targets: [{
        id: 'b'.repeat(32),
        visitDate: '2026-10-15',
        visitTime: '15:30',
        visitStatus: 'pending_confirmation'
      }]
    }
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await call(profilePath)).body.collaborations[0].status, 'removed');
  assert.equal((await call('/api/influencers?previousCollaboration=yes')).body.total, 1);
  assert.equal((await call('/api/influencers?previousCollaboration=no')).body.total, 1);

  const deletedCampaign = (await call('/api/campaigns', {
    method: 'POST',
    body: {
      campaignName: 'Campaign deletion snapshot',
      companyName: 'Snapshot client',
      campaignType: 'delivery',
      serviceType: 'ugc',
      startDate: '2026-10-11',
      endDate: '2026-10-20',
      targets: [{ id: creatorId, recipientName: 'Synthetic Recipient', recipientPhone: '0000000000' }]
    }
  })).body.campaign;
  assert.ok(deletedCampaign?.id);
  assert.equal((await call(`/api/campaigns/${deletedCampaign.id}`, { method: 'DELETE' })).status, 200);
  const deletedHistory = await call(profilePath);
  const snapshot = deletedHistory.body.collaborations.find((entry) => entry.campaignId === deletedCampaign.id);
  assert.equal(snapshot.campaignName, 'Campaign deletion snapshot');
  assert.equal(snapshot.clientName, 'Snapshot client');
  assert.equal(snapshot.participationType, 'other');
  assert.equal(snapshot.campaignDeleted, true);

  const campaignList = await call('/api/campaigns');
  assert.equal(JSON.stringify(campaignList.body).includes('Private synthetic note'), false);
  assert.equal(JSON.stringify(campaignList.body).includes('collaborations'), false);
});
