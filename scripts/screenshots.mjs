import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { createXlsxWorkbook } from '../data-access/xlsx-workbook.mjs';

const projectDirArgument = process.argv.find((argument) => argument.startsWith('--project-dir='));
const outputDirArgument = process.argv.find((argument) => argument.startsWith('--output-dir='));
const projectDir = resolve(projectDirArgument?.slice('--project-dir='.length) || fileURLToPath(new URL('..', import.meta.url)));
const screenshotsDir = resolve(outputDirArgument?.slice('--output-dir='.length) || join(projectDir, 'screenshots'));
const labelArgument = process.argv.find((argument) => argument.startsWith('--label='));
const label = (labelArgument?.slice('--label='.length) || 'baseline').replace(/[^a-zA-Z0-9_-]/g, '-');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const outputDir = join(screenshotsDir, `${timestamp}-${label}`);
const tempDir = join(tmpdir(), `fkretk-visual-check-${process.pid}-${Date.now()}`);
const dataDir = join(tempDir, 'data');
const backupDir = join(tempDir, 'backups');
const demoAdmin = { username: 'visual-admin', password: 'Visual-check-pass-2026!' };
const demoClient = { username: 'visual-client', email: 'visual@example.test', password: 'Visual-client-pass-2026!' };
const pageErrors = [];
const contrastViolations = [];
const accessibilityScan = process.env.FIKRATAK_AXE === '1';
let server;
let browser;
let serverOutput = '';

async function reservePort() {
  const probe = createServer();
  await new Promise((resolvePromise, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = probe.address();
  await new Promise((resolvePromise, reject) => {
    probe.close((error) => error ? reject(error) : resolvePromise());
  });
  return port;
}

async function api(baseUrl, path, { cookie, method = 'GET', body } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${method} ${path} failed (${response.status}): ${result.error || response.statusText}`);
  }
  return { result, response };
}

async function seedDemo(baseUrl) {
  const { response: setupResponse } = await api(baseUrl, '/api/setup', {
    method: 'POST',
    body: demoAdmin
  });
  const adminCookie = setupResponse.headers.get('set-cookie')?.split(';')[0];
  if (!adminCookie) throw new Error('Initial setup did not return an admin session cookie.');

  const profiles = [
    { Name: 'ريم العتيبي', Main_Username: 'reem_creator', 'Best Platform': 'Instagram', 'Username I': 'reem.inspires', 'Followers Count I': '128000', 'Username T': 'reem.shortform', 'Followers Count T': '64000', Username: 'reem.daily', 'Followers Count S': '91000', Country: 'Saudi Arabia', City: 'Riyadh', Area: 'Al Olaya', Gender: 'Female', 'Categories 1': 'Beauty', 'Categories 2': 'Lifestyle', Verified: 'Yes', Mawthouq: 'Yes' },
    { Name: 'سلمان الحربي', Main_Username: 'salman_creates', 'Best Platform': 'TikTok', 'Username T': 'salman.creates', 'Followers Count T': '512000', 'Username I': 'salman.frames', 'Followers Count I': '87000', Country: 'Saudi Arabia', City: 'Jeddah', Area: 'Al Rawdah', Gender: 'Male', 'Categories 1': 'Food', 'Categories 2': 'Travel', Verified: 'Yes' },
    { Name: 'نورة الشمري', Main_Username: 'noura_daily', 'Best Platform': 'Snapchat', Username: 'noura.daily', 'Followers Count S': '92000', 'Username I': 'noura.daily.life', 'Followers Count I': '48000', Country: 'Saudi Arabia', City: 'Riyadh', Area: 'Al Nakheel', Gender: 'Female', 'Categories 1': 'Lifestyle', 'Categories 2': 'Family' },
    { Name: 'فهد القحطاني', Main_Username: 'fahad_media', 'Best Platform': 'Instagram', 'Username I': 'fahad.media', 'Followers Count I': '1200000', 'Username T': 'fahad.motion', 'Followers Count T': '305000', Country: 'Saudi Arabia', City: 'Dammam', Area: 'Al Faisaliyah', Gender: 'Male', 'Categories 1': 'Technology', 'Categories 2': 'Gaming', Mawthouq: 'Yes' },
    { Name: 'جود المطيري', Main_Username: 'joud.studio', 'Best Platform': 'TikTok', 'Username T': 'joud.studio', 'Followers Count T': '24500', 'Username I': 'joud.studio.sa', 'Followers Count I': '18000', Country: 'Saudi Arabia', City: 'Jeddah', Area: 'Al Zahra', Gender: 'Female', 'Categories 1': 'Fashion', 'Categories 2': 'Beauty' }
  ];
  const ids = [];
  for (const profile of profiles) {
    const { result } = await api(baseUrl, '/api/influencers', {
      method: 'POST',
      cookie: adminCookie,
      body: profile
    });
    if (!result.record?.id) throw new Error(`Influencer creation returned no ID for ${profile.Name}.`);
    ids.push(result.record.id);
  }

  const todayParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const todayUtc = Date.UTC(Number(todayParts.year), Number(todayParts.month) - 1, Number(todayParts.day));
  const date = (offset) => new Date(todayUtc + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { result: campaignResult } = await api(baseUrl, '/api/campaigns', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      campaignName: 'حملة الرفاهية اليومية',
      companyName: 'علامة تجريبية',
      campaignType: 'visit',
      serviceType: 'influencer',
      startDate: date(0),
      endDate: date(14),
      targets: ids.slice(0, 4).map((id, index) => ({
        id,
        visitDate: date(index + 1),
        visitTime: `${14 + index}:00`,
        visitCity: profiles[index].City,
        visitBranch: 'فرع تجريبي',
        visitAddress: 'عنوان تجريبي للمعاينة',
        visitStatus: 'pending_confirmation'
      }))
    }
  });
  const campaign = campaignResult.campaign;
  if (!campaign?.id) throw new Error('Campaign creation returned no campaign ID.');

  const workVideos = [];
  for (let index = 1; index <= 8; index += 1) {
    const videoId = `FkrWork${String(index).padStart(4, '0')}`;
    const { result } = await api(baseUrl, '/api/company-work-videos', {
      method: 'POST',
      cookie: adminCookie,
      body: { url: `https://youtu.be/${videoId}`, title: `من أعمال فكرتك الرقمية ${index}` }
    });
    workVideos.push(result.video);
  }
  const workVideoIds = workVideos.map((video) => video.id);
  await api(baseUrl, '/api/coverage', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      url: 'https://youtu.be/SynCov00001',
      title: 'تغطية الحملة التجريبية',
      description: 'تغطية تجريبية لعرض موحّد',
      influencerId: ids[0],
      campaignId: campaign.id
    }
  });

  const { result: offerResult } = await api(baseUrl, '/api/client-catalogs', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      brandId: 'fkretk',
      clientName: 'شركة روشن',
      companyName: 'روشن',
      offerName: 'قائمة المؤثرين المقترحة',
      influencerIds: ids,
      campaignId: campaign.id,
      showCompanyWork: true,
      workVideoIds
    }
  });
  if (!offerResult.catalog?.id || !offerResult.url) throw new Error('Client offer creation returned no preview URL.');

  const { result: deliveryOfferResult } = await api(baseUrl, '/api/client-catalogs', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      brandId: 'fkretk',
      offerType: 'delivery',
      clientName: 'شركة روشن',
      companyName: 'روشن',
      offerName: 'تفاصيل التوصيل التجريبية',
      influencerIds: [ids[0]],
      campaignId: campaign.id,
      showCompanyWork: true,
      workVideoIds,
      details: {
        delivery: [{
          influencerId: ids[0],
          recipientName: 'مستلم تجريبي',
          contactPhone: '0000000000',
          mapUrl: 'https://maps.example.test/location/synthetic',
          nationalAddress: 'DEMO-0000',
          street: 'شارع تجريبي',
          city: 'الرياض',
          gift: 'حزمة عناية تجريبية'
        }]
      }
    }
  });
  if (!deliveryOfferResult.url) throw new Error('Delivery offer creation returned no preview URL.');

  const { result: visitsOfferResult } = await api(baseUrl, '/api/client-catalogs', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      brandId: 'fkretk',
      offerType: 'visits',
      clientName: 'شركة روشن',
      companyName: 'روشن',
      offerName: 'مواعيد الزيارات التجريبية',
      influencerIds: ids.slice(1, 4),
      campaignId: campaign.id,
      showCompanyWork: true,
      workVideoIds,
      details: {
        visits: ids.slice(1, 4).map((influencerId, index) => ({
          influencerId,
          visitDate: date(index + 1),
          startTime: `${15 + index}:30`,
          placeName: 'موقع تجريبي',
          branch: 'فرع تجريبي',
          city: profiles[index + 1].City,
          details: 'موعد تجريبي للمراجعة'
        }))
      }
    }
  });
  if (!visitsOfferResult.url) throw new Error('Visits offer creation returned no preview URL.');

  const { result: presentationResult } = await api(baseUrl, `/api/campaigns/${campaign.id}/presentations`, {
    method: 'POST',
    cookie: adminCookie,
    body: {
      brandId: 'fkretk',
      influencerIds: ids.slice(0, 4),
      fields: ['name', 'platform', 'username', 'visitDate', 'visitTime', 'visitCity', 'visitBranch', 'followers'],
      displayOptions: {
        showInfluencerDetails: true,
        showSocialAccounts: true,
        showFollowers: true,
        showAdditionalDetails: true,
        showCompanyWork: false
      }
    }
  });
  if (!presentationResult.url) throw new Error('Campaign presentation creation returned no URL.');

  const checkinStateUrls = { confirmed: [], already: [], noVisit: [], cancelled: [], wrongDay: [] };
  for (const state of Object.keys(checkinStateUrls)) {
    for (let index = 0; index < 4; index += 1) {
      checkinStateUrls[state].push(`/visit-checkin/${randomBytes(32).toString('base64url')}`);
    }
  }
  const checkinResults = {
    confirmed: {
      status: 'confirmed', message: 'تم تأكيد الزيارة', influencerName: profiles[0].Name,
      restaurantName: 'مطعم تجريبي', visitDate: date(0), visitTime: '15:30', visitEndTime: '16:00',
      branchName: 'فرع تجريبي', city: 'الرياض'
    },
    already: { status: 'already_confirmed', message: 'تم تأكيد الزيارة مسبقًا' },
    noVisit: { status: 'no_visit', message: 'لا توجد زيارة مؤهلة اليوم' },
    wrongDay: { status: 'wrong_day', message: 'خارج وقت الزيارة' },
    cancelled: { status: 'cancelled', message: 'الزيارة ملغاة' },
    invalid: { status: 'invalid', message: 'الكود غير صالح أو موقوف' }
  };

  return {
    admin: demoAdmin,
    client: demoClient,
    offerUrl: offerResult.url,
    deliveryOfferUrl: deliveryOfferResult.url,
    visitsOfferUrl: visitsOfferResult.url,
    campaignUrl: presentationResult.url,
    checkinResults,
    checkinStateUrls
  };
}

async function waitForServer(child, baseUrl) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Screenshot server exited early.\n${serverOutput}`);
    try {
      const response = await fetch(baseUrl);
      if (response.ok) return;
    } catch {}
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Screenshot server did not become ready.\n${serverOutput}`);
}

function connectDiagnostics(page, description) {
  page.on('pageerror', (error) => pageErrors.push(`${description}: ${error.stack || error.message}`));
  page.on('response', (response) => {
    if (response.status() >= 400 && response.status() !== 410) {
      pageErrors.push(`${description} response ${response.status()}: ${response.url()}`);
    }
  });
  page.on('console', (message) => {
    if (message.type() === 'error'
      && !/Visit check-in request failed:/.test(message.text())
      && !/net::ERR_FAILED/.test(message.text())
      && !/410 \(Gone\)|status of 410/.test(message.text())) {
      pageErrors.push(`${description} console: ${message.text()}`);
    }
  });
}

async function setTheme(context, theme, language) {
  await context.addInitScript(({ selectedTheme, selectedLanguage }) => {
    const keys = [
      'fikratak.theme',
      'fikratak.client.theme',
      'fikratak-offer-theme',
      'ryfaq-campaign-presentation-theme',
      'fikratak.showcase.theme'
    ];
    for (const key of keys) {
      try { localStorage.setItem(key, selectedTheme); } catch {}
    }
    for (const key of [
      'fikratak.language', 'fikratak.client.language', 'fikratak.showcase.language',
      'fikratak-offer-language', 'fikratak-visit-schedule-language', 'fikratak-visit-checkin-language'
    ]) {
      try { localStorage.setItem(key, selectedLanguage); } catch {}
    }
  }, { selectedTheme: theme, selectedLanguage: language });
}

async function capture(page, name, width, theme, language, targetSelector = '') {
  await page.evaluate(({ selectedTheme, selectedLanguage }) => {
    document.documentElement.dataset.theme = selectedTheme;
    document.documentElement.lang = selectedLanguage;
    document.documentElement.dir = selectedLanguage === 'ar' ? 'rtl' : 'ltr';
    if (document.body) document.body.dataset.theme = selectedTheme;
  }, { selectedTheme: theme, selectedLanguage: language });
  await page.evaluate(() => document.fonts?.ready);
  const shouldCheckContrast = accessibilityScan
    && (/^client-offer(?:-delivery|-visits)?$/.test(name) || /^visit-checkin-/.test(name));
  if (shouldCheckContrast) {
    const results = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    for (const violation of results.violations) {
      for (const node of violation.nodes) {
        const ratio = node.any.map((check) => check.data?.contrastRatio).find(Boolean)
          || node.failureSummary?.match(/contrast ratio of ([\d.]+)/i)?.[1]
          || 'unknown';
        contrastViolations.push({
          page: `${name} (${width}px, ${language}, ${theme})`,
          selector: node.target.join(' '),
          ratio,
          summary: node.failureSummary || violation.help
        });
      }
    }
  }
  await page.evaluate(async () => {
    const scrollStep = Math.max(300, window.innerHeight * 0.75);
    for (let top = 0; top < document.documentElement.scrollHeight; top += scrollStep) {
      window.scrollTo(0, top);
      await new Promise((resolvePromise) => requestAnimationFrame(resolvePromise));
    }
    window.scrollTo(0, 0);
    await new Promise((resolvePromise) => requestAnimationFrame(resolvePromise));
  });
  if (targetSelector) await page.locator(targetSelector).scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const fileName = `${name}-${width}-${language}-${theme}.png`;
  await page.screenshot({
    path: join(outputDir, fileName),
    fullPage: true,
    animations: 'disabled'
  });
  return fileName;
}

async function loginAdmin(page, credentials) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-username').fill(credentials.username);
  await page.locator('#login-password').fill(credentials.password);
  await page.locator('#login-form button[type="submit"]').click();
  await page.locator('#app-shell').waitFor({ state: 'visible', timeout: 15000 });
}

async function captureAdminSection(page, screenshots, tabId, sectionId, name, width, theme, language) {
  const tab = page.locator(`#${tabId}`);
  if (!(await tab.count())) return;
  if (width <= 850 && !(await tab.isVisible())) await page.locator('.mobile-drawer-trigger').click();
  if (!(await tab.isVisible())) return;
  await tab.click();
  await page.locator(`#${sectionId}`).waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(300);
  if (width <= 850) {
    await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
      input.checked = false;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  screenshots.push({
    file: await capture(page, name, width, theme, language),
    title: `${name} · ${width}px · ${language} · ${theme}`
  });
  if (name === 'client-presentations' && language === 'ar' && theme === 'light') {
    const trigger = page.locator('.fk-action-menu-trigger').first();
    if (await trigger.count()) {
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const menuId = await trigger.getAttribute('aria-controls');
      const menu = page.locator(`#${menuId}`);
      await menu.waitFor({ state: 'visible' });
      const file = `client-presentation-action-menu-${width}-${language}-${theme}.png`;
      await page.screenshot({ path: join(outputDir, file), animations: 'disabled' });
      screenshots.push({ file, title: `قائمة إجراءات العرض · ${width}px · ${language} · ${theme}` });
      await page.keyboard.press('Escape');
    }
  }
}

async function verifyDatabasePolish(page, width) {
  const selectRow = page.locator('.database-row-select').first();
  if (!(await selectRow.count())) return;
  const layout = await page.locator('#table-wrap').evaluate((table) => {
    const rows = [...table.querySelectorAll('tbody tr')].map((row) => row.getBoundingClientRect());
    const styles = getComputedStyle(table);
    return {
      rowHeight: rows[0]?.height || 0,
      maxHeight: styles.maxHeight,
      tableWidth: table.querySelector('table').getBoundingClientRect().width,
      wrapWidth: table.getBoundingClientRect().width,
      wrapBottom: table.getBoundingClientRect().bottom,
      lastRowBottom: rows.at(-1)?.bottom || 0,
      rowsDoNotOverlap: rows.every((row, index) => index === 0 || row.top >= rows[index - 1].bottom),
      accountsFit: [...table.querySelectorAll('.database-accounts .database-account')].every((account) => {
        const accountRect = account.getBoundingClientRect();
        const rowRect = account.closest('tr').getBoundingClientRect();
        const accounts = account.parentElement;
        return accountRect.left >= rowRect.left - 1 && accountRect.right <= rowRect.right + 1
          && account.scrollWidth <= account.clientWidth + 1
          && accounts.scrollWidth <= accounts.clientWidth + 1;
      })
    };
  });
  if (width <= 560) {
    if (layout.maxHeight !== 'none' || layout.tableWidth > layout.wrapWidth + 1
      || layout.lastRowBottom > layout.wrapBottom + 1 || !layout.rowsDoNotOverlap || !layout.accountsFit) {
      throw new Error(`Mobile influencer table overflows or overlaps: ${JSON.stringify(layout)}`);
    }
  } else if (layout.rowHeight > 60) {
    throw new Error(`Influencer table row is ${Math.round(layout.rowHeight)}px tall; expected a compact 56px row.`);
  }
  await selectRow.check();
  await page.locator('#database-bulk-actions:not([hidden])').waitFor({ state: 'visible' });
  await page.locator('.database-column-panel > summary').click();
  const accountsColumn = page.locator('[data-database-column="accounts"]').first();
  const accountsToggle = page.locator('[data-database-column-toggle="accounts"]');
  await accountsToggle.uncheck();
  await accountsColumn.waitFor({ state: 'hidden' });
  await accountsToggle.check();
  await page.waitForTimeout(100);
  const columnState = await accountsColumn.evaluate((column) => ({
    hidden: column.hidden,
    checked: document.querySelector('[data-database-column-toggle="accounts"]').checked,
    preference: localStorage.getItem('fikratak.database.columns')
  }));
  if (columnState.hidden) throw new Error(`Column visibility failed to restore: ${JSON.stringify(columnState)}`);
  await page.locator('#search-input').fill('ريم');
  await page.locator('#database-active-filters button').first().waitFor({ state: 'visible' });
  await page.locator('#search-input').fill('');
  await page.locator('#database-clear-selection').click();
  await page.locator('#database-bulk-actions[hidden]').waitFor({ state: 'attached' });
}

async function loginShowcase(page, credentials) {
  await page.goto(`${baseUrl}/showcase`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form input[type="email"]').fill(credentials.email);
  await page.locator('#login-form input[type="password"]').fill(credentials.password);
  await page.locator('#login-form button[type="submit"]').click();
  await page.locator('#client-view').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#creator-grid .creator-card').first().waitFor({ state: 'visible', timeout: 15000 });
}

async function verifyClientPrintDisabled(page, description) {
  const printControlCount = await page.locator('#pdf-button, #print-catalog, #print-offers, #print-presentation').count();
  if (printControlCount) throw new Error(`${description} still exposes a print/PDF control.`);

  await page.emulateMedia({ media: 'print' });
  const printState = await page.evaluate(() => ({
    message: getComputedStyle(document.body, '::after').content,
    messageDisplay: getComputedStyle(document.body, '::after').display,
    visibleElements: [...document.body.querySelectorAll('*')]
      .filter((element) => getComputedStyle(element).display !== 'none')
      .map((element) => element.id || element.tagName.toLowerCase())
  }));
  await page.emulateMedia({ media: 'screen' });

  if (printState.message !== '"هذا العرض غير متاح للطباعة"' || printState.messageDisplay !== 'block'
    || printState.visibleElements.length) {
    throw new Error(`${description} does not suppress browser printing: ${JSON.stringify(printState)}`);
  }
}

async function writeContactSheet(files) {
  const cards = files.map(({ file, title }) => `
    <figure><figcaption>${title}</figcaption><a href="${file}"><img src="${file}" alt="${title}" loading="lazy"></a></figure>`).join('');
  const document = `<!doctype html>
<html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FKRETK visual screenshots · ${label}</title>
<style>
  *{box-sizing:border-box}body{margin:0;padding:24px;font:16px/1.6 "Segoe UI",sans-serif;background:#f3f6f9;color:#14232d}
  h1{margin:0 0 8px}p{margin:0 0 24px;color:#516473}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,520px),1fr));gap:20px}
  figure{margin:0;padding:12px;border:1px solid #dce3e8;border-radius:12px;background:white;box-shadow:0 5px 18px #14232d12}
  figcaption{margin-bottom:8px;font-weight:700}img{display:block;width:100%;height:auto;border:1px solid #dce3e8;border-radius:8px}
</style><h1>لقطات FKRETK — ${label}</h1><p>للمقارنة البصرية: افتح الصورتين للصفحة نفسها بأبعاد 1440 و390 وبالوضعين الفاتح والداكن.</p>
<main class="grid">${cards}</main></html>`;
  await writeFile(join(outputDir, 'index.html'), document, 'utf8');
}

let baseUrl = '';
try {
  const port = await reservePort();
  baseUrl = `http://127.0.0.1:${port}`;
  await mkdir(outputDir, { recursive: true });
  server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: projectDir,
    env: {
      ...process.env,
      PORT: String(port),
      FIKRATAK_HOST: '127.0.0.1',
      FIKRATAK_DATA_DIR: dataDir,
      FIKRATAK_BACKUP_DIR: backupDir,
      FIKRATAK_LINK_KEY: randomBytes(32).toString('base64url'),
      NODE_ENV: 'development'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });
  await waitForServer(server, baseUrl);
  const routes = await seedDemo(baseUrl);
  browser = await chromium.launch({ headless: true });

  const screenshots = [];
  const checkinScreenshotIndexes = { confirmed: 0, already: 0, noVisit: 0, cancelled: 0, wrongDay: 0 };
  for (const width of [1440, 390]) {
    for (const language of ['ar']) {
      for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        deviceScaleFactor: 1,
        isMobile: width === 390,
        hasTouch: width === 390
      });
      await context.route('https://i.ytimg.com/vi/**/hqdefault.jpg', (route) => route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#0A2A4D"/><circle cx="520" cy="72" r="118" fill="#F78E1E" opacity=".8"/><path d="M288 126v108l92-54z" fill="#fff"/><text x="32" y="324" fill="#fff" font-family="sans-serif" font-size="24">FKRETK · SYNTHETIC DEMO</text></svg>'
      }));
      const checkinResultsByToken = new Map();
      const failedCheckinTokens = new Set();
      for (const [state, urls] of Object.entries(routes.checkinStateUrls)) {
        urls.forEach((url) => checkinResultsByToken.set(url.split('/').pop(), routes.checkinResults[state]));
      }
      checkinResultsByToken.set('X'.repeat(43), routes.checkinResults.invalid);
      failedCheckinTokens.add('Y'.repeat(43));
      await context.route('**/api/public-visit-checkin/**', (route) => {
        const token = new URL(route.request().url()).pathname.split('/').pop();
        if (failedCheckinTokens.has(token)) return route.abort('failed');
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify(checkinResultsByToken.get(token) || routes.checkinResults.invalid)
        });
      });
      await setTheme(context, theme, language);

      const adminPage = await context.newPage();
      connectDiagnostics(adminPage, `admin ${width} ${theme}`);
      await adminPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await adminPage.locator('#login-form').waitFor({ state: 'visible' });
      screenshots.push({
        file: await capture(adminPage, 'admin-login', width, theme, language),
        title: `تسجيل الدخول · ${width}px · ${language} · ${theme}`
      });
      await loginAdmin(adminPage, routes.admin);
      screenshots.push({
        file: await capture(adminPage, 'admin-dashboard', width, theme, language),
        title: `لوحة الإدارة · ${width}px · ${language} · ${theme}`
      });
      for (const [tabId, sectionId, name] of [
        ['lookup-tab', 'lookup-section', 'influencer-lookup'],
        ['database-tab', 'database-section', 'influencer-database'],
        ['influencer-photos-tab', 'influencer-photos-section', 'influencer-photos'],
        ['campaigns-tab', 'campaigns-section', 'campaign-management'],
        ['coverage-tab', 'coverage-section', 'coverage'],
        ['company-work-videos-tab', 'company-work-videos-section', 'company-work-videos'],
        ['client-prep-tab', 'client-prep-section', 'client-presentations'],
        ['audit-tab', 'audit-section', 'audit-report'],
        ['account-conflicts-tab', 'account-conflicts-section', 'account-conflicts-report'],
        ['about-tab', 'about-section', 'about']
      ]) {
        await captureAdminSection(adminPage, screenshots, tabId, sectionId, name, width, theme, language);
        if (tabId === 'client-prep-tab') {
          for (const [brand, brandLabel] of [['fkretk', 'فكرتك'], ['ryfaq', 'رفاق']]) {
            for (const [offerType, typeLabel] of [
              ['prospective', 'محتمل'], ['visits', 'زيارات'], ['delivery', 'توصيل']
            ]) {
              await adminPage.locator(`[data-catalog-brand="${brand}"]`).click();
              await adminPage.locator(`[data-catalog-type="${offerType}"]`).click();
              await adminPage.locator('#catalog-company-name').fill(`لقطة ${brandLabel} ${typeLabel}`);
              const file = await capture(adminPage, `offer-create-${brand}-${offerType}`, width, theme, language);
              screenshots.push({ file, title: `إنشاء عرض ${typeLabel} · ${brandLabel} · ${width}px · ${language} · ${theme}` });
            }
          }
          await adminPage.locator('[data-catalog-brand="fkretk"]').click();
          await adminPage.locator('[data-catalog-type="visits"]').click();
          await adminPage.locator('#catalog-company-name').fill('معاينة نتيجة الشيت');
          await adminPage.locator('#catalog-excel-file').setInputFiles({
            name: 'offer-sheet-preview.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            buffer: createXlsxWorkbook(
              ['Username', 'تاريخ الزيارة', 'الموعد', 'وقت النهاية', 'المكان'],
              [['reem.inspires', '2026-12-20', '14:30', '15:00', 'علامة تجريبية']]
            )
          });
          await adminPage.locator('#catalog-import-preview').getByText(/المطابق:\s*1/).waitFor({ timeout: 15000 });
          const previewFile = await capture(adminPage, 'offer-sheet-preview', width, theme, language);
          screenshots.push({ file: previewFile, title: `معاينة رفع الشيت الموحد · ${width}px · ${language} · ${theme}` });
          await adminPage.locator('#catalog-import-preview').getByRole('button', { name: /إلغاء المعاينة/ }).click();
          await adminPage.locator('#catalog-company-name').fill('');
          await adminPage.locator('[data-catalog-brand="fkretk"]').click();
          await adminPage.locator('[data-catalog-type="prospective"]').click();
        }
        if (tabId === 'database-tab' && width <= 850) await verifyDatabasePolish(adminPage, width);
      }
      if (width <= 850) await adminPage.locator('.mobile-drawer-trigger').click();
      await adminPage.locator('#users-button').click();
      await adminPage.locator('#users-dialog[open]').waitFor({ state: 'visible', timeout: 10000 });
      await adminPage.waitForTimeout(300);
      screenshots.push({
        file: await capture(adminPage, 'system-users-settings', width, theme, language),
        title: `إعدادات النظام والمستخدمون · ${width}px · ${language} · ${theme}`
      });
      await adminPage.locator('#close-users-dialog').click();
      if (width <= 850) {
        await adminPage.locator('#mobile-sidebar-toggle').evaluate((input) => { input.checked = false; });
        await adminPage.locator('.mobile-drawer-trigger').click();
      }
      await adminPage.locator('#dashboard-tab').click();
      if (width <= 850) {
        await adminPage.locator('#mobile-sidebar-toggle').evaluate((input) => { input.checked = false; });
      }
      await adminPage.locator('#backup-panel').waitFor({ state: 'visible', timeout: 10000 });
      screenshots.push({
        file: await capture(adminPage, 'system-backup-settings', width, theme, language),
        title: `النسخ الاحتياطي وإعدادات النظام · ${width}px · ${language} · ${theme}`
      });
      const clientsPage = await context.newPage();
      connectDiagnostics(clientsPage, `client account management ${width} ${theme}`);
      await clientsPage.goto(`${baseUrl}/client-accounts.html`, { waitUntil: 'domcontentloaded' });
      await clientsPage.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor({ state: 'visible', timeout: 15000 });
      screenshots.push({
        file: await capture(clientsPage, 'legacy-client-account-route-410', width, theme, language),
        title: `مسار حسابات العملاء القديم 410 · ${width}px · ${language} · ${theme}`
      });
      await clientsPage.close();

      await context.clearCookies();
      const clientPage = await context.newPage();
      connectDiagnostics(clientPage, `client offer ${width} ${theme}`);
      await clientPage.goto(new URL(routes.offerUrl, baseUrl).href, { waitUntil: 'domcontentloaded' });
      await clientPage.locator('.offer-card').first().waitFor({ state: 'visible', timeout: 15000 });
      const offerDomChecks = await clientPage.evaluate(() => ({
        logoVisible: (() => { const el = document.querySelector('#offer-logo-frame'); const img = document.querySelector('#offer-logo'); return el && img && !el.hidden && img.complete && img.naturalWidth > 0; })(),
        flagCount: document.querySelectorAll('.offer-country-flag img').length,
        socialLinks: [...document.querySelectorAll('.offer-social-handle[href]')].map((link) => link.href),
        platformIcons: [...document.querySelectorAll('.offer-platform-icon')].map((node) => node.innerHTML),
        badges: document.querySelectorAll('.fk-badge').length,
        cityChip: document.querySelectorAll('.offer-chip').length,
        emptyStats: [...document.querySelectorAll('.offer-stat strong')].some((node) => !node.textContent.trim()),
        printControls: document.querySelectorAll('#print-catalog,#print-offers,#print-presentation,.print-only').length
      }));
      if (!offerDomChecks.logoVisible) throw new Error(`Offer logo missing or clipped at ${width}px ${theme}.`);
      if (!offerDomChecks.flagCount) throw new Error(`Offer country flag missing at ${width}px ${theme}.`);
      if (!offerDomChecks.socialLinks.length || offerDomChecks.socialLinks.some((href) => !/^https:\/\/(?:www\.)?(?:instagram\.com|tiktok\.com|snapchat\.com)/.test(href))) throw new Error(`Offer account links are invalid at ${width}px ${theme}.`);
      if (offerDomChecks.platformIcons.length < 3 || offerDomChecks.platformIcons.some((html) => !html.includes('<svg'))) {
        throw new Error(`Offer platform icons are missing at ${width}px ${theme}: ${JSON.stringify(offerDomChecks.platformIcons)}.`);
      }
      if (!offerDomChecks.badges) throw new Error(`Offer FKBadge data missing at ${width}px ${theme}.`);
      if (!offerDomChecks.cityChip) throw new Error(`Offer city/category details missing at ${width}px ${theme}.`);
      if (offerDomChecks.emptyStats) throw new Error(`Offer statistics contain an empty value at ${width}px ${theme}.`);
      if (offerDomChecks.printControls) throw new Error(`Offer exposes a prohibited print control at ${width}px ${theme}.`);
      const logoContrast = await clientPage.evaluate(() => {
        const ratio = (a, b) => {
          const luminance = (color) => {
            const channels = color.match(/\d+/g).slice(0, 3).map((value) => Number(value) / 255)
              .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
          };
          const values = [luminance(a), luminance(b)].sort((left, right) => right - left);
          return (values[0] + 0.05) / (values[1] + 0.05);
        };
        return ratio('rgb(255, 255, 255)', 'rgb(45, 130, 196)');
      });
      if (logoContrast < 3) throw new Error(`Offer logo contrast is below 3:1 at ${width}px ${theme}.`);
      const summaryOverlap = await clientPage.evaluate(() => {
        const summary = document.querySelector('.offer-decision-summary');
        const cards = [...document.querySelectorAll('.offer-card')];
        if (!summary || !cards.length) return false;
        window.scrollTo(0, document.documentElement.scrollHeight);
        const summaryRect = summary.getBoundingClientRect();
        const lastCardRect = cards.at(-1).getBoundingClientRect();
        return lastCardRect.bottom > summaryRect.top && lastCardRect.top < summaryRect.bottom;
      });
      if (summaryOverlap) throw new Error(`Decision bar overlaps an offer card at ${width}px ${theme}.`);
      await clientPage.evaluate(() => window.scrollTo(0, 0));
      screenshots.push({
        file: await capture(clientPage, 'client-offer', width, theme, language),
        title: `عرض المؤثرين للعميل · ${width}px · ${language} · ${theme}`
      });
      const decisionCards = clientPage.locator('.offer-card');
      if (await decisionCards.count() >= 2) {
        const firstDecision = decisionCards.nth(0);
        const secondDecision = decisionCards.nth(1);
        await firstDecision.locator('[data-action="accept"]').click();
        await firstDecision.locator('.offer-decision-state.accepted').waitFor();
        screenshots.push({
          file: await capture(clientPage, 'client-offer-after-accept', width, theme, language),
          title: `المحتمل بعد القبول · ${width}px · ${language} · ${theme}`
        });
        await secondDecision.locator('[data-action="reject"]').click();
        await secondDecision.locator('.offer-decision-state.rejected').waitFor();
        screenshots.push({
          file: await capture(clientPage, 'client-offer-after-reject', width, theme, language),
          title: `المحتمل بعد الرفض · ${width}px · ${language} · ${theme}`
        });
        await firstDecision.locator('[data-action="revert"]').click();
        await firstDecision.locator('[data-action="accept"]').waitFor();
        screenshots.push({
          file: await capture(clientPage, 'client-offer-after-revert', width, theme, language),
          title: `المحتمل بعد التراجع · ${width}px · ${language} · ${theme}`
        });
        await secondDecision.locator('[data-action="revert"]').click();
        await secondDecision.locator('[data-action="reject"]').waitFor();
      }
      const portfolioCount = await clientPage.locator('.offer-company-work .offer-portfolio-card').count();
      if (portfolioCount !== 8
        || await clientPage.locator('.offer-company-work .offer-portfolio-arrow').count() !== 2
        || await clientPage.locator('.offer-company-work .offer-portfolio-dot').count() !== 8) {
        throw new Error(`Selected company-work carousel controls are missing at ${width}px ${theme}.`);
      }
      await clientPage.locator('.offer-company-work .offer-portfolio-arrow').last().click();
      screenshots.push({
        file: await capture(clientPage, 'client-offer-work-library', width, theme, language, '.offer-company-work'),
        title: `من أعمال فكرتك الرقمية · ${width}px · ${language} · ${theme}`
      });

      for (const [offerType, offerUrl, title] of [
        ['delivery', routes.deliveryOfferUrl, 'عرض التوصيل'],
        ['visits', routes.visitsOfferUrl, 'عرض الزيارات']
      ]) {
        const typedOfferPage = await context.newPage();
        connectDiagnostics(typedOfferPage, `${offerType} offer ${width} ${theme}`);
        await typedOfferPage.goto(new URL(offerUrl, baseUrl).href, { waitUntil: 'domcontentloaded' });
        try {
          await typedOfferPage.locator('.offer-card, .offer-delivery-card').first()
            .waitFor({ state: 'visible', timeout: 15000 });
        } catch {
          throw new Error(`${offerType} offer did not render: ${await typedOfferPage.locator('#offer-app').innerText()}`);
        }
        if (offerType === 'visits') {
          const visitFormat = await typedOfferPage.evaluate(() => ({
            isoDateVisible: [...document.querySelectorAll('.offer-day-date,.offer-time')].some((node) => /\b\d{4}-\d{2}-\d{2}\b/.test(node.textContent)),
            timeText: [...document.querySelectorAll('.offer-time')].map((node) => node.textContent).join(' '),
            dayCount: document.querySelectorAll('.offer-day-button').length,
            dayTitles: [...document.querySelectorAll('.offer-day-title')].every((node) => Boolean(node.textContent.trim())),
            times: [...document.querySelectorAll('.offer-time')].every((node) => Boolean(node.textContent.trim()))
          }));
          if (visitFormat.isoDateVisible) throw new Error(`Visit date is displayed as ISO at ${width}px ${theme}.`);
          if (visitFormat.timeText && !/(?:ص|م|AM|PM)/i.test(visitFormat.timeText)) throw new Error(`Visit time is not in 12-hour format at ${width}px ${theme}.`);
          if (visitFormat.dayCount < 2 || !visitFormat.dayTitles || !visitFormat.times) throw new Error(`Visit day strip or timeline data is incomplete at ${width}px ${theme}.`);
        } else {
          const deliveryFields = await typedOfferPage.evaluate(() => {
            const rows = [...document.querySelectorAll('.offer-detail-row')];
            const text = rows.map((row) => row.innerText).join('\n');
            return {
              fullRows: ['اسم المستلم', 'رقم هاتف المستلم', 'الموقع', 'العنوان الوطني', 'الشارع', 'مدينة التوصيل']
                .every((label) => text.includes(label)),
              gift: Boolean(document.querySelector('.offer-gift-block h3')?.textContent.trim()),
              copyButton: Boolean(document.querySelector('.offer-copy-block .offer-copy'))
            };
          });
          if (!deliveryFields.fullRows || !deliveryFields.gift || !deliveryFields.copyButton) {
            throw new Error(`Delivery fields, gift, or copy controls are incomplete at ${width}px ${theme}.`);
          }
        }
        screenshots.push({
          file: await capture(typedOfferPage, `client-offer-${offerType}`, width, theme, language),
          title: `${title} · ${width}px · ${language} · ${theme}`
        });
        await typedOfferPage.close();
      }

      for (const [state, expected] of [
        ['confirmed', 'confirmed'], ['already', 'already_confirmed'],
        ['noVisit', 'no_visit'], ['wrongDay', 'wrong_day'], ['cancelled', 'cancelled']
      ]) {
        const visitCheckinPage = await context.newPage();
        connectDiagnostics(visitCheckinPage, `check-in ${state} ${width} ${theme}`);
        const checkinUrl = routes.checkinStateUrls[state][checkinScreenshotIndexes[state]++];
        await visitCheckinPage.goto(new URL(checkinUrl, baseUrl).href, { waitUntil: 'domcontentloaded' });
        await visitCheckinPage.locator('#checkin-status').waitFor({ state: 'visible', timeout: 15000 });
        await visitCheckinPage.waitForFunction(() =>
          document.querySelector('#checkin-status')?.textContent !== 'جارٍ التحقق من الزيارة…');
        if (theme === 'dark') await visitCheckinPage.locator('#checkin-theme-toggle').click();
        const checkinChecks = await visitCheckinPage.evaluate((expectedStatus) => ({
          logo: (() => { const img = document.querySelector('#checkin-logo'); return img.complete && img.naturalWidth > 0; })(),
          state: document.querySelector('#checkin-status')?.dataset.state,
          details: document.querySelector('#checkin-details')?.innerText || '',
          place: document.querySelector('#checkin-place')?.textContent || '',
          name: document.querySelector('#checkin-name')?.textContent || ''
        }), expected);
        if (!checkinChecks.logo || checkinChecks.state !== expected) {
          throw new Error(`Check-in ${state} status/logo did not match at ${width}px ${theme}: ${JSON.stringify(checkinChecks)}.`);
        }
        if (state === 'confirmed'
          && (!checkinChecks.name || !checkinChecks.place || !/التاريخ/.test(checkinChecks.details) || !/وقت الزيارة/.test(checkinChecks.details))) {
          throw new Error(`Confirmed check-in is missing creator, place, date, or time at ${width}px ${theme}: ${JSON.stringify(checkinChecks)}.`);
        }
        const checkinLogoContrast = await visitCheckinPage.evaluate(() => {
          const channels = [255, 255, 255].map((value) => value / 255);
          const whiteLuminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
          const blue = [45, 130, 196].map((value) => value / 255)
            .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          const blueLuminance = 0.2126 * blue[0] + 0.7152 * blue[1] + 0.0722 * blue[2];
          return (whiteLuminance + 0.05) / (blueLuminance + 0.05);
        });
        if (checkinLogoContrast < 3) throw new Error(`Check-in logo contrast is below 3:1 at ${width}px ${theme}.`);
        screenshots.push({
          file: await capture(visitCheckinPage, `visit-checkin-${state}`, width, theme, language),
          title: `المسح · ${state} · ${width}px · ${language} · ${theme}`
        });
        await visitCheckinPage.close();
      }
      for (const [state, token] of [['invalid', 'X'.repeat(43)], ['network-error', 'Y'.repeat(43)]]) {
        const invalidCheckinPage = await context.newPage();
        connectDiagnostics(invalidCheckinPage, `check-in ${state} ${width} ${theme}`);
        await invalidCheckinPage.goto(`${baseUrl}/visit-checkin/${token}`, { waitUntil: 'domcontentloaded' });
        await invalidCheckinPage.waitForFunction(() => document.querySelector('#checkin-status')?.dataset.state === 'invalid');
        if (theme === 'dark') await invalidCheckinPage.locator('#checkin-theme-toggle').click();
        const logoLoaded = await invalidCheckinPage.locator('#checkin-logo').evaluate((img) => img.complete && img.naturalWidth > 0);
        if (!logoLoaded) throw new Error(`Check-in logo did not load for ${state} at ${width}px ${theme}.`);
        screenshots.push({
          file: await capture(invalidCheckinPage, `visit-checkin-${state}`, width, theme, language),
          title: `المسح · ${state} · ${width}px · ${language} · ${theme}`
        });
        await invalidCheckinPage.close();
      }

      const showcasePage = await context.newPage();
      connectDiagnostics(showcasePage, `client showcase ${width} ${theme}`);
      await showcasePage.goto(`${baseUrl}/showcase`, { waitUntil: 'domcontentloaded' });
      await showcasePage.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor({ state: 'visible', timeout: 15000 });
      screenshots.push({
        file: await capture(showcasePage, 'legacy-client-showcase-route-410', width, theme, language),
        title: `مسار معرض العميل القديم 410 · ${width}px · ${language} · ${theme}`
      });

      await context.clearCookies();
      const oldPortalPage = await context.newPage();
      connectDiagnostics(oldPortalPage, `legacy portal ${width} ${theme}`);
      await oldPortalPage.goto(`${baseUrl}/portal`, { waitUntil: 'domcontentloaded' });
      await oldPortalPage.locator('h1').waitFor({ state: 'visible', timeout: 15000 });
      screenshots.push({
        file: await capture(oldPortalPage, 'legacy-portal-410', width, theme, language),
        title: `بوابة قديمة متوقفة · ${width}px · ${language} · ${theme}`
      });

      await context.close();
      }
    }
  }

  await writeContactSheet(screenshots);
  console.log(`Captured ${screenshots.length} screenshots in ${outputDir}`);
  console.log(`Open ${join(outputDir, 'index.html')} to review and compare the pages.`);
  if (pageErrors.length) {
    console.error(`Browser reported ${pageErrors.length} error(s):\n${pageErrors.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log('No browser console errors or uncaught page errors were detected.');
  }
  if (accessibilityScan) {
    console.log(`Color contrast: ${contrastViolations.length} violation(s).`);
    for (const violation of contrastViolations) {
      console.log(`${violation.page} | ${violation.selector} | ${violation.ratio}: ${violation.summary}`);
    }
    if (contrastViolations.length) process.exitCode = 1;
  }
} catch (error) {
  console.error(error);
  if (pageErrors.length) console.error(`Browser reported ${pageErrors.length} error(s):\n${pageErrors.join('\n')}`);
  if (serverOutput) console.error(`Screenshot server output:\n${serverOutput}`);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) {
    server.kill();
    await Promise.race([
      once(server, 'exit'),
      new Promise((resolvePromise) => setTimeout(resolvePromise, 5000))
    ]);
  }
  await rm(tempDir, { recursive: true, force: true });
}
