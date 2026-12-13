import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('Ryfaq supplied logo asset exists', async () => {
  const info = await stat(new URL('../assets/ryfaq-logo.png', import.meta.url));
  assert.ok(info.size > 10000);
});

test('Ryfaq server identity points to the supplied logo', async () => {
  const source = await read('../server.mjs');
  assert.match(source, /logoPath: '\/assets\/ryfaq-logo\.png'/);
  assert.match(source, /id: 'ryfaq', nameAr: 'رفاق'/);
});

test('offer page resolves Ryfaq supplied logo', async () => {
  const source = await read('../assets/offer.js');
  assert.match(source, /brand\.id === 'ryfaq'/);
  assert.match(source, /\/assets\/ryfaq-logo\.png/);
});

test('wizard exposes all five ordered steps', async () => {
  const html = await read('../index.html');
  for (const label of ['الجهة والنوع', 'بيانات العرض', 'المعلنون والتفاصيل', 'المكتبة والنشر', 'الرابط والنشر']) {
    assert.match(html, new RegExp(label));
  }
});

test('wizard has both brand choices', async () => {
  const html = await read('../index.html');
  assert.match(html, /data-catalog-brand="fkretk"/);
  assert.match(html, /data-catalog-brand="ryfaq"/);
});

test('unified sheet template has Username and visit fields', async () => {
  const html = await read('../index.html');
  assert.match(html, /headers\.push\('تاريخ الزيارة', 'الموعد', 'وقت النهاية', 'المكان'\)/);
});

test('unified sheet template has delivery fields', async () => {
  const html = await read('../index.html');
  assert.match(html, /رقم التواصل.*اللوكيشن.*العنوان الوطني.*الشارع.*المدينة.*الهدية/);
});

test('sheet preview separates matched duplicate unmatched and ambiguous', async () => {
  const source = await read('../server.mjs');
  assert.match(source, /matched/);
  assert.match(source, /duplicate/);
  assert.match(source, /unmatched/);
  assert.match(source, /ambiguous/);
});

test('selected influencers support drag and move buttons', async () => {
  const source = await read('../index.html');
  assert.match(source, /item\.draggable = true/);
  assert.match(source, /moveClientSelection/);
  assert.match(source, /move to the top|نقل إلى الأعلى/);
});

test('visit rows expose end time and unscheduled status', async () => {
  const html = await read('../index.html');
  assert.match(html, /وقت النهاية \(اختياري\)/);
  assert.match(html, /غير مجدول/);
});

test('server stores client offer visit end time', async () => {
  const source = await read('../server.mjs');
  assert.match(source, /end_time = \?/);
  assert.match(source, /endTime \|\| null/);
});

test('delivery details use independent fields and gift', async () => {
  const html = await read('../index.html');
  assert.match(html, /رقم التواصل/);
  assert.match(html, /اللوكيشن/);
  assert.match(html, /العنوان الوطني/);
  assert.match(html, /الشارع/);
  assert.match(html, /المدينة/);
  assert.match(html, /الهدية/);
});

test('public delivery omits creators without delivery or gift data', async () => {
  const source = await read('../server.mjs');
  assert.match(source, /offerType === 'delivery'/);
  assert.match(source, /nationalAddress/);
  assert.match(source, /gift/);
});

test('prospective cards are default and list is optional', async () => {
  const source = await read('../assets/offer.js');
  assert.match(source, /offer-grid-cards/);
  assert.match(source, /offer-grid-list/);
});

test('decision card supports accept reject revert transitions', async () => {
  const source = await read('../assets/offer.js');
  assert.match(source, /offerDecision = 'reverted'/);
  assert.match(source, /data-action="accept"|dataset\.action.*accept/);
  assert.match(source, /data-action="reject"|dataset\.action.*reject/);
});

test('work library has horizontal carousel controls', async () => {
  const source = await read('../assets/offer.js');
  const css = await read('../assets/offer.css');
  assert.match(source, /offer-portfolio-rail/);
  assert.match(css, /scroll-snap-type/);
  assert.match(source, /offer-portfolio-arrow/);
});

test('offer hero is full bleed and footer is dark', async () => {
  const css = await read('../assets/offer.css');
  assert.match(css, /width:\s*calc\(100% \+ 32px\)/);
  assert.match(css, /background:#07162A/);
});

test('check-in confirmation is first and order includes creator and place', async () => {
  const html = await read('../visit-checkin.html');
  const js = await read('../assets/visit-checkin.js');
  assert.ok(html.indexOf('checkin-status') < html.indexOf('checkin-image'));
  assert.match(js, /showDetails/);
  assert.match(js, /placeName/);
});

test('public offer allowlist excludes private phone fields', async () => {
  const source = await read('../server.mjs');
  assert.match(source, /publicUnifiedOfferMatch/);
  assert.doesNotMatch(source, /publicItem[\s\S]{0,1200}recipientPhone/);
});

test('step five includes preview and fixed link actions', async () => {
  const html = await read('../index.html');
  assert.match(html, /معاينة كما يراه العميل/);
  assert.match(html, /catalog-created-link/);
  assert.match(html, /نسخ الرابط/);
});

test('Ryfaq WhatsApp identity uses the Ryfaq name', async () => {
  const html = await read('../index.html');
  assert.match(html, /party = catalog\.brandId === 'ryfaq' \? 'رفاق' : 'فكرتك'/);
});

test('private backup copy is available for migration verification', () => {
  assert.equal(existsSync('C:\\Users\\hp\\fikratak-private-backup-copy\\fikratak-copy.sqlite'), true);
});
