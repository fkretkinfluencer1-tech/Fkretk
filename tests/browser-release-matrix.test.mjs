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
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-browser-matrix-'));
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

test('login, dashboard, database, and client link render across mobile/desktop, Arabic/English, light/dark', {
  concurrency: false,
  timeout: 300000
}, async (t) => {
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 200 && !ready; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Browser-matrix server stopped: ${serverErrors}`);
    try { ready = (await fetch(baseUrl)).status === 200; } catch {}
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Browser-matrix server did not start: ${serverErrors}`);

  const setup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'matrix-admin', password: 'Matrix-admin-pass-2026!' })
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const influencerResponse = await fetch(`${baseUrl}/api/influencers`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ Name: 'Synthetic Browser Matrix Creator', 'Username I': 'matrix_creator', 'Followers Count I': '15000' })
  });
  const influencerText = await influencerResponse.text();
  assert.equal(influencerResponse.status, 201, influencerText);
  const influencer = JSON.parse(influencerText);
  const catalogResponse = await fetch(`${baseUrl}/api/client-catalogs`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      brandId: 'fkretk', companyName: 'Synthetic Browser Matrix Company',
      offerName: 'Synthetic browser link', influencerIds: [influencer.record.id]
    })
  });
  const catalogText = await catalogResponse.text();
  assert.equal(catalogResponse.status, 201, catalogText);
  const catalog = JSON.parse(catalogText);
  const token = catalog.url.split('/').at(-1);
  const secondCatalogResponse = await fetch(`${baseUrl}/api/client-catalogs`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      brandId: 'fkretk', companyName: 'Synthetic Browser Matrix Company',
      offerName: 'Second synthetic browser link', influencerIds: [influencer.record.id]
    })
  });
  const secondCatalogText = await secondCatalogResponse.text();
  assert.equal(secondCatalogResponse.status, 201, secondCatalogText);
  const secondCatalog = JSON.parse(secondCatalogText);
  const browser = await chromium.launch({ headless: true });

  try {
    for (const width of [375, 390, 768, 1440]) {
      for (const language of ['ar', 'en']) {
        for (const theme of ['light', 'dark']) {
          const context = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 1000 } });
          const page = await context.newPage();
          const pageErrors = [];
          const internal404s = [];
          page.on('pageerror', (error) => pageErrors.push(error.message));
          page.on('response', (response) => {
            const url = new URL(response.url());
            if (url.origin === baseUrl && response.status() === 404) {
              internal404s.push(`${response.status()} ${url.pathname}`);
            }
          });
          await page.addInitScript(({ appLanguage, appTheme, clientLanguage, clientTheme }) => {
            localStorage.setItem('fikratak.language', appLanguage);
            localStorage.setItem('fikratak.theme', appTheme);
            localStorage.setItem('fikratak.client.language', clientLanguage);
            localStorage.setItem('fikratak.client.theme', clientTheme);
          }, {
            appLanguage: language, appTheme: theme,
            clientLanguage: language, clientTheme: theme
          });

          await page.goto(baseUrl);
          await page.locator('#login-form').waitFor({ state: 'visible' });
          assert.equal(await page.locator('html').getAttribute('lang'), language);
          assert.equal(await page.locator('html').getAttribute('dir'), language === 'en' ? 'ltr' : 'rtl');
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          await page.locator('#login-username').fill('matrix-admin');
          await page.locator('#login-password').fill('Matrix-admin-pass-2026!');
          await page.locator('#login-form button[type="submit"]').click();
          await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
          await page.waitForFunction(() => !document.querySelector('#dashboard-section')?.hidden);
          assert.equal(await page.locator('html').getAttribute('lang'), language);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);

          if (width <= 850) await page.locator('.mobile-drawer-trigger').click();
          await page.locator('#client-prep-tab').click();
          await page.locator('#catalog-list').waitFor({ state: 'visible' });
          if (width <= 850) {
            await page.locator('#mobile-sidebar-toggle').evaluate((input) => {
              input.checked = false;
              input.dispatchEvent(new Event('change', { bubbles: true }));
            });
          }
          if (language === 'ar' && theme === 'light') {
            const menuTriggers = page.locator('.fk-action-menu-trigger');
            assert.equal(await menuTriggers.count(), 2);
            await menuTriggers.first().scrollIntoViewIfNeeded();
            await menuTriggers.first().click();
            const firstMenuId = await menuTriggers.first().getAttribute('aria-controls');
            const firstMenu = page.locator(`#${firstMenuId}`);
            await firstMenu.waitFor({ state: 'visible' });
            const menuState = await firstMenu.evaluate((menu) => {
              const rect = menu.getBoundingClientRect();
              return {
                role: menu.getAttribute('role'),
                position: getComputedStyle(menu).position,
                renderedOnBody: menu.parentElement === document.body,
                actions: [...menu.querySelectorAll('[data-action]')].map((item) => item.dataset.action),
                copyDecisions: [...menu.querySelectorAll('[data-action="copy-catalog-users"]')]
                  .map((item) => item.dataset.decision),
                deleteIsDanger: menu.querySelector('[data-action="delete-catalog"]')
                  .classList.contains('button-danger'),
                bounds: {
                  left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
                  width: window.innerWidth, height: window.innerHeight
                }
              };
            });
            assert.equal(menuState.role, 'menu');
            assert.equal(menuState.position, 'fixed');
            assert.equal(menuState.renderedOnBody, true);
            for (const action of ['copy-catalog-users', 'edit-catalog', 'add-catalog-influencers',
              'toggle-offer-status', 'toggle-catalog', 'delete-catalog']) {
              assert.ok(menuState.actions.includes(action), `Missing menu option ${action}`);
            }
            assert.equal(menuState.actions.includes('rename-offer'), false);
            assert.deepEqual(menuState.copyDecisions, ['accepted', 'rejected', 'all-names']);
            assert.equal(menuState.deleteIsDanger, true);
            assert.ok(menuState.bounds.left >= 0 && menuState.bounds.top >= 0
              && menuState.bounds.right <= menuState.bounds.width
              && menuState.bounds.bottom <= menuState.bounds.height, JSON.stringify(menuState.bounds));
            await menuTriggers.first().focus();
            await page.keyboard.press('ArrowUp');
            await firstMenu.waitFor({ state: 'visible' });
            assert.equal(await firstMenu.locator('[role="menuitem"]').last()
              .evaluate((item) => item === document.activeElement), true);
            await page.keyboard.press('Escape');
            assert.equal(await menuTriggers.first().getAttribute('aria-expanded'), 'false');

            await menuTriggers.first().click();
            await page.locator('body').click({ position: { x: 1, y: 1 } });
            await firstMenu.waitFor({ state: 'detached' });
            await menuTriggers.first().click();
            await page.evaluate(() => document.dispatchEvent(new Event('scroll', { bubbles: true })));
            await firstMenu.waitFor({ state: 'detached' });
            await menuTriggers.first().click();
            await page.evaluate(() => window.dispatchEvent(new Event('resize')));
            await firstMenu.waitFor({ state: 'detached' });
          }
          if (width <= 850) {
            await page.locator('.mobile-drawer-trigger').click();
          }
          await page.locator('#database-tab').click();
          await page.waitForFunction(() => !document.querySelector('#database-section')?.hidden);
          const databaseVisible = await page.locator('#database-section').isVisible();
          assert.equal(databaseVisible, true);

          await page.goto(`${baseUrl}/client/${token}`);
          await page.locator('.offer-card').first().waitFor();
          assert.equal(await page.locator('html').getAttribute('lang'), language);
          assert.equal(await page.locator('html').getAttribute('dir'), language === 'en' ? 'ltr' : 'rtl');
          assert.equal(await page.locator('body').getAttribute('data-theme'), theme);
          const presentationIdentity = await page.locator('.hero').evaluate((hero) => ({
            background: getComputedStyle(hero).backgroundImage,
            backgroundColor: getComputedStyle(hero).backgroundColor
          }));
          assert.match(presentationIdentity.background, /linear-gradient/);
          assert.notEqual(presentationIdentity.backgroundColor, 'rgb(0, 0, 0)');
          const faviconHref = await page.locator('#brand-favicon').getAttribute('href');
          assert.match(faviconHref || '', /fikratak-favicon\.svg/);
          const faviconResponse = await page.request.get(new URL(faviconHref, baseUrl).href);
          assert.equal(faviconResponse.status(), 200);
          assert.match(faviconResponse.headers()['content-type'] || '', /image\/svg\+xml/);
          assert.equal(await page.locator('.offer-card').count(), 1);
          const cardLayout = await page.locator('.offer-card').first().evaluate((card) => {
            const name = card.querySelector('.offer-name');
            const account = card.querySelector('.offer-account');
            const avatar = card.querySelector('.offer-avatar');
            const banner = card.querySelector('.offer-card-banner');
            const head = card.querySelector('.offer-card-head');
            name.textContent = 'اسم مؤثر تجريبي طويل جدا لدعم التفاف الاسم داخل بطاقة العرض';
            const nameRect = name.getBoundingClientRect();
            const accountRect = account?.getBoundingClientRect();
            const avatarRect = avatar.getBoundingClientRect();
            const bannerRect = banner.getBoundingClientRect();
            const cardRect = card.getBoundingClientRect();
            const intersects = (left, right) =>
              !(left.right <= right.left || right.right <= left.left || left.bottom <= right.top || right.bottom <= left.top);
            return {
              nameTop: nameRect.top,
              nameBottom: nameRect.bottom,
              bannerBottom: bannerRect.bottom,
              nameAvatarOverlap: intersects(nameRect, avatarRect),
              accountAvatarOverlap: accountRect ? intersects(accountRect, avatarRect) : false,
              headFits: head.scrollWidth <= head.clientWidth + 1,
              cardFits: card.scrollWidth <= card.clientWidth + 1,
              cardBottom: cardRect.bottom,
              overflowHeight: card.scrollHeight > card.clientHeight + 1
            };
          });
          assert.equal(cardLayout.nameTop >= cardLayout.bannerBottom - 1, true,
            `Creator name overlaps the colored banner: ${JSON.stringify(cardLayout)}`);
          assert.equal(cardLayout.nameAvatarOverlap, false, `Creator name overlaps the avatar: ${JSON.stringify(cardLayout)}`);
          assert.equal(cardLayout.accountAvatarOverlap, false, `Main username overlaps the avatar: ${JSON.stringify(cardLayout)}`);
          assert.equal(cardLayout.headFits, true, `Identity region overflows: ${JSON.stringify(cardLayout)}`);
          assert.equal(cardLayout.cardFits, true, `Creator card overflows horizontally: ${JSON.stringify(cardLayout)}`);
          const columns = await page.locator('#cards').evaluate((element) =>
            getComputedStyle(element).gridTemplateColumns.split(' ').length);
          assert.equal(columns, width <= 580 ? 1 : width <= 900 ? 2 : 3, `${width}px grid has ${columns} columns`);
          assert.equal(await page.locator('.social-tier').count(), 0);
          assert.equal(await page.locator('#print-catalog, #print-presentation, #client-contact-button').count(), 0);
          const dimensions = await page.evaluate(() => ({
            viewport: document.documentElement.clientWidth,
            content: document.documentElement.scrollWidth
          }));
          assert.ok(dimensions.content <= dimensions.viewport + 1, JSON.stringify({ width, language, theme, dimensions }));
          assert.deepEqual(pageErrors, [], `${width}px/${language}/${theme}: ${pageErrors.join('; ')}`);
          assert.deepEqual(internal404s, [], `${width}px/${language}/${theme}: internal 404s`);
          await context.close();
        }
      }
    }

    for (const [browserName, browserType] of [['Firefox', firefox], ['WebKit', webkit]]) {
      const engineBrowser = await browserType.launch({ headless: true });
      try {
        for (const width of [390, 1440]) {
          for (const language of ['ar', 'en']) {
            for (const theme of ['light', 'dark']) {
              const context = await engineBrowser.newContext({
                viewport: { width, height: width < 500 ? 844 : 1000 }
              });
              const page = await context.newPage();
              const pageErrors = [];
              const internal404s = [];
              page.on('pageerror', (error) => pageErrors.push(error.message));
              page.on('response', (response) => {
                const url = new URL(response.url());
                if (url.origin === baseUrl && response.status() === 404) {
                  internal404s.push(`${response.status()} ${url.pathname}`);
                }
              });
              await page.addInitScript(({ appLanguage, appTheme, clientLanguage, clientTheme }) => {
                localStorage.setItem('fikratak.language', appLanguage);
                localStorage.setItem('fikratak.theme', appTheme);
                localStorage.setItem('fikratak.client.language', clientLanguage);
                localStorage.setItem('fikratak.client.theme', clientTheme);
              }, {
                appLanguage: language, appTheme: theme,
                clientLanguage: language, clientTheme: theme
              });
              await page.goto(baseUrl);
              await page.locator('#login-form').waitFor({ state: 'visible' });
              await page.locator('#login-username').fill('matrix-admin');
              await page.locator('#login-password').fill('Matrix-admin-pass-2026!');
              await page.locator('#login-form button[type="submit"]').click();
              await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
              assert.equal(await page.locator('html').getAttribute('lang'), language,
                `${browserName} ${width}px admin language`);
              assert.equal(await page.locator('html').getAttribute('dir'), language === 'en' ? 'ltr' : 'rtl',
                `${browserName} ${width}px admin direction`);
              assert.equal(await page.locator('html').getAttribute('data-theme'), theme,
                `${browserName} ${width}px admin theme`);
              if (width <= 850) await page.locator('.mobile-drawer-trigger').click();
              await page.locator('#database-tab').click();
              await page.locator('#database-section').waitFor({ state: 'visible' });
              await page.goto(`${baseUrl}/client/${token}`);
              await page.locator('.offer-card').first().waitFor();
              assert.equal(await page.locator('html').getAttribute('lang'), language,
                `${browserName} ${width}px client language`);
              assert.equal(await page.locator('html').getAttribute('dir'), language === 'en' ? 'ltr' : 'rtl',
                `${browserName} ${width}px client direction`);
              assert.deepEqual(pageErrors, [],
                `${browserName} ${width}px/${language}/${theme}: ${pageErrors.join('; ')}`);
              assert.deepEqual(internal404s, [],
                `${browserName} ${width}px/${language}/${theme}: internal 404s`);
              await context.close();
            }
          }
        }
      } finally {
        await engineBrowser.close();
      }
    }

    const visitDate = new Date().toISOString().slice(0, 10);
    const campaignResponse = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        campaignName: 'Synthetic Campaign Toggle',
        companyName: 'Synthetic Campaign Toggle Company',
        campaignType: 'visit', serviceType: 'influencer',
        startDate: visitDate, endDate: visitDate,
        targets: [{
          id: influencer.record.id, visitDate, visitTime: '15:00',
          visitCity: 'Riyadh', visitBranch: 'Synthetic branch'
        }]
      })
    });
    const campaignText = await campaignResponse.text();
    assert.equal(campaignResponse.status, 201, campaignText);
    const campaign = JSON.parse(campaignText).campaign;
    const coverageResponse = await fetch(`${baseUrl}/api/coverage`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://youtu.be/QAtest12345',
        title: 'Synthetic Toggle Coverage',
        description: 'Synthetic test video',
        influencerId: influencer.record.id,
        campaignId: campaign.id
      })
    });
    const coverageText = await coverageResponse.text();
    assert.equal(coverageResponse.status, 201, coverageText);
    const coverage = JSON.parse(coverageText).video;
    const toggleCatalogResponse = await fetch(`${baseUrl}/api/client-catalogs`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        brandId: 'fkretk', clientName: 'Synthetic Toggle Client',
        companyName: campaign.companyName, offerName: 'Synthetic Toggle Offer',
        campaignId: campaign.id,
        influencerIds: [influencer.record.id]
      })
    });
    const toggleCatalogText = await toggleCatalogResponse.text();
    assert.equal(toggleCatalogResponse.status, 201, toggleCatalogText);
    const toggleCatalogData = JSON.parse(toggleCatalogText);
    const toggleCatalogToken = toggleCatalogData.url.split('/').at(-1);
    const clientCoverage = async () => fetch(`${baseUrl}/api/client-catalog/${toggleCatalogToken}`).then((response) => response.json());
    assert.deepEqual((await clientCoverage()).coverageVideos.map((item) => item.videoId), [coverage.videoId]);

    const controlsPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await controlsPage.goto(baseUrl);
    await controlsPage.locator('#login-username').fill('matrix-admin');
    await controlsPage.locator('#login-password').fill('Matrix-admin-pass-2026!');
    await controlsPage.locator('#login-form button[type="submit"]').click();
    await controlsPage.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await controlsPage.locator('#campaigns-tab').click();
    const campaignCard = controlsPage.locator('#campaign-list .campaign-card').filter({ hasText: campaign.campaignName });
    await campaignCard.waitFor({ state: 'visible' });
    let campaignConfirmation = '';
    controlsPage.once('dialog', async (dialog) => {
      campaignConfirmation = dialog.message();
      await dialog.accept();
    });
    await campaignCard.getByRole('button', { name: 'إيقاف الحملة' }).click();
    assert.match(campaignConfirmation, /لا تتأثر صفحة الزيارات المستقلة أو مكتبة الفيديو العامة/);
    await campaignCard.getByRole('button', { name: 'تفعيل الحملة' }).waitFor({ state: 'visible' });
    assert.deepEqual((await clientCoverage()).coverageVideos, []);
    controlsPage.once('dialog', async (dialog) => dialog.accept());
    await campaignCard.getByRole('button', { name: 'تفعيل الحملة' }).click();
    await campaignCard.getByRole('button', { name: 'إيقاف الحملة' }).waitFor({ state: 'visible' });
    assert.deepEqual((await clientCoverage()).coverageVideos.map((item) => item.videoId), [coverage.videoId]);

    await controlsPage.locator('#coverage-tab').click();
    const coverageCard = controlsPage.locator('#coverage-list .coverage-card')
      .filter({ hasText: coverage.title });
    await coverageCard.waitFor({ state: 'visible' });
    controlsPage.once('dialog', async (dialog) => dialog.accept());
    await coverageCard.getByRole('button', { name: 'إيقاف فيديو التغطية' }).click();
    await coverageCard.locator('.influencer-status-pill.inactive').waitFor({ state: 'visible' });
    assert.deepEqual((await clientCoverage()).coverageVideos, []);
    controlsPage.once('dialog', async (dialog) => dialog.accept());
    await coverageCard.getByRole('button', { name: 'تفعيل فيديو التغطية' }).click();
    await coverageCard.locator('.influencer-status-pill.active').waitFor({ state: 'visible' });
    assert.deepEqual((await clientCoverage()).coverageVideos.map((item) => item.videoId), [coverage.videoId]);
    await controlsPage.close();

    const account = await fetch(`${baseUrl}/api/client-accounts`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'matrix-client', clientName: 'Legacy', companyName: 'Legacy', password: 'Matrix-client-pass-2026!' })
    });
    assert.equal(account.status, 410);
    const retainedOfferResponse = await fetch(`${baseUrl}/api/client-catalogs`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        brandId: 'fkretk', clientName: 'Synthetic independent client',
        companyName: 'Synthetic independent company', offerName: 'Retained synthetic offer',
        influencerIds: [influencer.record.id]
      })
    });
    const retainedOfferText = await retainedOfferResponse.text();
    assert.equal(retainedOfferResponse.status, 201, retainedOfferText);
    const retainedOffer = JSON.parse(retainedOfferText);
    const accountPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await accountPage.goto(baseUrl);
    await accountPage.locator('#login-username').fill('matrix-admin');
    await accountPage.locator('#login-password').fill('Matrix-admin-pass-2026!');
    await accountPage.locator('#login-form button[type="submit"]').click();
    await accountPage.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    const legacyResponse = await accountPage.goto(`${baseUrl}/client-accounts`);
    assert.equal(legacyResponse.status(), 410);
    await accountPage.locator('h1', { hasText: 'هذه الصفحة لم تعد متاحة' }).waitFor();
    const offersAfterDelete = await fetch(`${baseUrl}/api/client-catalogs`, { headers: { cookie } }).then((response) => response.json());
    assert.ok(offersAfterDelete.catalogs.some((offer) => offer.id === retainedOffer.catalog.id));
    await accountPage.close();

    const decisionPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await decisionPage.goto(`${baseUrl}/client/${secondCatalog.url.split('/').at(-1)}`);
    await decisionPage.locator('.offer-card').first().waitFor();
    const cardCountBeforeDecision = await decisionPage.locator('.offer-card').count();
    await decisionPage.evaluate(() => window.scrollTo(0, 260));
    const scrollBeforeDecision = await decisionPage.evaluate(() => window.scrollY);
    let acceptedNavigations = 0;
    const navigationCounter = () => { acceptedNavigations += 1; };
    decisionPage.on('framenavigated', navigationCounter);
    await decisionPage.locator('.offer-actions button[data-offer-decision="accepted"]').click();
    await decisionPage.locator('.offer-button-undo').waitFor({ state: 'visible' });
    assert.equal(await decisionPage.locator('.offer-card').count(), cardCountBeforeDecision);
    assert.equal(await decisionPage.evaluate(() => window.scrollY), scrollBeforeDecision);
    assert.equal(acceptedNavigations, 0);
    assert.equal(await decisionPage.locator('.offer-button-undo').count(), 1);
    assert.equal(await decisionPage.locator('[data-offer-decision="accepted"], [data-offer-decision="rejected"]').count(), 0);
    assert.match(await decisionPage.locator('.offer-decision-state.accepted').innerText(), /تمت الموافقة|Approved/);
    await decisionPage.reload({ waitUntil: 'domcontentloaded' });
    await decisionPage.locator('.offer-button-undo').waitFor({ state: 'visible' });
    assert.match(await decisionPage.locator('.offer-decision-state.accepted').innerText(), /تمت الموافقة|Approved/);
    const revertResponsePromise = decisionPage.waitForResponse(
      (response) => response.url().includes('/decisions') && response.request().method() === 'POST',
      { timeout: 10000 }
    );
    await decisionPage.locator('.offer-button-undo').click();
    const revertResponse = await revertResponsePromise;
    assert.equal(revertResponse.status(), 200, await revertResponse.text());
    await decisionPage.locator('[data-offer-decision="accepted"]').first().waitFor({ state: 'visible', timeout: 60000 });
    assert.equal(await decisionPage.locator('.offer-button-undo').count(), 0);
    const cardCountBeforeRejectedDecision = await decisionPage.locator('.offer-card').count();
    await decisionPage.evaluate(() => window.scrollTo(0, 260));
    const scrollBeforeRejectedDecision = await decisionPage.evaluate(() => window.scrollY);
    const rejectionNavigationCount = acceptedNavigations;
    await decisionPage.locator('[data-offer-decision="rejected"]').click();
    await decisionPage.locator('.offer-button-undo').waitFor({ state: 'visible' });
    assert.equal(await decisionPage.locator('.offer-card').count(), cardCountBeforeRejectedDecision);
    assert.equal(await decisionPage.evaluate(() => window.scrollY), scrollBeforeRejectedDecision);
    assert.equal(acceptedNavigations, rejectionNavigationCount);
    assert.equal(await decisionPage.locator('[data-offer-decision="accepted"], [data-offer-decision="rejected"]').count(), 0);
    assert.match(await decisionPage.locator('.offer-decision-state.rejected').innerText(), /تم الرفض|Rejected/);
    await decisionPage.reload({ waitUntil: 'domcontentloaded' });
    await decisionPage.locator('.offer-button-undo').waitFor({ state: 'visible' });
    assert.match(await decisionPage.locator('.offer-decision-state.rejected').innerText(), /تم الرفض|Rejected/);
    await decisionPage.close();
  } finally {
    await browser.close();
  }
});
