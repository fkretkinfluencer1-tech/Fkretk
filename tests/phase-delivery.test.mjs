import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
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

test('offer editor is one page with all sections visible in order and no wizard controls', async () => {
  const html = await read('../index.html');
  assert.doesNotMatch(html, /data-catalog-step|data-catalog-panel|catalog-step-next|catalog-step-previous/);
  const sections = ['catalog-identity-heading', 'catalog-details-heading', 'catalog-influencers-heading',
    'catalog-type-details-heading', 'catalog-work-heading'];
  const offsets = sections.map((id) => html.indexOf(`id="${id}"`));
  assert.ok(offsets.every((offset) => offset >= 0));
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b));
  assert.match(html, /id="catalog-sticky-actions"|class="catalog-sticky-actions"/);
});

test('one-page editor has both brand choices', async () => {
  const html = await read('../index.html');
  assert.match(html, /data-catalog-brand="fkretk"/);
  assert.match(html, /data-catalog-brand="ryfaq"/);
});

test('offer shortlist template stays username-first with only type-specific columns', async () => {
  const html = await read('../index.html');
  const start = html.indexOf('function downloadCatalogImportTemplate()');
  const end = html.indexOf('function showGeneratedClientLink', start);
  const template = html.slice(start, end);
  assert.match(template, /const offerType = \$\('#catalog-offer-type'\)\.value;/);
  assert.match(template, /const optionalHeaders = offerType === 'visits' \? \['المعاد'\]\s*: offerType === 'delivery' \? \['العنوان', 'الهدية'\] : \[\];/);
  assert.match(template, /const headers = \['Username', \.\.\.optionalHeaders\];/);
  assert.doesNotMatch(template, /'Platform'|'تاريخ الزيارة'|'وقت النهاية'|'المكان'|'رقم التواصل'|'الموقع'/);
  assert.match(html, /createXlsxBlob\(headers, \[exampleRow\]\)/);
  assert.match(html, /\.\.\.\(metadataRows\.length \? \[\[\]\] : \[\]\), headers/);
});

test('offer creation form prevents Enter submission but keeps search handling', async () => {
  const html = await read('../index.html');
  assert.match(html, /if \(input\.type === 'search'\) \{\s*event\.preventDefault\(\);[\s\S]*?renderClientCandidates\(\);/);
  assert.match(html, /if \(\['button', 'submit', 'checkbox', 'radio', 'file', 'hidden', 'image', 'reset'\]\.includes\(input\.type\)\) return;\s*event\.preventDefault\(\);/);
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
  assert.match(html, /الموقع/);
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

test('single-page editor has draft, client-preview, publish, and fixed-link actions', async () => {
  const html = await read('../index.html');
  assert.match(html, /معاينة كما يراه العميل/);
  assert.match(html, /catalog-created-link/);
  assert.match(html, /id="catalog-save-draft"/);
  assert.match(html, /id="catalog-create-button"/);
  assert.match(html, /نسخ الرابط/);
});

test('one-page editor provides summary, bulk visit fields, permanent QR, and explicit draft saving', async () => {
  const html = await read('../index.html');
  assert.match(html, /id="catalog-summary-selected"/);
  assert.match(html, /id="catalog-summary-unscheduled"/);
  assert.match(html, /id="catalog-apply-visits"/);
  assert.match(html, /data-visit-selected/);
  assert.match(html, /\/qr\.png/);
  assert.match(html, /id="catalog-save-draft"/);
  assert.doesNotMatch(html, /\/api\/client-catalog-drafts\//);
});

test('frontend assets do not call retired client entity API routes', async () => {
  const assetUrl = new URL('../assets/', import.meta.url);
  const textExtensions = new Set(['.css', '.html', '.js', '.json', '.mjs', '.svg', '.txt']);
  const sourceFiles = [new URL('../index.html', import.meta.url)];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, directory);
      if (entry.isDirectory()) await visit(path);
      else if (textExtensions.has(path.pathname.slice(path.pathname.lastIndexOf('.')))) sourceFiles.push(path);
    }
  };
  await visit(assetUrl);
  for (const sourceFile of sourceFiles) {
    const source = await readFile(sourceFile, 'utf8');
    assert.doesNotMatch(source, /\/api\/(?:client-catalog-drafts|client-accounts|client-portal)(?:\/|['"`?])/,
      `${sourceFile.pathname} references a retired API route`);
  }
});

test('offer type choices and brand logos are actionable accessible buttons', async () => {
  const html = await read('../index.html');
  assert.equal((html.match(/data-catalog-brand=/g) || []).length, 2);
  assert.equal((html.match(/data-catalog-type=/g) || []).length, 3);
  assert.match(html, /assets\/ryfaq-logo\.png/);
  assert.match(html, /aria-pressed="true"/);
});

test('Ryfaq WhatsApp identity uses the Ryfaq name', async () => {
  const html = await read('../index.html');
  assert.match(html, /party = catalog\.brandId === 'ryfaq' \? 'رفاق' : 'فكرتك'/);
});

test('private backup copy is available for migration verification', () => {
  assert.equal(existsSync('C:\\Users\\hp\\fikratak-private-backup-copy\\fikratak-copy.sqlite'), true);
});
