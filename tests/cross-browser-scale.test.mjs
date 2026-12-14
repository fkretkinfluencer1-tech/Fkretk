import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright';

const projectDir = new URL('..', import.meta.url);
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-cross-browser-'));
const dataDir = join(tempDir, 'data');
await mkdir(dataDir, { recursive: true });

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
    FIKRATAK_BACKUP_DIR: join(tempDir, 'backups')
  },
  stdio: ['ignore', 'ignore', 'pipe']
});
let serverErrors = '';
server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });

const baseUrl = `http://127.0.0.1:${port}`;
const adminPassword = 'Cross-browser-admin-pass-2026!';

async function request(path, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch {}
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return { response, payload };
}

async function createFixtures() {
  let ready = false;
  for (let attempt = 0; attempt < 300 && !ready; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Cross-browser server stopped: ${serverErrors}`);
    try { ready = (await fetch(baseUrl)).status === 200; } catch {}
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Cross-browser server did not start: ${serverErrors}`);

  const setup = await request('/api/setup', {
    method: 'POST',
    body: { username: 'cross-browser-admin', password: adminPassword }
  });
  assert.equal(setup.response.status, 201);
  const cookie = setup.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);

  const editor = await request('/api/users', {
    method: 'POST', cookie,
    body: { username: 'cross-browser-editor', role: 'editor', password: 'Cross-browser-editor-pass-2026!' }
  });
  const viewer = await request('/api/users', {
    method: 'POST', cookie,
    body: { username: 'cross-browser-viewer', role: 'viewer', password: 'Cross-browser-viewer-pass-2026!' }
  });

  const influencerResponse = await request('/api/influencers', {
    method: 'POST', cookie,
    body: { Name: 'Synthetic Cross Browser Creator', 'Username I': 'cross_browser_creator', 'Followers Count I': '15000' }
  });
  const influencerId = influencerResponse.payload.record.id;
  const completedCreator = await request('/api/influencers', {
    method: 'POST', cookie,
    body: { Name: 'Synthetic Completed Visit Creator', 'Username T': 'completed_visit_creator', 'Followers Count T': '22000' }
  });
  const completedCreatorId = completedCreator.payload.record.id;

  const rows = Array.from({ length: 2998 }, (_, index) => {
    const suffix = String(index + 1).padStart(4, '0');
    return {
      Name: `Synthetic Browser Scale ${suffix}`,
      'Username Tiktok': `browser_scale_${suffix}`,
      'Followers Count T': String(10000 + index)
    };
  });
  const importBody = {
    rows,
    fileName: 'synthetic-browser-scale.csv',
    fileBase64: Buffer.from('synthetic browser scale fixture').toString('base64')
  };
  const preview = await request('/api/import/preview', { method: 'POST', cookie, body: importBody });
  assert.equal(preview.payload.preview.integrity.creates, 2998);
  const imported = await request('/api/import', {
    method: 'POST', cookie,
    body: { ...importBody, previewId: preview.payload.preview.previewId, confirmAllNew: true }
  });
  assert.equal(imported.payload.created, 2998);
  const matrixCatalog = await request('/api/client-catalogs', {
    method: 'POST', cookie,
    body: {
      brandId: 'fkretk', companyName: 'Synthetic Cross Browser Company',
      offerName: 'Synthetic Cross Browser Offer', influencerIds: [influencerId],
      showCompanyWork: false, workVideoIds: []
    }
  });
  const matrixCatalogToken = matrixCatalog.payload.url.split('/').at(-1);

  const riyadhDateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const riyadhToday = `${riyadhDateParts.year}-${riyadhDateParts.month}-${riyadhDateParts.day}`;
  const campaign = await request('/api/campaigns', {
    method: 'POST', cookie,
    body: {
      campaignName: 'Synthetic Cross Browser Visits',
      companyName: 'Synthetic Cross Browser Visits Company',
      campaignType: 'visit', serviceType: 'influencer',
      startDate: riyadhToday, endDate: riyadhToday,
      targets: [
        {
          id: influencerId, visitDate: riyadhToday, visitTime: '15:00',
          visitCity: 'Riyadh', visitBranch: 'Synthetic branch',
          visitStatus: 'pending_confirmation'
        },
        {
          id: completedCreatorId, visitDate: riyadhToday, visitTime: '15:00',
          visitCity: 'Riyadh', visitBranch: 'Synthetic branch',
          visitStatus: 'completed'
        }
      ]
    }
  });
  const presentation = await request(`/api/campaigns/${campaign.payload.campaign.id}/presentations`, {
    method: 'POST', cookie,
    body: {
      brandId: 'fkretk',
      clientName: 'Synthetic Cross Browser Client',
      clientCompany: 'Synthetic Cross Browser Visits Company',
      influencerIds: [influencerId, completedCreatorId],
      fields: ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch'],
      presentationMode: 'visits',
      headerTitle: 'Synthetic Visit Schedule',
      packageVisitsCount: 10,
      displayOptions: {
        showInfluencerDetails: false, showSocialAccounts: false, showFollowers: false,
        showAdditionalDetails: false, showCompanyWork: false
      },
      companyWorkVideoIds: [],
      videoReferences: []
    }
  });

  return {
    cookie,
    users: [
      { username: 'cross-browser-admin', password: adminPassword, role: 'admin' },
      { username: 'cross-browser-editor', password: 'Cross-browser-editor-pass-2026!', role: 'editor' },
      { username: 'cross-browser-viewer', password: 'Cross-browser-viewer-pass-2026!', role: 'viewer' }
    ],
    catalogUrl: `${baseUrl}/client/${matrixCatalogToken}`,
    visitUrl: new URL(presentation.payload.url, baseUrl).href
  };
}

function watchPage(page, label) {
  const diagnostics = {
    label, consoleErrors: [], pageErrors: [], failedRequests: [], failedResources: [], httpErrors: [],
    internalApi404s: []
  };
  page.on('console', (message) => {
    const location = JSON.stringify(message.location());
    const removedLegacyConsole = /410 \(Gone\)|410/.test(message.text())
      && /portal(?:\.html)?|client-accounts(?:\.html)?/.test(location);
    if (message.type() === 'error' && !removedLegacyConsole) {
      diagnostics.consoleErrors.push(`${message.text()} @ ${location}`);
    }
  });
  page.on('pageerror', (error) => diagnostics.pageErrors.push(error.message));
  page.on('requestfailed', (request) => {
    const errorText = request.failure()?.errorText || 'failed';
    if (errorText === 'net::ERR_ABORTED'
      || errorText === 'NS_BINDING_ABORTED'
      || errorText === 'NS_BINDING_CANCELLED') return;
    diagnostics.failedRequests.push(`${request.method()} ${request.url()}: ${errorText}`);
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    const removedLegacyPage = response.status() === 410
      && url.pathname.match(/^\/(?:portal(?:\.html)?|client-accounts(?:\.html)?)$/);
    if (response.status() >= 400 && !removedLegacyPage) diagnostics.httpErrors.push(`${response.status()} ${response.url()}`);
    if (response.status() === 404 && url.pathname.startsWith('/api/')) {
      diagnostics.internalApi404s.push(`${response.status()} ${url.pathname}`);
    }
    if (response.status() >= 400 && !response.url().includes('/api/') && !removedLegacyPage) {
      diagnostics.failedResources.push(`${response.status()} ${response.url()}`);
    }
  });
  return diagnostics;
}

async function longTaskStats(page) {
  return page.evaluate(() => {
    const tasks = window.__matrixLongTasks || [];
    return {
      supported: window.__matrixLongTaskSupported === true,
      count: tasks.length,
      maxDurationMs: tasks.reduce((maximum, task) => Math.max(maximum, task.duration), 0),
      longest: [...tasks]
        .sort((left, right) => right.duration - left.duration)
        .slice(0, 3)
    };
  });
}

function summarizeCpuProfile(profile) {
  const frames = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
  const samples = new Map();
  for (let index = 0; index < profile.samples.length; index += 1) {
    const frame = frames.get(profile.samples[index]);
    if (!frame) continue;
    const key = `${frame.scriptId}:${frame.functionName}:${frame.lineNumber}:${frame.columnNumber}:${frame.url}`;
    const sample = samples.get(key) || {
      frame: `${frame.functionName || '(anonymous)'} @ ${frame.url.split('/').pop() || '[inline/native]'}`,
      scriptId: frame.scriptId,
      line: Number.isInteger(frame.lineNumber) ? frame.lineNumber + 1 : null,
      column: Number.isInteger(frame.columnNumber) ? frame.columnNumber + 1 : null,
      sampledUs: 0
    };
    sample.sampledUs += profile.timeDeltas?.[index] || 0;
    samples.set(key, sample);
  }
  return [...samples.values()]
    .sort((left, right) => right.sampledUs - left.sampledUs)
    .slice(0, 15)
    .map(({ sampledUs, ...sample }) => ({ ...sample, sampledMs: Math.round(sampledUs / 1000) }));
}

test('all browser engines render public and internal pages with 3000 synthetic influencers', {
  concurrency: false,
  timeout: 1800000
}, async (t) => {
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  const fixtures = await createFixtures();
  const engines = [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'Chrome', launch: () => chromium.launch({ channel: 'chrome', headless: true }) },
    { name: 'Edge', launch: () => chromium.launch({ channel: 'msedge', headless: true }) },
    { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch({ headless: true }) }
  ];
  const performanceMode = process.env.FIKRATAK_PERF_FOCUS || '';
  if (performanceMode === 'benchmark') {
    const targets = [
      { browser: 'Chromium', width: 390 },
      { browser: 'Edge', width: 390 },
      { browser: 'Edge', width: 768 },
      { browser: 'Firefox', width: 390 }
    ];
    const benchmarkResults = [];
    const benchmarkFailures = [];
    for (const target of targets) {
      const engine = engines.find((item) => item.name === target.browser);
      const browser = await engine.launch();
      try {
        const createContext = async () => {
          const context = await browser.newContext({
            viewport: { width: target.width, height: target.width < 500 ? 844 : 1000 }
          });
          await context.addInitScript(() => {
            localStorage.setItem('fikratak.theme', 'dark');
            window.__matrixLongTasks = [];
            window.__matrixLongTaskSupported = Boolean(
              window.PerformanceObserver
              && PerformanceObserver.supportedEntryTypes?.includes('longtask')
            );
            if (window.__matrixLongTaskSupported) {
              new PerformanceObserver((list) => {
                window.__matrixLongTasks.push(...list.getEntries().map((entry) => ({
                  duration: entry.duration,
                  attribution: Array.from(entry.attribution || [], (item) => ({
                    containerType: item.containerType,
                    containerName: item.containerName,
                    containerId: item.containerId,
                    containerSrc: item.containerSrc
                  }))
                })));
              }).observe({ type: 'longtask', buffered: true });
            }
          });
          const separator = fixtures.cookie.indexOf('=');
          await context.addCookies([{
            name: fixtures.cookie.slice(0, separator),
            value: fixtures.cookie.slice(separator + 1),
            url: baseUrl
          }]);
          return context;
        };
        const measure = async (context) => {
          const page = context.pages()[0] || await context.newPage();
          await page.evaluate(() => { window.__matrixLongTasks = []; }).catch(() => {});
          const startedAt = performance.now();
          await page.goto(baseUrl);
          await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
          const initialLoadMs = performance.now() - startedAt;
          await page.waitForTimeout(50);
          const initialLongTasks = await longTaskStats(page);
          await page.evaluate(() => { window.__matrixLongTasks = []; });
          let drawerLongTasks = {
            supported: initialLongTasks.supported, count: 0, maxDurationMs: 0, longest: []
          };
          if (target.width <= 850 && !(await page.locator('#mobile-sidebar-toggle').isChecked())) {
            await page.locator('.mobile-drawer-trigger').click();
            await page.waitForTimeout(50);
            drawerLongTasks = await longTaskStats(page);
            await page.evaluate(() => { window.__matrixLongTasks = []; });
          }
          const databaseStartedAt = performance.now();
          await page.locator('#database-tab').click();
          await page.waitForFunction(() => /3,000|٣٬٠٠٠|3٬000|3.000/.test(
            document.querySelector('#result-count')?.textContent || ''
          ) && document.querySelectorAll('#influencer-rows tr').length === 50);
          const databaseRenderMs = Math.round(performance.now() - databaseStartedAt);
          await page.waitForTimeout(50);
          return {
            initialLoadMs: Math.round(initialLoadMs),
            databaseRenderMs,
            initialLongTasks,
            drawerLongTasks,
            databaseLongTasks: await longTaskStats(page)
          };
        };

        const cold = [];
        for (let run = 0; run < 5; run += 1) {
          const context = await createContext();
          try { cold.push(await measure(context)); } finally { await context.close(); }
        }
        const warm = [];
        const warmContext = await createContext();
        try {
          await measure(warmContext);
          for (let run = 0; run < 5; run += 1) warm.push(await measure(warmContext));
        } finally {
          await warmContext.close();
        }
        const summarize = (runs, key) => {
          const values = runs.map((run) => run[key]).sort((left, right) => left - right);
          return { medianMs: values[2], maxMs: values[values.length - 1], runsMs: values };
        };
        const maxLongTask = (runs) => runs.reduce((maximum, run) => {
          const taskStats = [run.initialLongTasks, run.drawerLongTasks, run.databaseLongTasks]
            .filter((stats) => stats.supported);
          return Math.max(maximum, ...taskStats.map((stats) => stats.maxDurationMs));
        }, 0);
        const coldMaxLongTaskMs = maxLongTask(cold);
        const warmMaxLongTaskMs = maxLongTask(warm);
        const taskDetails = (runs) => runs.map((run, index) => ({
          run: index + 1,
          initial: run.initialLongTasks.longest,
          drawer: run.drawerLongTasks.longest,
          database: run.databaseLongTasks.longest
        }));
        t.diagnostic(`PERFORMANCE_LONG_TASKS ${JSON.stringify({
          target, cold: taskDetails(cold), warm: taskDetails(warm)
        })}`);
        t.diagnostic(`PERFORMANCE_DATABASE_RENDER ${JSON.stringify({
          target,
          cold: summarize(cold, 'databaseRenderMs'),
          warm: summarize(warm, 'databaseRenderMs')
        })}`);
        if (Math.max(coldMaxLongTaskMs, warmMaxLongTaskMs) > 200) {
          benchmarkFailures.push(
            `${target.browser}/${target.width} max long task was ${Math.max(coldMaxLongTaskMs, warmMaxLongTaskMs)}ms`
          );
        }
        benchmarkResults.push({
          browser: target.browser,
          width: target.width,
          longTaskSupported: cold[0].initialLongTasks.supported
            && cold[0].databaseLongTasks.supported,
          cold: {
            initialLoad: summarize(cold, 'initialLoadMs'),
            databaseRender: summarize(cold, 'databaseRenderMs'),
            maxLongTaskMs: coldMaxLongTaskMs
          },
          warm: {
            initialLoad: summarize(warm, 'initialLoadMs'),
            databaseRender: summarize(warm, 'databaseRenderMs'),
            maxLongTaskMs: warmMaxLongTaskMs
          }
        });
      } finally {
        await browser.close();
      }
    }
    t.diagnostic(`FIVE_RUN_COLD_WARM_BENCHMARK ${JSON.stringify(benchmarkResults)}`);
    assert.deepEqual(benchmarkFailures, [], 'Five-run browser benchmark exceeded the long-task budget.');
    return;
  }
  const performanceFocus = performanceMode === 'edge';
  const enginesToRun = performanceFocus ? engines.filter((engine) => engine.name === 'Edge') : engines;
  const matrixWidths = performanceFocus ? [768] : [390, 768, 1440];
  const matrixThemes = performanceFocus ? ['dark'] : ['light', 'dark'];
  const metrics = [];

  for (const engine of enginesToRun) {
    const browser = await engine.launch();
    try {
      for (const width of matrixWidths) {
        for (const theme of matrixThemes) {
          const context = await browser.newContext({
            viewport: { width, height: width < 500 ? 844 : 1000 }
          });
          await context.addInitScript((appTheme) => {
            localStorage.setItem('fikratak.theme', appTheme);
            localStorage.setItem('fikratak.client.theme', appTheme);
            localStorage.setItem('ryfaq-campaign-presentation-theme', appTheme);
            window.__matrixLongTasks = [];
            window.__matrixLongTaskSupported = Boolean(
              window.PerformanceObserver
              && PerformanceObserver.supportedEntryTypes?.includes('longtask')
            );
            if (window.__matrixLongTaskSupported) {
              new PerformanceObserver((list) => {
                window.__matrixLongTasks.push(...list.getEntries().map((entry) => ({
                  duration: entry.duration,
                  attribution: Array.from(entry.attribution || [], (item) => ({
                    containerType: item.containerType,
                    containerName: item.containerName,
                    containerId: item.containerId,
                    containerSrc: item.containerSrc
                  }))
                })));
              }).observe({ type: 'longtask', buffered: true });
            }
          }, theme);
          const page = await context.newPage();
          const diagnostics = watchPage(page, `${engine.name}/${width}/${theme}`);
          const rootStartedAt = performance.now();
          await page.goto(baseUrl);
          await page.locator('#login-form').waitFor({ state: 'visible' });
          await page.locator('#login-username').fill('cross-browser-admin');
          await page.locator('#login-password').fill(adminPassword);
          await page.locator('#login-form button[type="submit"]').click({ force: true });
          await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
          await page.waitForFunction(() => !document.querySelector('#dashboard-section')?.hidden);
          const initialLoadMs = performance.now() - rootStartedAt;
          await page.waitForTimeout(50);
          const initialLongTasks = await longTaskStats(page);
          await page.evaluate(() => { window.__matrixLongTasks = []; });
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);

          let drawerLongTasks = {
            supported: initialLongTasks.supported, count: 0, maxDurationMs: 0, longest: []
          };
          if (width <= 850 && !(await page.locator('#mobile-sidebar-toggle').isChecked())) {
            await page.locator('.mobile-drawer-trigger').click();
            await page.waitForTimeout(50);
            drawerLongTasks = await longTaskStats(page);
            await page.evaluate(() => { window.__matrixLongTasks = []; });
          }
          const databaseStartedAt = performance.now();
          const profiler = engine.name === 'Edge' && width === 768 && theme === 'dark'
            ? await context.newCDPSession(page) : null;
          if (profiler) {
            await profiler.send('Profiler.enable');
            await profiler.send('Profiler.start');
          }
          await page.locator('#database-tab').click();
          if (width <= 850) {
            assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'search-input',
              `${engine.name}/${width}/${theme}: opening the database must not autofocus its search field`);
          }
          await page.waitForFunction(() => !document.querySelector('#database-section')?.hidden);
          await page.waitForFunction(() => /3,000|٣٬٠٠٠|3٬000|3.000/.test(document.querySelector('#result-count')?.textContent || ''));
          const databaseRenderMs = performance.now() - databaseStartedAt;
          await page.waitForTimeout(50);
          const renderedRows = await page.locator('#influencer-rows tr').count();
          assert.equal(renderedRows, 50, `${engine.name}/${width}/${theme}: expected one page of 50 from 3000 records`);
          const databaseLongTasks = await longTaskStats(page);
          if (engine.name === 'Chromium' && width === 390 && theme === 'light') {
            if (await page.locator('#mobile-sidebar-toggle').isChecked()) {
              await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
                input.checked = false;
                input.dispatchEvent(new Event('change', { bubbles: true }));
              });
            }
            const details = page.locator('#influencer-rows .database-row-details').first();
            assert.equal(await details.locator('.lookup-data-item').count(), 0);
            await details.locator('summary').click();
            await details.locator('.lookup-data-item').first().waitFor();
          }
          if (profiler) {
            const { profile } = await profiler.send('Profiler.stop');
            t.diagnostic(`EDGE_DATABASE_CPU_PROFILE ${JSON.stringify(summarizeCpuProfile(profile))}`);
            await profiler.detach();
          }
          const navigation = await page.evaluate(() => {
            const entry = performance.getEntriesByType('navigation')[0];
            return { domContentLoadedMs: entry?.domContentLoadedEventEnd || 0, loadMs: entry?.loadEventEnd || 0 };
          });

          if (!performanceFocus) {
            const tabs = [
            ['client-prep-tab', '/api/client-catalogs'],
            ['campaigns-tab', '/api/campaigns'],
            ['coverage-tab', '/api/coverage'],
            ['company-work-videos-tab', '/api/company-work-videos']
          ];
          for (const [tab, apiPath] of tabs) {
            if (width <= 850 && !(await page.locator('#mobile-sidebar-toggle').isChecked())) {
              await page.locator('.mobile-drawer-trigger').click({ force: true });
            }
            const apiResponse = page.waitForResponse((response) => response.url().includes(apiPath));
            await page.locator(`#${tab}`).click();
            await page.waitForFunction((sectionId) => !document.querySelector(sectionId)?.hidden, `#${tab.replace('-tab', '-section')}`);
            await apiResponse;
            await page.waitForLoadState('networkidle');
            if (width <= 850 && await page.locator('#mobile-sidebar-toggle').isChecked()) {
              await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
                input.checked = false;
                input.dispatchEvent(new Event('change', { bubbles: true }));
              });
            }
          }
          const legacyAccountPage = await page.goto(`${baseUrl}/client-accounts`);
          assert.equal(legacyAccountPage.status(), 410);
          await page.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor({ state: 'visible' });
          await page.waitForLoadState('networkidle');
          await page.goto(fixtures.catalogUrl);
          await page.locator('.offer-card').first().waitFor({ state: 'visible' });
          await page.locator('#cards').waitFor({ state: 'visible' });
          await page.waitForLoadState('networkidle');
          assert.equal(await page.locator('body').getAttribute('data-theme'), theme);
          if (process.env.FIKRATAK_SCREENSHOT_DIR && engine.name === 'Chromium' && width === 1440) {
            await mkdir(process.env.FIKRATAK_SCREENSHOT_DIR, { recursive: true });
            await page.screenshot({
              path: join(process.env.FIKRATAK_SCREENSHOT_DIR, `client-${theme}.png`),
              fullPage: true
            });
          }
          await page.goto(`${baseUrl}/portal.html`);
          await page.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor({ state: 'visible' });
          await page.waitForLoadState('networkidle');
          assert.equal(await page.locator('#decision-panel').count(), 0);
          await page.goto(fixtures.visitUrl);
          await page.locator('.visit-schedule').waitFor({ state: 'visible' });
          await page.waitForLoadState('networkidle');
          assert.equal(await page.locator('body').getAttribute('data-theme'), theme);
          assert.match(await page.locator('#header-label').textContent(), /جدول الزيارات|Visit schedule/);
          if (process.env.FIKRATAK_SCREENSHOT_DIR && engine.name === 'Chromium' && width === 1440) {
            await page.screenshot({
              path: join(process.env.FIKRATAK_SCREENSHOT_DIR, `visits-${theme}.png`),
              fullPage: true
            });
          }
          const visitCards = page.locator('.visit-card');
          assert.equal(await visitCards.count(), 2, `${engine.name}/${width}/${theme}: both visits should render`);
          const visitText = (await visitCards.allTextContents()).join('\n');
          assert.match(visitText, /@cross_browser_creator/);
          assert.match(visitText, /@completed_visit_creator/);
          assert.match(visitText, /إنستجرام|Instagram/);
          assert.match(visitText, /تيك توك|TikTok/);
          assert.match(visitText, /مجدولة|قادمة/);
          assert.match(visitText, /تم تأكيد الزيارة|تمت الزيارة|تمت/);
          const visitCardLayouts = await visitCards.evaluateAll((cards) => cards.map((card) => {
            const nameElement = card.querySelector('.offer-name') || card.querySelector('.identity strong');
            const avatarElement = card.querySelector('.offer-avatar') || card.querySelector('.avatar');
            if (!nameElement || !avatarElement) return { cardFits: true };
            const name = nameElement.getBoundingClientRect();
            const avatar = avatarElement.getBoundingClientRect();
            const headerHeight = card.querySelector('.offer-card-banner')?.getBoundingClientRect().height || 84;
            return {
              nameBelowHeader: name.top >= card.getBoundingClientRect().top + headerHeight - 1,
              nameOverlapsAvatar: name.left < avatar.right && name.right > avatar.left
                && name.top < avatar.bottom && name.bottom > avatar.top
            };
          }));
          assert.ok(visitCardLayouts.every((layout) => layout.nameBelowHeader),
            `${engine.name}/${width}/${theme}: visit card title extends below its header`);
          assert.ok(visitCardLayouts.every((layout) => !layout.nameOverlapsAvatar),
            `${engine.name}/${width}/${theme}: visit card title overlaps avatar`);
          assert.equal(await page.locator('button[data-action="accept"], button[data-action="reject"]').count(), 0);
          assert.equal(await page.locator('#login-form').count(), 0);

            const visitLayout = await page.evaluate(() => ({
              viewport: document.documentElement.clientWidth,
              content: document.documentElement.scrollWidth
            }));
            assert.ok(visitLayout.content <= visitLayout.viewport + 1, `${engine.name}/${width}/${theme}: ${JSON.stringify(visitLayout)}`);
          }
          const finalLongTasks = await longTaskStats(page);
          metrics.push({
            browser: engine.name, width, theme,
            initialLoadMs: Math.round(initialLoadMs),
            initialLongTasks,
            drawerLongTasks,
            documentLoadMs: Math.round(navigation.loadMs),
            databaseRenderMs: Math.round(databaseRenderMs),
            renderedRows,
            databaseLongTasks,
            finalLongTasks,
            consoleErrors: diagnostics.consoleErrors,
            pageErrors: diagnostics.pageErrors,
            failedRequests: diagnostics.failedRequests,
            failedResources: diagnostics.failedResources
          });
          assert.deepEqual(diagnostics.httpErrors, [], `${diagnostics.label} HTTP errors`);
          assert.deepEqual(diagnostics.internalApi404s, [], `${diagnostics.label} internal API 404s`);
          assert.deepEqual(diagnostics.consoleErrors, [], `${diagnostics.label} console errors`);
          assert.deepEqual(diagnostics.pageErrors, [], `${diagnostics.label} page errors`);
          assert.deepEqual(diagnostics.failedRequests, [], `${diagnostics.label} failed requests`);
          assert.deepEqual(diagnostics.failedResources, [], `${diagnostics.label} failed resources`);
          assert.ok(initialLoadMs < 12000, `${diagnostics.label} initial load took ${initialLoadMs}ms`);
          assert.ok(databaseRenderMs < 8000, `${diagnostics.label} database render took ${databaseRenderMs}ms`);
          const maxMeasuredLongTaskMs = Math.max(
            initialLongTasks.maxDurationMs, drawerLongTasks.maxDurationMs,
            databaseLongTasks.maxDurationMs
          );
          assert.ok(maxMeasuredLongTaskMs <= 200,
            `${diagnostics.label} initial/database long task took ${maxMeasuredLongTaskMs}ms `
            + `(initial ${initialLongTasks.maxDurationMs}ms, drawer ${drawerLongTasks.maxDurationMs}ms, `
            + `database ${databaseLongTasks.maxDurationMs}ms; details ${JSON.stringify({
              initial: initialLongTasks.longest,
              drawer: drawerLongTasks.longest,
              database: databaseLongTasks.longest
            })})`);
          await context.close();
        }
      }

      for (const user of performanceFocus ? [] : fixtures.users.filter((item) => item.role !== 'admin')) {
        for (const width of matrixWidths) {
          for (const theme of matrixThemes) {
            const context = await browser.newContext({
              viewport: { width, height: width < 500 ? 844 : 1000 }
            });
            await context.addInitScript((appTheme) => {
              localStorage.setItem('fikratak.theme', appTheme);
            }, theme);
            const page = await context.newPage();
            const diagnostics = watchPage(page, `${engine.name}/${user.role}/${width}/${theme}`);
            await page.goto(baseUrl);
            await page.locator('#login-username').fill(user.username);
            await page.locator('#login-password').fill(user.password);
            await page.locator('#login-form button[type="submit"]').click({ force: true });
            await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
            assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
            if (width <= 850 && !(await page.locator('#mobile-sidebar-toggle').isChecked())) {
              await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
                input.checked = true;
                input.dispatchEvent(new Event('change', { bubbles: true }));
              });
            }
            assert.equal(await page.locator('#database-tab').isVisible(), true);
            assert.equal(await page.locator('#users-button').isVisible(), false);
            assert.equal(await page.locator('#influencer-photos-tab').isVisible(), user.role === 'editor');
            assert.equal(await page.locator('#audit-tab').isVisible(), user.role === 'editor');
            assert.equal(await page.locator('#account-conflicts-tab').isVisible(), user.role === 'editor');
            if (user.role === 'viewer') {
              assert.equal(await page.locator('#client-prep-tab').isVisible(), false);
            } else {
              assert.equal(await page.locator('#client-prep-tab').isVisible(), true);
              assert.equal(await page.locator('#users-button').isVisible(), false);
            }

            const roleTabs = [
              'dashboard-tab', 'lookup-tab', 'database-tab', 'campaigns-tab',
              'coverage-tab', 'company-work-videos-tab', 'about-tab'
            ];
            if (user.role === 'editor') {
              roleTabs.push('client-prep-tab', 'influencer-photos-tab', 'audit-tab', 'account-conflicts-tab');
            }
            for (const tab of roleTabs) {
              if (width <= 850 && !(await page.locator('#mobile-sidebar-toggle').isChecked())) {
                await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
                  input.checked = true;
                  input.dispatchEvent(new Event('change', { bubbles: true }));
                });
              }
              const accountConflictsResponse = tab === 'account-conflicts-tab'
                ? page.waitForResponse((response) =>
                  response.url().includes('/api/account-conflicts') && !response.url().includes('/export'))
                : null;
              await page.locator(`#${tab}`).click();
              await page.waitForFunction((sectionId) => !document.querySelector(sectionId)?.hidden,
                `#${tab.replace('-tab', '-section')}`);
              if (accountConflictsResponse) {
                assert.equal((await accountConflictsResponse).status(), 200,
                  `${diagnostics.label}/${tab}: account-conflicts API response`);
              }
              await page.waitForFunction((sectionTab) => {
                if (sectionTab === 'dashboard-tab') return Boolean(document.querySelector('#dashboard-section'));
                if (sectionTab === 'lookup-tab') return Boolean(document.querySelector('#lookup-input'));
                if (sectionTab === 'database-tab') return document.querySelectorAll('#influencer-rows tr').length === 50;
                if (sectionTab === 'client-prep-tab') return document.querySelector('#catalog-list')?.children.length > 0;
                if (sectionTab === 'campaigns-tab') return document.querySelector('#campaign-list')?.children.length > 0;
                if (sectionTab === 'coverage-tab') return Boolean(document.querySelector('#coverage-count')?.textContent.trim());
                if (sectionTab === 'company-work-videos-tab') return Boolean(document.querySelector('#company-work-video-list')?.textContent.trim());
                if (sectionTab === 'influencer-photos-tab') return Boolean(document.querySelector('#influencer-photo-workbook'));
                if (sectionTab === 'audit-tab') return Boolean(document.querySelector('#audit-filter-form'));
                if (sectionTab === 'account-conflicts-tab') return Boolean(document.querySelector('#account-conflicts-status'));
                if (sectionTab === 'about-tab') return Boolean(document.querySelector('#about-section .about-workspace'));
                return false;
              }, tab);
              await page.waitForLoadState('networkidle');
              await page.waitForTimeout(100);
              const layout = await page.evaluate(() => ({
                viewport: document.documentElement.clientWidth,
                content: document.documentElement.scrollWidth
              }));
              assert.ok(layout.content <= layout.viewport + 1,
                `${diagnostics.label}/${tab}: ${JSON.stringify(layout)}`);
              if (width <= 850 && await page.locator('#mobile-sidebar-toggle').isChecked()) {
                await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
                  input.checked = false;
                  input.dispatchEvent(new Event('change', { bubbles: true }));
                });
              }
            }
            const rows = await page.locator('#influencer-rows tr').count();
            assert.equal(rows, 50, `${diagnostics.label}: database should paginate 3000 records by 50`);
            const legacyAccountPage = await page.goto(`${baseUrl}/client-accounts`);
            assert.equal(legacyAccountPage.status(), 410);
            await page.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor({ state: 'visible' });
            await page.waitForLoadState('networkidle');
            assert.deepEqual(diagnostics.httpErrors, [], `${diagnostics.label} HTTP errors`);
            assert.deepEqual(diagnostics.internalApi404s, [], `${diagnostics.label} internal API 404s`);
            assert.deepEqual(diagnostics.consoleErrors, [], `${diagnostics.label} console errors`);
            assert.deepEqual(diagnostics.pageErrors, [], `${diagnostics.label} page errors`);
            assert.deepEqual(diagnostics.failedRequests, [], `${diagnostics.label} failed requests`);
            assert.deepEqual(diagnostics.failedResources, [], `${diagnostics.label} failed resources`);
            await context.close();
          }
        }
      }

    } finally {
      await browser.close();
    }
  }

  t.diagnostic(`CROSS_BROWSER_METRICS ${JSON.stringify(metrics)}`);
  assert.equal(metrics.length, enginesToRun.length * matrixWidths.length * matrixThemes.length);
});
