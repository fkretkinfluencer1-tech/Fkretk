import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));

test('unified offer route and page are present without mixed client actions', async () => {
  const [server, page, script] = await Promise.all([
    readFile(join(projectDir, 'server.mjs'), 'utf8'),
    readFile(join(projectDir, 'offer.html'), 'utf8'),
    readFile(join(projectDir, 'assets/offer.js'), 'utf8')
  ]);

  assert.match(server, /unifiedOfferPage/);
  assert.match(server, /publicUnifiedOfferMatch/);
  assert.match(page, /\/assets\/offer\.css/);
  assert.match(script, /renderVisits\(result\)/);
  assert.match(script, /renderDelivery\(result\)/);
  assert.match(script, /type === 'prospective'/);
  assert.doesNotMatch(script.slice(script.indexOf('function renderVisits'), script.indexOf('function renderDelivery')), /قبول|رفض|decision|تأكيد الاختيارات/);
  assert.doesNotMatch(script.slice(script.indexOf('function renderDelivery'), script.indexOf('function escapeHtml')), /قبول|رفض|decision|تأكيد الاختيارات/);
});

test('permanent QR routing includes unified offer visits', async () => {
  const server = await readFile(join(projectDir, 'server.mjs'), 'utf8');
  assert.match(server, /FROM client_offer_visits v/);
  assert.match(server, /target\.offerVisitId/);
  assert.match(server, /UPDATE client_offer_visits SET confirmed_at/);
  assert.match(server, /client_offer_visit_attempts/);
});
