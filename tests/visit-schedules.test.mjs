import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import jsQR from 'jsqr';
import { chromium, firefox, webkit } from 'playwright';
import { assertSafeDbPath } from './db-guard.mjs';

const projectDir = new URL('..', import.meta.url);
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-visit-schedules-test-'));
const dataDir = join(tempDir, 'data');
const databasePath = join(dataDir, 'fikratak.sqlite');
await mkdir(dataDir, { recursive: true });
assertSafeDbPath(databasePath, 'test database');

const fixture = new DatabaseSync(databasePath);
fixture.exec(`
  CREATE TABLE influencers (id TEXT PRIMARY KEY, record_json TEXT NOT NULL, phone_key TEXT UNIQUE);
`);
const addInfluencer = fixture.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)');
addInfluencer.run('a'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Alpha', Main_Username: 'main_alpha', 'Username I': 'ig_alpha',
  'Username T': 'tt_alpha', Username: 'snap_alpha', 'Best Platform': 'Instagram',
  Number: 'synthetic-only'
}));
addInfluencer.run('b'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Beta', Main_Username: 'main_beta', 'Username I': 'shared_handle',
  'Best Platform': 'Instagram'
}));
addInfluencer.run('c'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Gamma', Main_Username: 'main_gamma', 'Username T': 'shared_handle',
  'Best Platform': 'TikTok'
}));
addInfluencer.run('d'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Delta', Main_Username: 'main_delta', 'Username I': 'ig_delta',
  'Best Platform': 'Instagram'
}));
addInfluencer.run('e'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Epsilon', Main_Username: 'main_epsilon', 'Username I': 'ig_epsilon',
  'Best Platform': 'Instagram'
}));
addInfluencer.run('f'.repeat(32), JSON.stringify({
  Name: 'Synthetic Creator Zeta', Main_Username: 'main_zeta', 'Username I': 'ig_zeta',
  'Best Platform': 'Instagram'
}));
fixture.close();

const portProbe = createServer();
await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', resolve);
});
const port = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));

const validKey = randomBytes(32).toString('base64url');
const baseEnv = {
  ...process.env,
  PORT: String(port),
  FIKRATAK_DATA_DIR: dataDir,
  FIKRATAK_BACKUP_DIR: join(tempDir, 'backups'),
  FIKRATAK_ENABLE_VISIT_QR_MIGRATION: '1',
  FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION: '1'
};
let server;
let serverErrors = '';
const baseUrl = `http://127.0.0.1:${port}`;

function riyadhDateOffset(offsetDays) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day) + offsetDays
  )).toISOString().slice(0, 10);
}

function colorContrastRatio(foreground, background) {
  const luminance = (color) => {
    const [red, green, blue] = color.match(/[\d.]+/g).slice(0, 3).map((value) => Number(value) / 255);
    const channels = [red, green, blue].map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

async function settledBounds(locator) {
  await locator.evaluate((element) => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  const bounds = await locator.boundingBox();
  assert.ok(bounds, 'Theme control should remain visible while measuring its layout.');
  return bounds;
}

function assertStableBounds(actual, expected, phase) {
  for (const property of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(actual[property] - expected[property]) < 0.5,
      `Theme control ${property} changed ${phase}: ${expected[property]} -> ${actual[property]}`
    );
  }
}

function startServer(linkKey) {
  serverErrors = '';
  const env = { ...baseEnv };
  if (linkKey !== undefined) env.FIKRATAK_LINK_KEY = linkKey;
  else delete env.FIKRATAK_LINK_KEY;
  server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: projectDir, env, stdio: ['ignore', 'ignore', 'pipe']
  });
  server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });
}

async function waitReady() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Test server stopped: ${serverErrors}`);
    try {
      if ((await fetch(baseUrl)).status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Test server did not start: ${serverErrors}`);
}

async function stopServer() {
  if (server?.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
}

after(async () => {
  await stopServer();
  await rm(tempDir, { recursive: true, force: true });
});

startServer();
await waitReady();
const setup = await fetch(`${baseUrl}/api/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'schedule-admin', password: 'Schedule-admin-test-pass-2026!' })
});
assert.equal(setup.status, 201);
let adminCookie = setup.headers.get('set-cookie')?.split(';')[0];
assert.ok(adminCookie);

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
  const body = contentType.includes('application/json') ? await response.json() : await response.text();
  return { status: response.status, body, response };
}

async function login(username = 'schedule-admin', password = 'Schedule-admin-test-pass-2026!') {
  const result = await call('/api/login', {
    cookie: '',
    method: 'POST',
    body: { username, password }
  });
  assert.equal(result.status, 200);
  adminCookie = result.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(adminCookie);
}

test('visit schedules stay independent, private, auditable, and import-safe', async () => {
  const appPage = await fetch(baseUrl);
  assert.equal(appPage.status, 200);
  assert.match(appPage.headers.get('content-security-policy') || '', /img-src 'self' data: blob: https:\/\/i\.ytimg\.com/);

  const editorPassword = 'Schedule-editor-test-pass-2026!';
  const viewerPassword = 'Schedule-viewer-test-pass-2026!';
  assert.equal((await call('/api/users', {
    method: 'POST', body: { username: 'schedule-editor', password: editorPassword, role: 'editor' }
  })).status, 201);
  assert.equal((await call('/api/users', {
    method: 'POST', body: { username: 'schedule-viewer', password: viewerPassword, role: 'viewer' }
  })).status, 201);
  const adminSession = adminCookie;
  await login('schedule-editor', editorPassword);
  const editorDraft = await call('/api/visit-schedules', {
    method: 'POST', body: { title: 'Editor-created Synthetic Schedule' }
  });
  assert.equal(editorDraft.status, 201);
  await login('schedule-viewer', viewerPassword);
  assert.equal((await call('/api/visit-schedules')).status, 403);
  assert.equal((await call('/api/visit-schedules', {
    method: 'POST', body: { title: 'Viewer cannot create' }
  })).status, 403);
  adminCookie = adminSession;

  const missingKeyStatus = await call('/api/link-key-status');
  assert.equal(missingKeyStatus.status, 200);
  assert.equal(missingKeyStatus.body.configured, false);
  assert.match(serverErrors, /مفتاح FIKRATAK_LINK_KEY/);

  const draftResult = await call('/api/visit-schedules', {
    method: 'POST',
    body: { title: 'Synthetic Client Visits', clientNote: 'ملاحظة عامة تجريبية' }
  });
  assert.equal(draftResult.status, 201);
  const scheduleId = draftResult.body.schedule.id;

  const draftOffer = await call('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk', clientName: 'Synthetic Client', companyName: 'Synthetic Company',
      offerName: 'Synthetic Draft Offer', offerStatus: 'draft', influencerIds: ['a'.repeat(32)]
    }
  });
  assert.equal(draftOffer.status, 201);
  assert.equal(draftOffer.body.url, undefined);
  assert.equal(draftOffer.body.linkIssued, false);
  const draftOfferId = draftOffer.body.catalog.id;
  assert.equal((await call(`/api/client-catalogs/${draftOfferId}`, {
    method: 'PATCH', body: { offerStatus: 'published' }
  })).status, 503);
  assert.equal((await call('/api/client-catalogs')).body.catalogs
    .find((item) => item.id === draftOfferId).offerStatus, 'draft');

  const noKeyPublish = await call(`/api/visit-schedules/${scheduleId}/publish`, { method: 'POST', body: {} });
  assert.equal(noKeyPublish.status, 503);
  const stillDraft = await call('/api/visit-schedules');
  assert.equal(stillDraft.body.schedules.find((item) => item.id === scheduleId).status, 'draft');

  const preview = await call(`/api/visit-schedules/${scheduleId}/import-preview`, {
    method: 'POST',
    body: {
      fileName: 'visits.csv',
      fileBase64: Buffer.from([
        'Username,Date,Time,EndTime',
        '@ IG_ALPHA ,2020-01-01,10:00,11:00',
        'https://www.tiktok.com/@tt_alpha,2020-01-01,10:00,11:00',
        'shared_handle,2020-01-01,12:00,13:00',
        'missing_handle,,,',
        'main_beta,,,',
        'snap_alpha,,,'
      ].join('\n')).toString('base64')
    }
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.counts.matched, 2);
  assert.equal(preview.body.counts.duplicate, 2);
  assert.equal(preview.body.counts.ambiguous, 1);
  assert.equal(preview.body.counts.unmatched, 1);
  assert.equal(preview.body.rows.find((row) => row.originalUsername.includes('tiktok.com')).status, 'duplicate');

  const invalidDate = await call(`/api/visit-schedules/${scheduleId}/import-preview`, {
    method: 'POST',
    body: { fileName: 'visits.csv', fileBase64: Buffer.from('Username,Date,Time\nig_alpha,not-a-date,10:00').toString('base64') }
  });
  assert.equal(invalidDate.status, 200);
  assert.equal(invalidDate.body.counts.invalid, 1);
  const emptyFile = await call(`/api/visit-schedules/${scheduleId}/import-preview`, {
    method: 'POST', body: { fileName: 'visits.csv', fileBase64: '' }
  });
  assert.equal(emptyFile.status, 400);
  assert.match(emptyFile.body.error, /فارغ/);
  const unsupportedFile = await call(`/api/visit-schedules/${scheduleId}/import-preview`, {
    method: 'POST', body: { fileName: 'visits.txt', fileBase64: Buffer.from('ig_alpha').toString('base64') }
  });
  assert.equal(unsupportedFile.status, 400);
  assert.match(unsupportedFile.body.error, /غير مدعومة/);

  const beforeImportDb = new DatabaseSync(databasePath);
  const recordBeforeImport = beforeImportDb
    .prepare('SELECT record_json AS value FROM influencers WHERE id = ?').get('a'.repeat(32)).value;
  beforeImportDb.close();
  const confirmedImport = await call('/api/visit-schedules/import-confirm', {
    method: 'POST', body: { previewId: preview.body.previewId }
  });
  assert.equal(confirmedImport.status, 200);
  assert.equal(confirmedImport.body.added, 2);
  const unchangedCreator = new DatabaseSync(databasePath);
  assert.equal(unchangedCreator.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, 6);
  assert.equal(unchangedCreator.prepare('SELECT record_json AS value FROM influencers WHERE id = ?').get('a'.repeat(32)).value, recordBeforeImport);
  unchangedCreator.close();

  const invalidVisit = await call(`/api/visit-schedules/${scheduleId}/visits`, {
    method: 'POST',
    body: { visits: [{ influencerId: 'b'.repeat(32), date: '2026-99-99', startTime: '10:00' }] }
  });
  assert.equal(invalidVisit.status, 400);

  const forbidden = await call('/api/visit-schedules', { cookie: '', method: 'GET' });
  assert.equal(forbidden.status, 401);

  await stopServer();
  startServer('short-invalid-key');
  await waitReady();
  await login();
  const invalidKeyStatus = await call('/api/link-key-status');
  assert.equal(invalidKeyStatus.body.configured, false);
  assert.match(serverErrors, /غير صالحة/);
  const invalidKeyPublish = await call(`/api/visit-schedules/${scheduleId}/publish`, { method: 'POST', body: {} });
  assert.equal(invalidKeyPublish.status, 503);

  await stopServer();
  startServer(validKey);
  await waitReady();
  await login();
  const keyStatus = await call('/api/link-key-status');
  assert.equal(keyStatus.body.configured, true);

  const publishedOffer = await call(`/api/client-catalogs/${draftOfferId}`, {
    method: 'PATCH', body: { offerStatus: 'published' }
  });
  assert.equal(publishedOffer.status, 200);
  const oldOfferToken = publishedOffer.body.url.split('/').pop();
  const offerLinkOne = await call(`/api/client-catalogs/${draftOfferId}/link`);
  const offerLinkTwo = await call(`/api/client-catalogs/${draftOfferId}/link`);
  assert.equal(offerLinkOne.body.url, publishedOffer.body.url);
  assert.equal(offerLinkTwo.body.url, publishedOffer.body.url);
  const offerDb = new DatabaseSync(databasePath);
  const offerCipher = offerDb.prepare('SELECT link_ciphertext AS value FROM client_catalogs WHERE id = ?')
    .get(draftOfferId).value;
  assert.ok(offerCipher);
  assert.equal(offerCipher.includes(oldOfferToken), false);
  offerDb.close();

  const published = await call(`/api/visit-schedules/${scheduleId}/publish`, { method: 'POST', body: {} });
  assert.equal(published.status, 200);
  const oldToken = published.body.url.split('/').pop();
  assert.match(oldToken, /^[A-Za-z0-9_-]{40,60}$/);

  const futureSchedule = await call('/api/visit-schedules', {
    method: 'POST', body: { title: 'Synthetic QR Place' }
  });
  assert.equal(futureSchedule.status, 201);
  const futureScheduleId = futureSchedule.body.schedule.id;
  const futureDate = riyadhDateOffset(1);
  const futureVisitResult = await call(`/api/visit-schedules/${futureScheduleId}/visits`, {
    method: 'POST',
    body: { visits: [{
      influencerId: 'f'.repeat(32), date: futureDate, startTime: '19:30',
      endTime: '20:30', branchName: 'Synthetic Branch'
    }] }
  });
  assert.equal(futureVisitResult.status, 200);
  const futureVisitId = (await call('/api/visit-schedules')).body.schedules
    .find((item) => item.id === futureScheduleId).visits[0].id;
  assert.equal((await call(`/api/visit-schedules/${futureScheduleId}/publish`, {
    method: 'POST', body: {}
  })).status, 200);
  const permanentQr = await call(`/api/influencers/${'f'.repeat(32)}/checkin-link`);
  assert.equal(permanentQr.status, 200);
  const permanentToken = permanentQr.body.checkinPath.split('/').pop();
  const futureScan = await call(`/api/public-visit-checkin/${permanentToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(futureScan.body.status, 'confirmed');
  assert.equal(futureScan.body.restaurantName, 'Synthetic QR Place');
  assert.equal(futureScan.body.visitDate, futureDate);
  assert.equal(futureScan.body.visitTime, '19:30');
  assert.equal(futureScan.body.brandName, 'فكرتك');
  const futureScanDb = new DatabaseSync(databasePath);
  assert.ok(futureScanDb.prepare('SELECT confirmed_at FROM public_visits WHERE id = ?')
    .get(futureVisitId).confirmed_at);
  assert.equal(futureScanDb.prepare(`SELECT reason FROM influencer_qr_scan_attempts
    WHERE influencer_id = ? ORDER BY attempted_at DESC LIMIT 1`).get('f'.repeat(32)).reason, 'scan_registered');
  futureScanDb.close();

  const updatedDate = riyadhDateOffset(2);
  assert.equal((await call(`/api/visit-schedules/${futureScheduleId}/visits/${futureVisitId}`, {
    method: 'PATCH',
    body: { date: updatedDate, startTime: '20:00', endTime: '21:00', branchName: 'Updated Synthetic Branch' }
  })).status, 200);
  const updatedScan = await call(`/api/public-visit-checkin/${permanentToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(updatedScan.body.status, 'already_confirmed');
  assert.equal(updatedScan.body.visitDate, updatedDate);
  assert.equal(updatedScan.body.visitTime, '20:00');
  assert.equal(updatedScan.body.branchName, 'Updated Synthetic Branch');
  const updatedScanDb = new DatabaseSync(databasePath);
  assert.ok(updatedScanDb.prepare('SELECT confirmed_at FROM public_visits WHERE id = ?')
    .get(futureVisitId).confirmed_at);
  updatedScanDb.close();

  const rejectedQrReissue = await call(`/api/influencers/${'f'.repeat(32)}/qr/reissue`, {
    method: 'POST', body: { password: 'incorrect-test-password' }
  });
  assert.equal(rejectedQrReissue.status, 403);
  const influencerQrReissueResult = await call(`/api/influencers/${'f'.repeat(32)}/qr/reissue`, {
    method: 'POST', body: { password: 'Schedule-admin-test-pass-2026!' }
  });
  assert.equal(influencerQrReissueResult.status, 200);
  const reissuedPermanentQr = await call(`/api/influencers/${'f'.repeat(32)}/checkin-link`);
  assert.equal(reissuedPermanentQr.status, 200);
  const reissuedPermanentToken = reissuedPermanentQr.body.checkinPath.split('/').pop();
  assert.notEqual(reissuedPermanentToken, permanentToken);
  assert.equal((await call(`/api/public-visit-checkin/${permanentToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  })).body.status, 'invalid');
  const reissuedScan = await call(`/api/public-visit-checkin/${reissuedPermanentToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(reissuedScan.body.status, 'already_confirmed');
  assert.equal(reissuedScan.body.visitDate, updatedDate);
  const reissuedScanDb = new DatabaseSync(databasePath);
  assert.ok(reissuedScanDb.prepare('SELECT confirmed_at FROM public_visits WHERE id = ?')
    .get(futureVisitId).confirmed_at);
  reissuedScanDb.close();

  const storedSchedule = new DatabaseSync(databasePath);
  const cipher = storedSchedule.prepare('SELECT link_ciphertext AS value FROM public_visit_schedules WHERE id = ?').get(scheduleId).value;
  assert.ok(cipher);
  assert.equal(cipher.includes(oldToken), false);
  storedSchedule.close();

  const linkOne = await call(`/api/visit-schedules/${scheduleId}/link`);
  const linkTwo = await call(`/api/visit-schedules/${scheduleId}/link`);
  assert.equal(linkOne.body.url, published.body.url);
  assert.equal(linkTwo.body.url, published.body.url);

  const publicPage = await fetch(`${baseUrl}${published.body.url}`);
  assert.equal(publicPage.status, 200);
  const pageHtml = await publicPage.text();
  assert.match(pageHtml, /visit-schedule\.js/);
  assert.doesNotMatch(pageHtml, /portal\.html|accept|reject/i);
  assert.doesNotMatch(pageHtml, /showcase\.js|portal\.js/);
  const publicResponse = await call(`/api/public-visit-schedules/${oldToken}`, { cookie: '' });
  assert.equal(publicResponse.status, 200);
  assert.equal(publicResponse.body.timezone, 'Asia/Riyadh');
  assert.equal(publicResponse.body.visits.length, 1);
  assert.equal(publicResponse.body.visits[0].status, 'not_done');
  assert.deepEqual(Object.keys(publicResponse.body).sort(), ['clientCompany', 'clientName', 'timezone', 'title', 'visits']);
  assert.deepEqual(Object.keys(publicResponse.body.visits[0]).sort(), [
    'date', 'endTime', 'name', 'platform', 'startTime', 'status', 'username'
  ]);
  const publicJson = JSON.stringify(publicResponse.body);
  for (const privateField of [
    'synthetic-only', 'Price', 'Internal Notes', 'Phone', 'clientNote', 'subtitle',
    'location', 'device', 'scanAttempts', 'manualReason', 'rescheduleHistory'
  ]) {
    assert.equal(publicJson.includes(privateField), false);
  }

  const portalPage = await fetch(`${baseUrl}/portal`);
  assert.equal(portalPage.status, 410);
  const portalHtml = await portalPage.text();
  assert.match(portalHtml, /هذه الصفحة لم تعد متاحة/);

  await stopServer();
  startServer('short-invalid-key');
  await waitReady();
  await login();
  const invalidKeyLink = await call(`/api/visit-schedules/${scheduleId}/link`);
  assert.equal(invalidKeyLink.status, 503);
  const invalidKeyReissue = await call(`/api/visit-schedules/${scheduleId}/reissue`, { method: 'POST', body: {} });
  assert.equal(invalidKeyReissue.status, 503);
  assert.equal((await call(`/api/public-visit-schedules/${oldToken}`, { cookie: '' })).status, 200);
  assert.equal((await call(`/api/client-catalogs/${draftOfferId}/link`)).status, 503);
  assert.equal((await call(`/api/client-catalogs/${draftOfferId}/link`, {
    method: 'POST', body: {}
  })).status, 503);
  assert.equal((await call(`/api/client-catalog/${oldOfferToken}`, { cookie: '' })).status, 200);

  await stopServer();
  startServer(validKey);
  await waitReady();
  await login();
  const offerReissued = await call(`/api/client-catalogs/${draftOfferId}/link`, {
    method: 'POST', body: {}
  });
  assert.equal(offerReissued.status, 200);
  const currentOfferToken = offerReissued.body.url.split('/').pop();
  assert.equal((await call(`/api/client-catalog/${oldOfferToken}`, { cookie: '' })).status, 404);
  assert.equal((await call(`/api/client-catalog/${currentOfferToken}`, { cookie: '' })).status, 200);
  const reissued = await call(`/api/visit-schedules/${scheduleId}/reissue`, { method: 'POST', body: {} });
  assert.equal(reissued.status, 200);
  const currentToken = reissued.body.url.split('/').pop();
  assert.equal((await call(`/api/public-visit-schedules/${oldToken}`, { cookie: '' })).status, 404);
  assert.equal((await call(`/api/public-visit-schedules/${currentToken}`, { cookie: '' })).status, 200);

  const riyadhParts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const riyadhToday = Object.fromEntries(riyadhParts.map((part) => [part.type, part.value]));
  const visitDate = `${riyadhToday.year}-${riyadhToday.month}-${riyadhToday.day}`;
  const addedVisit = await call(`/api/visit-schedules/${scheduleId}/visits`, {
    method: 'POST',
    body: { visits: [{
      influencerId: 'd'.repeat(32), date: visitDate, startTime: '00:00', endTime: '23:59',
      branchName: 'Synthetic Branch'
    }] }
  });
  assert.equal(addedVisit.status, 200);
  assert.equal(addedVisit.body.codesMissing, 0);
  const visitState = await call('/api/visit-schedules');
  const qrVisit = visitState.body.schedules.find((item) => item.id === scheduleId).visits
    .find((visit) => visit.username === 'main_delta');
  assert.ok(qrVisit.hasQr);
  const scheduleCoordinates = await call(`/api/visit-schedules/${scheduleId}`, {
    method: 'PATCH', body: { clientLatitude: '24.7136', clientLongitude: '46.6753' }
  });
  assert.equal(scheduleCoordinates.status, 200);
  const checkinLink = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/checkin-link`);
  assert.equal(checkinLink.status, 200);
  const checkinToken = checkinLink.body.checkinPath.split('/').pop();
  const checkinPage = await fetch(`${baseUrl}${checkinLink.body.checkinPath}`);
  assert.equal(checkinPage.status, 200);
  assert.match(await checkinPage.text(), /visit-checkin\.js/);
  const png = await fetch(`${baseUrl}/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/qr.png`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(png.status, 200);
  const qrPngBytes = Buffer.from(await png.arrayBuffer());
  assert.equal(qrPngBytes.byteLength > 100, true);
  const svg = await fetch(`${baseUrl}/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/qr.svg`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(svg.status, 200);
  assert.match(await svg.text(), /<svg/);
  const firstScan = await call(`/api/public-visit-checkin/${checkinToken}`, {
    cookie: '', method: 'POST',
    body: {
      locationAvailable: true, latitude: 24.7, longitude: 46.6,
      accuracy: 20, geoTimestamp: Date.now()
    }
  });
  assert.equal(firstScan.status, 200);
  assert.deepEqual(Object.keys(firstScan.body).sort(), ['influencerName', 'message', 'status']);
  assert.equal(firstScan.body.influencerName, 'Synthetic Creator Delta');
  assert.equal(firstScan.body.status, 'confirmed');
  const secondScan = await call(`/api/public-visit-checkin/${checkinToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(secondScan.body.status, 'already_confirmed');
  assert.deepEqual(Object.keys(secondScan.body).sort(), ['message', 'status']);
  const visitAttempts = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/attempts`);
  assert.equal(visitAttempts.body.attempts.length, 2);
  assert.equal(visitAttempts.body.attempts[1].latitude, 24.7);
  assert.equal(visitAttempts.body.attempts[1].reason, '');
  const adminVisitAfterScan = (await call('/api/visit-schedules')).body.schedules
    .find((item) => item.id === scheduleId).visits.find((visit) => visit.id === qrVisit.id);
  assert.equal(adminVisitAfterScan.lastScan.geolocationStatus, 'available');
  assert.equal(Number.isFinite(adminVisitAfterScan.lastScan.distanceMeters), true);
  assert.equal(Number.isInteger(adminVisitAfterScan.arrivalDeltaMinutes), true);
  const confirmedAt = adminVisitAfterScan.confirmedAt;
  const appointmentUpdate = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}`, {
    method: 'PATCH',
    body: { date: visitDate, startTime: '00:01', endTime: '23:59' }
  });
  assert.equal(appointmentUpdate.status, 200);
  const updatedAdminVisit = (await call('/api/visit-schedules')).body.schedules
    .find((item) => item.id === scheduleId).visits.find((visit) => visit.id === qrVisit.id);
  assert.equal(updatedAdminVisit.confirmedAt, confirmedAt);
  assert.equal(updatedAdminVisit.confirmationScheduleChanged, true);
  const updatedPublicSchedule = (await call(`/api/public-visit-schedules/${currentToken}`, { cookie: '' })).body;
  const updatedPublicVisit = updatedPublicSchedule.visits.find((visit) => visit.username === 'main_delta');
  assert.equal(updatedPublicVisit.startTime, '00:01');
  assert.equal(updatedPublicVisit.status, 'completed');
  assert.equal(JSON.stringify(updatedPublicSchedule).includes('appointment_updated'), false);
  const stableCheckinLink = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/checkin-link`);
  assert.equal(stableCheckinLink.body.checkinPath, checkinLink.body.checkinPath);
  const qrReissue = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/qr/reissue`, {
    method: 'POST', body: {}
  });
  assert.equal(qrReissue.status, 200);
  const reissuedCheckinToken = qrReissue.body.checkinPath.split('/').pop();
  assert.notEqual(reissuedCheckinToken, checkinToken);
  const oldCodeScan = await call(`/api/public-visit-checkin/${checkinToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(oldCodeScan.body.status, 'invalid');
  const disabledCode = await call(`/api/visit-schedules/${scheduleId}/visits/${qrVisit.id}/qr/disable`, {
    method: 'POST', body: {}
  });
  assert.equal(disabledCode.body.qrEnabled, false);
  const disabledScan = await call(`/api/public-visit-checkin/${reissuedCheckinToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(disabledScan.body.status, 'invalid');
  const additionalVisits = await call(`/api/visit-schedules/${scheduleId}/visits`, {
    method: 'POST',
    body: { visits: ['e', 'f'].map((suffix) => ({
      influencerId: suffix.repeat(32), date: visitDate, startTime: '00:00', endTime: '23:59'
    })) }
  });
  assert.equal(additionalVisits.body.added, 2);
  const additionalState = (await call('/api/visit-schedules')).body.schedules
    .find((item) => item.id === scheduleId);
  const cancelledVisit = additionalState.visits.find((visit) => visit.username === 'main_epsilon');
  const rateLimitedVisit = additionalState.visits.find((visit) => visit.username === 'main_zeta');
  const cancelStatus = await call(`/api/visit-schedules/${scheduleId}/visits/${cancelledVisit.id}`, {
    method: 'PATCH', body: { date: visitDate, startTime: '00:00', endTime: '23:59',
      statusOverride: 'cancelled', reason: 'Synthetic cancellation' }
  });
  assert.equal(cancelStatus.status, 200);
  const cancelledLink = await call(`/api/visit-schedules/${scheduleId}/visits/${cancelledVisit.id}/checkin-link`);
  const cancelledToken = cancelledLink.body.checkinPath.split('/').pop();
  const cancelledScan = await call(`/api/public-visit-checkin/${cancelledToken}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(cancelledScan.body.status, 'cancelled');
  assert.deepEqual(Object.keys(cancelledScan.body).sort(), ['message', 'status']);
  const fakeToken = 'X'.repeat(43);
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const invalidScan = await call(`/api/public-visit-checkin/${fakeToken}`, {
      cookie: '', method: 'POST', body: { locationAvailable: false }
    });
    assert.equal(invalidScan.body.status, 'invalid');
  }
  const rateLimitLink = await call(`/api/visit-schedules/${scheduleId}/visits/${rateLimitedVisit.id}/checkin-link`);
  const rateLimitedScan = await call(`/api/public-visit-checkin/${rateLimitLink.body.checkinPath.split('/').pop()}`, {
    cookie: '', method: 'POST', body: { locationAvailable: false }
  });
  assert.equal(rateLimitedScan.body.status, 'invalid');
  const rateLimitHistory = await call(`/api/visit-schedules/${scheduleId}/visits/${rateLimitedVisit.id}/attempts`);
  assert.equal(rateLimitHistory.body.attempts[0].reason, 'rate_limited');

  const db = new DatabaseSync(databasePath);
  db.prepare('UPDATE public_visit_schedules SET link_ciphertext = NULL WHERE id = ?').run(scheduleId);
  db.prepare('UPDATE client_catalogs SET link_ciphertext = NULL WHERE id = ?').run(draftOfferId);
  db.close();
  const legacyPublic = await call(`/api/public-visit-schedules/${currentToken}`, { cookie: '' });
  assert.equal(legacyPublic.status, 200);
  const legacyCopy = await call(`/api/visit-schedules/${scheduleId}/link`);
  assert.equal(legacyCopy.status, 409);
  assert.equal((await call(`/api/client-catalog/${currentOfferToken}`, { cookie: '' })).status, 200);
  assert.equal((await call(`/api/client-catalogs/${draftOfferId}/link`)).status, 409);
  const choicePage = await fetch(`${baseUrl}/client/${currentOfferToken}`);
  assert.equal(choicePage.status, 200);
  const choiceHtml = await choicePage.text();
  assert.match(choiceHtml, /id="cards"/);
  assert.doesNotMatch(choiceHtml, /visit-schedule\.js/);

  const scheduleState = await call('/api/visit-schedules');
  const visitId = scheduleState.body.schedules.find((item) => item.id === scheduleId).visits
    .find((visit) => visit.username === 'main_alpha').id;
  const manualStatus = await call(`/api/visit-schedules/${scheduleId}/visits/${visitId}/confirm`, {
    method: 'POST', body: { reason: 'Synthetic manual confirmation', confirmedAt: '2026-12-03T13:30' }
  });
  assert.equal(manualStatus.status, 200);
  const completedPublic = await call(`/api/public-visit-schedules/${currentToken}`, { cookie: '' });
  assert.equal(completedPublic.body.visits[0].status, 'completed');
  assert.equal(completedPublic.body.visits[0].confirmedAt, '2026-12-03T10:30:00.000Z');

  const audit = await call('/api/audit?page=1&pageSize=100');
  assert.equal(audit.status, 200);
  assert.ok(audit.body.rows.some((row) => row.action === 'visit_schedule.create' && row.entityId === scheduleId));

  await stopServer();
  startServer();
  await waitReady();
  await login();
  const oldLinkWithoutKey = await call(`/api/public-visit-schedules/${currentToken}`, { cookie: '' });
  assert.equal(oldLinkWithoutKey.status, 200);
  const cannotCopyWithoutKey = await call(`/api/visit-schedules/${scheduleId}/link`);
  assert.equal(cannotCopyWithoutKey.status, 409);
  assert.equal((await call(`/api/client-catalog/${currentOfferToken}`, { cookie: '' })).status, 200);
  assert.equal((await call(`/api/client-catalogs/${draftOfferId}/link`)).status, 409);

  const screenshotDir = process.env.FIKRATAK_TEST_SCREENSHOT_DIR;
  const browser = await chromium.launch({ headless: true });
  try {
    let checkinBrowserConfirmed = false;
    for (const engine of [
      { name: 'Chromium', browser },
      { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
      { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
      { name: 'Edge', launch: () => chromium.launch({ channel: 'msedge', headless: true }) }
    ]) {
      const cleanBrowser = engine.browser || await engine.launch();
      try {
        for (const viewportWidth of [390, 768, 1440]) {
          for (const theme of ['light', 'dark']) {
            const cleanContext = await cleanBrowser.newContext({
              viewport: { width: viewportWidth, height: viewportWidth < 500 ? 844 : 1000 },
              serviceWorkers: 'block'
            });
            try {
              assert.deepEqual(await cleanContext.cookies(), [],
                `${engine.name}/${viewportWidth}/${theme}: private context starts without cookies`);
              const privatePage = await cleanContext.newPage();
              if (engine.name === 'Chromium' && viewportWidth === 390 && theme === 'light') {
                const raster = await privatePage.evaluate(async (dataUrl) => {
                  const image = new Image();
                  image.src = dataUrl;
                  await image.decode();
                  const canvas = document.createElement('canvas');
                  canvas.width = image.naturalWidth;
                  canvas.height = image.naturalHeight;
                  const context = canvas.getContext('2d');
                  context.drawImage(image, 0, 0);
                  return {
                    width: canvas.width,
                    height: canvas.height,
                    data: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data)
                  };
                }, `data:image/png;base64,${qrPngBytes.toString('base64')}`);
                const decoded = jsQR(new Uint8ClampedArray(raster.data), raster.width, raster.height);
                assert.equal(decoded?.data, new URL(checkinLink.body.checkinPath, baseUrl).href);
              }
              const privateErrors = [];
              privatePage.on('pageerror', (error) => privateErrors.push(error.message));
              privatePage.on('console', (message) => {
                if (message.type() === 'error') privateErrors.push(message.text());
              });
              await privatePage.goto(`${baseUrl}/visit-schedule/${currentToken}`);
              await privatePage.locator('#visit-content .visit-card').first().waitFor();
              assert.equal(await privatePage.locator('.visit-status-note, .visit-note, .visit-subtitle').count(), 0);
              const confirmedCount = checkinBrowserConfirmed ? 3 : 2;
              assert.match(await privatePage.locator('.visit-summary').textContent(),
                new RegExp(`^الزيارات المؤكدة: ${confirmedCount} من \\d+$`));
              assert.equal(await privatePage.locator('.visit-card').filter({ hasText: 'main_alpha' })
                .locator('.visit-time').textContent(), '١٠:٠٠ ص – ١١:٠٠ ص');
              assert.equal(await privatePage.locator('#login-form').count(), 0);
              assert.deepEqual(await privatePage.evaluate(() => ({
                local: localStorage.length, session: sessionStorage.length
              })), { local: 0, session: 0 });
              assert.deepEqual(await cleanContext.cookies(), []);
              if (theme === 'dark') await privatePage.locator('#visit-theme-toggle').click();
              assert.equal(await privatePage.locator('html').getAttribute('data-theme'), theme);
              const scheduleViewport = await privatePage.evaluate(() => ({
                width: window.innerWidth, documentWidth: document.documentElement.scrollWidth
              }));
              assert.ok(scheduleViewport.documentWidth <= scheduleViewport.width,
                `${engine.name}/${viewportWidth}/${theme}: schedule page overflows its viewport`);
              assert.deepEqual(privateErrors, [],
                `${engine.name}/${viewportWidth}/${theme}: public schedule page errors`);

              await cleanContext.grantPermissions(['geolocation'], { origin: baseUrl });
              await cleanContext.setGeolocation({ latitude: 24.7, longitude: 46.6 });
              const scanPage = await cleanContext.newPage();
              const scanErrors = [];
              scanPage.on('pageerror', (error) => scanErrors.push(error.message));
              scanPage.on('console', (message) => {
                if (message.type() === 'error') scanErrors.push(message.text());
              });
              if (checkinBrowserConfirmed) {
                await scanPage.route('**/api/public-visit-checkin/**', (route) => route.fulfill({
                  status: 200,
                  contentType: 'application/json',
                  body: JSON.stringify({
                    status: 'confirmed', message: 'تم تأكيد الزيارة',
                    influencerName: 'Synthetic Creator Zeta',
                    brandName: 'Synthetic Brand',
                    restaurantName: 'Synthetic Place',
                    visitDate: '2026-12-07',
                    visitTime: '19:30',
                    visitEndTime: '20:30',
                    branchName: 'Synthetic Branch'
                  })
                }));
              }
              await scanPage.goto(`${baseUrl}${rateLimitLink.body.checkinPath}`);
              await scanPage.waitForFunction(() => document.querySelector('#checkin-status')?.textContent !== 'جارٍ التحقق من الزيارة…');
              const scanStatus = (await scanPage.locator('#checkin-status').textContent()).trim();
              assert.equal(scanStatus, 'تم تأكيد الزيارة',
                `${engine.name}/${viewportWidth}/${theme}: check-in page should show confirmation`);
              assert.equal(await scanPage.locator('#checkin-name').textContent(), 'Synthetic Creator Zeta');
              if (checkinBrowserConfirmed) {
                assert.equal(await scanPage.locator('#checkin-brand').textContent(), 'Synthetic Brand');
                assert.equal(await scanPage.locator('#checkin-place').textContent(), 'Synthetic Place');
                assert.deepEqual(await scanPage.locator('#checkin-details dt').allTextContents(),
                  ['التاريخ', 'الموعد', 'وقت النهاية', 'الفرع']);
                const scanDetails = await scanPage.locator('#checkin-details dd').allTextContents();
                assert.match(scanDetails[0], /٢٠٢٦/);
                assert.match(scanDetails[1], /٧:٣٠/);
                const scanCardText = await scanPage.locator('.checkin-card').innerText();
                assert.ok(scanCardText.indexOf('Synthetic Brand') < scanCardText.indexOf('Synthetic Place'));
                assert.ok(scanCardText.indexOf('Synthetic Place') < scanCardText.indexOf(scanDetails[0]));
                assert.ok(scanCardText.indexOf(scanDetails[0]) < scanCardText.indexOf(scanDetails[1]));
              } else {
                assert.equal(await scanPage.locator('#checkin-brand').textContent(), 'فكرتك');
              }
              const scanViewport = await scanPage.evaluate(() => ({
                width: window.innerWidth, documentWidth: document.documentElement.scrollWidth
              }));
              assert.ok(scanViewport.documentWidth <= scanViewport.width,
                `${engine.name}/${viewportWidth}/${theme}: check-in page overflows its viewport`);
              const scanText = await scanPage.locator('.checkin-page').innerText();
              for (const internalLabel of ['الموقع', 'الجهاز', 'الملاحظات', 'الهاتف', 'السعر', 'سبب التأكيد']) {
                assert.equal(scanText.includes(internalLabel), false,
                  `${engine.name}/${viewportWidth}/${theme}: scanner must hide ${internalLabel}`);
              }
              if (theme === 'dark') await scanPage.locator('#checkin-theme-toggle').click();
              assert.equal(await scanPage.locator('html').getAttribute('data-theme'), theme);
              const scanColors = await scanPage.evaluate(() => ({
                foreground: getComputedStyle(document.querySelector('#checkin-status')).color,
                background: getComputedStyle(document.querySelector('.checkin-card')).backgroundColor
              }));
              assert.ok(colorContrastRatio(scanColors.foreground, scanColors.background) >= 4.5,
                `${engine.name}/${viewportWidth}/${theme}: scanner status contrast must meet WCAG AA`);
              if (engine.name === 'Chromium' && viewportWidth === 390 && screenshotDir) {
                await mkdir(screenshotDir, { recursive: true });
                await scanPage.screenshot({
                  path: join(screenshotDir, `visit-checkin-confirmed-${theme}-390.png`), fullPage: true
                });
              }
              assert.deepEqual(scanErrors, [],
                `${engine.name}/${viewportWidth}/${theme}: public check-in page errors`);
              checkinBrowserConfirmed = true;
            } finally {
              await cleanContext.close();
            }
          }
        }
      } finally {
        if (!engine.browser) await cleanBrowser.close();
      }
    }

    const resilientContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const blockedFonts = [];
    await resilientContext.addInitScript(() => {
      for (const storageName of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(window, storageName, {
          configurable: true,
          get() { throw new DOMException('Storage is disabled for this context.', 'SecurityError'); }
        });
      }
    });
    await resilientContext.route('**/*.woff2', async (route) => {
      blockedFonts.push(route.request().url());
      await route.abort('blockedbyclient');
    });
    const resilientPage = await resilientContext.newPage();
    const resilienceErrors = [];
    resilientPage.on('pageerror', (error) => resilienceErrors.push(error.message));
    await resilientPage.goto(baseUrl);
    await resilientPage.locator('#login-form').waitFor();
    await resilientPage.locator('#login-username').fill('schedule-admin');
    await resilientPage.locator('#login-password').fill('Schedule-admin-test-pass-2026!');
    await resilientPage.locator('#login-form button[type="submit"]').click();
    await resilientPage.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    const clickResilientTab = async (tabId) => {
      if (!(await resilientPage.locator('#mobile-sidebar-toggle').isChecked())) {
        await resilientPage.locator('.mobile-drawer-trigger').click();
      }
      await resilientPage.locator(`#${tabId}`).click();
      if (await resilientPage.locator('#mobile-sidebar-toggle').isChecked()) {
        await resilientPage.locator('#mobile-sidebar-toggle').evaluate((input) => {
          input.checked = false;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
      }
    };
    await clickResilientTab('database-tab');
    await resilientPage.locator('#influencer-rows tr').first().waitFor();
    await clickResilientTab('client-prep-tab');
    await resilientPage.locator('#visit-schedule-list').waitFor();
    await resilientPage.goto(`${baseUrl}/client-accounts`);
    await resilientPage.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor();
    await resilientPage.goto(`${baseUrl}/portal.html`);
    await resilientPage.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor();
    await resilientPage.goto(`${baseUrl}/client/${currentOfferToken}`);
    await resilientPage.locator('#cards').waitFor();
    await resilientPage.goto(`${baseUrl}/visit-schedule/${currentToken}`);
    await resilientPage.locator('#visit-content .visit-card').first().waitFor();
    assert.ok(blockedFonts.length > 0, 'At least one Cairo font request should be blocked by the test');
    assert.deepEqual(resilienceErrors, [], 'Pages should render without localStorage, sessionStorage, or font access');
    await resilientContext.close();

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') pageErrors.push(message.text()); });
    const cookieSeparator = adminCookie.indexOf('=');
    await page.context().addCookies([{
      name: adminCookie.slice(0, cookieSeparator),
      value: adminCookie.slice(cookieSeparator + 1),
      url: baseUrl
    }]);
    await page.goto(baseUrl);
    await page.locator('#login-form').waitFor({ state: 'hidden' });
    await page.locator('#client-prep-tab').click();
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = page.locator('#visit-schedule-list .visit-schedule-item');
    await cards.filter({ hasText: 'Synthetic Client Visits' }).waitFor();
    const firstTrigger = cards.filter({ hasText: 'Synthetic Client Visits' }).locator('.fk-action-menu-trigger');
    await firstTrigger.scrollIntoViewIfNeeded();
    await firstTrigger.click();
    const expanded = await firstTrigger.getAttribute('aria-expanded');
    const menuId = await firstTrigger.getAttribute('aria-controls');
    const menu = page.locator(`#${menuId}`);
    await menu.waitFor({ state: 'visible', timeout: 2000 });
    const menusOpen = await menu.count();
    const menuDebug = await page.evaluate((id) => ({
      roleMenuCount: document.querySelectorAll('[role="menu"]').length,
      bodyHasId: Boolean(document.body.querySelector(`#${id}`)),
      triggerExpanded: document.querySelector(`[aria-controls="${id}"]`)?.getAttribute('aria-expanded'),
      error: window.FKUI ? '' : 'FKUI unavailable'
    }), menuId);
    assert.equal(expanded, 'true', `ActionMenu did not open: ${pageErrors.join('; ')}`);
    assert.equal(menusOpen, 1, `Expected one menu ${menuId}, received ${menusOpen}; ${JSON.stringify(menuDebug)}; ${pageErrors.join('; ')}`);
    const menuText = await menu.innerText();
    for (const option of ['نسخ الرابط', 'تعديل الاسم', 'تحويل إلى مسودة', 'إعادة إصدار الرابط', 'إيقاف الرابط', 'حذف الجدول']) {
      assert.ok(menuText.includes(option), `Missing ActionMenu option: ${option}`);
    }
    const bounds = await menu.evaluate((menuElement) => {
      const rect = menuElement.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    });
    assert.ok(bounds.left >= 0 && bounds.top >= 0 && bounds.right <= 390 && bounds.bottom <= 844);
    assert.equal(await firstTrigger.getAttribute('aria-expanded'), 'true');
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      await page.screenshot({ path: join(screenshotDir, 'visit-schedule-action-menu-390.png') });
    }
    await page.keyboard.press('Escape');
    assert.equal(await firstTrigger.getAttribute('aria-expanded'), 'false');
    await firstTrigger.focus();
    await page.keyboard.press('Enter');
    assert.equal(await firstTrigger.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await firstTrigger.getAttribute('aria-expanded'), 'false');
    const manageVisits = cards.filter({ hasText: 'Synthetic Client Visits' }).locator('[data-action="toggle-editor"]');
    await manageVisits.click();
    const managedVisit = page.locator('.visit-schedule-entry').filter({ hasText: 'main_zeta' });
    await managedVisit.waitFor();
    const visitMenuTrigger = managedVisit.locator('.fk-action-menu-trigger');
    await visitMenuTrigger.scrollIntoViewIfNeeded();
    await visitMenuTrigger.click();
    const visitMenuId = await visitMenuTrigger.getAttribute('aria-controls');
    const visitMenu = page.locator(`#${visitMenuId}`);
    await visitMenu.waitFor({ state: 'visible' });
    for (const option of ['عرض QR', 'تنزيل QR بصيغة PNG', 'تنزيل QR بصيغة SVG', 'سجل محاولات المسح']) {
      assert.ok((await visitMenu.innerText()).includes(option), `Missing visit QR action: ${option}`);
    }
    if (screenshotDir) {
      await page.screenshot({
        path: join(screenshotDir, 'visit-schedule-admin-qr-390.png'), fullPage: true
      });
    }
    await page.keyboard.press('Escape');
    await page.goto(`${baseUrl}/visit-schedule/${currentToken}`);
    await page.locator('#visit-content .visit-card').first().waitFor();
    const dayLabels = await page.locator('#visit-content .visit-day').allTextContents();
    assert.deepEqual(dayLabels.slice(0, 3), ['أمس', 'اليوم', 'غداً']);
    const lightBackground = await page.locator('body').evaluate((body) => getComputedStyle(body).backgroundImage);
    assert.match(lightBackground, /linear-gradient/);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'public-visit-schedule-390.png'), fullPage: true });
    }
    const fontPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    let releaseArabicFont;
    const arabicFontGate = new Promise((resolveFont) => { releaseArabicFont = resolveFont; });
    await fontPage.route('**/assets/cairo-arabic.woff2*', (route) => arabicFontGate.then(() => route.continue()));
    const arabicFontRequest = fontPage.waitForRequest(/cairo-arabic\.woff2/, { timeout: 5000 });
    try {
      await fontPage.goto(`${baseUrl}/visit-schedule/${currentToken}`, { waitUntil: 'domcontentloaded' });
      await fontPage.locator('#visit-content .visit-card').first().waitFor();
      await arabicFontRequest;
      const boundsBeforeFont = await settledBounds(fontPage.locator('#visit-theme-toggle'));
      releaseArabicFont();
      await fontPage.evaluate(() => document.fonts.ready);
      const boundsAfterFont = await settledBounds(fontPage.locator('#visit-theme-toggle'));
      assertStableBounds(boundsAfterFont, boundsBeforeFont, 'after loading the Cairo webfont');
    } finally {
      releaseArabicFont();
      await fontPage.close();
    }
    const themeToggle = page.locator('#visit-theme-toggle');
    await page.evaluate(() => document.fonts.ready);
    const lightButtonBounds = await settledBounds(themeToggle);
    await themeToggle.click();
    const darkButtonBounds = await settledBounds(themeToggle);
    assertStableBounds(darkButtonBounds, lightButtonBounds, 'after toggling the theme');
    const darkBackground = await page.locator('body').evaluate((body) => ({
      image: getComputedStyle(body).backgroundImage,
      color: getComputedStyle(body).backgroundColor
    }));
    assert.match(darkBackground.image, /linear-gradient/);
    assert.notEqual(darkBackground.color, 'rgb(0, 0, 0)');
    if (screenshotDir) await page.screenshot({
      path: join(screenshotDir, 'public-visit-schedule-dark-390.png'), fullPage: true
    });
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
  }
});
