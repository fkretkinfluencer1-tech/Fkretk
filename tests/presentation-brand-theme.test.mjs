import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('m1 keeps a unified offer wizard and all public offer types', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="catalog-offer-type"/);
  assert.match(html, /id="catalog-visit-details"/);
  assert.match(html, /id="catalog-delivery-details"/);
  assert.match(html, /data-catalog-type="prospective"[^>]*>.*عميل محتمل/s);
  assert.match(html, /data-catalog-type="visits"[^>]*>.*عميل زيارات/s);
  assert.match(html, /data-catalog-type="delivery"[^>]*>.*عميل توصيل/s);
  assert.match(html, /offerType: form\.get\('offerType'\)/);
});

test('m1 server stores the unified offer type and legacy routes stay 410', async () => {
  const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(source, /const offerType = String\(body\.offerType/);
  assert.match(source, /\['\/portal', '\/portal\.html'\]/);
  assert.match(source, /\['\/client-accounts', '\/client-accounts\.html'\]/);
  assert.ok((source.match(/writeHead\(410/g) || []).length >= 2);
  assert.match(source, /pathname\.startsWith\('\/api\/client-accounts'\)/);
});
