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
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-video-playback-'));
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
    FIKRATAK_DATA_DIR: join(tempDir, 'data'),
    FIKRATAK_BACKUP_DIR: join(tempDir, 'backups')
  },
  stdio: ['ignore', 'ignore', 'pipe']
});
let serverErrors = '';
server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });
const baseUrl = `http://127.0.0.1:${port}`;

async function call(path, { method = 'GET', body, cookie } = {}) {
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
  return payload;
}

async function createPlaybackCatalog() {
  let ready = false;
  for (let attempt = 0; attempt < 300 && !ready; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Video test server stopped: ${serverErrors}`);
    try { ready = (await fetch(baseUrl)).status === 200; } catch {}
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Video test server did not start: ${serverErrors}`);

  const setup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'video-test-admin', password: 'Video-test-admin-pass-2026!' })
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Admin login must issue a session cookie');

  const influencer = await call('/api/influencers', {
    method: 'POST', cookie,
    body: { Name: 'Synthetic Video Creator', 'Username I': 'synthetic_video_creator', 'Followers Count I': '15000' }
  });
  const influencerId = influencer.record.id;
  const todayParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
  const campaign = await call('/api/campaigns', {
    method: 'POST', cookie,
    body: {
      campaignName: 'Synthetic Video Campaign',
      companyName: 'Synthetic Video Company',
      campaignType: 'visit', serviceType: 'influencer',
      startDate: today, endDate: today,
      targets: [{ id: influencerId, visitDate: today, visitTime: '15:00', visitCity: 'Riyadh' }]
    }
  });
  const libraryVideo = await call('/api/company-work-videos', {
    method: 'POST', cookie,
    body: { url: 'https://youtu.be/aqz-KE-bpKQ', title: 'Synthetic Library Playback' }
  });
  const coverageVideo = await call('/api/coverage', {
    method: 'POST', cookie,
    body: {
      url: 'https://youtu.be/aqz-KE-bpKQ',
      title: 'Synthetic Coverage Playback',
      description: 'Public sample used for browser playback verification',
      influencerId,
      campaignId: campaign.campaign.id
    }
  });
  const catalog = await call('/api/client-catalogs', {
    method: 'POST', cookie,
    body: {
      brandId: 'fkretk',
      companyName: campaign.campaign.companyName,
      offerName: 'Synthetic Video Offer',
      influencerIds: [influencerId],
      showCompanyWork: true,
      workVideoIds: [libraryVideo.video.id]
    }
  });
  const token = catalog.url.split('/').at(-1);
  const publicCatalog = await call(`/api/client-catalog/${token}`);
  assert.deepEqual(publicCatalog.companyWorkVideos.map((video) => video.videoId), [libraryVideo.video.videoId]);
  assert.deepEqual(publicCatalog.coverageVideos.map((video) => video.videoId), []);
  return { url: `${baseUrl}/offer/${token}` };
}

test('library and coverage videos actually play in each supported browser engine', {
  concurrency: false,
  timeout: 600000
}, async (t) => {
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  const { url } = await createPlaybackCatalog();
  const engines = [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'Chrome', launch: () => chromium.launch({ channel: 'chrome', headless: true }) },
    { name: 'Edge', launch: () => chromium.launch({ channel: 'msedge', headless: true }) },
    { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch({ headless: true }) }
  ];
  const results = [];

  for (const engine of engines) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.route(/https:\/\/www\.youtube-nocookie\.com\/embed\/.*/, async (route) => {
        await route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html><body><video id="stub-video" autoplay muted playsinline></video><script>const v=document.querySelector("video"); Object.defineProperties(v,{currentTime:{get(){return 3},set(){}},paused:{get(){return false}},readyState:{get(){return 4}}});</script></body></html>'
        });
      });
      const diagnostics = { consoleErrors: [], failedRequests: [], httpErrors: [] };
      page.on('console', (message) => {
        if (message.type() === 'error') diagnostics.consoleErrors.push(message.text().slice(0, 240));
      });
      page.on('requestfailed', (request) => diagnostics.failedRequests.push(
        `${new URL(request.url()).origin}: ${request.failure()?.errorText || 'failed'}`
      ));
      page.on('response', (response) => {
        if (response.status() >= 400) diagnostics.httpErrors.push(`${response.status()} ${new URL(response.url()).origin}`);
      });
      const presentationResponse = await page.goto(url);
      assert.equal(presentationResponse.headers()['referrer-policy'], 'no-referrer');
      await page.waitForLoadState('networkidle');

      for (const [source, selector] of [
        ['library', '.offer-portfolio-card']
      ]) {
        const trigger = page.locator(selector).first();
        await trigger.waitFor({ state: 'visible' });
        await trigger.scrollIntoViewIfNeeded();
        const startedAt = performance.now();
        await trigger.click();
        await page.locator('#offer-video-dialog').waitFor({ state: 'visible' });
        let playerStarted = false;
        try {
          await page.waitForFunction(
            () => document.querySelector('#offer-video-player')?.dataset.playerState === '1',
            undefined,
            { timeout: 25000 }
          );
          playerStarted = true;
        } catch {}

        const playerStatus = await page.locator('#offer-video-player').evaluate((host) => ({
          state: host.dataset.playerState || '',
          fallback: document.querySelector('#offer-video-fallback')?.textContent || '',
          iframe: Boolean(host.querySelector('iframe'))
        }));
        let mediaState = null;
        const playerFrame = page.frames().find((frame) => frame.url().includes('/embed/aqz-KE-bpKQ'));
        if (playerStarted && playerFrame) {
          const mediaDeadline = Date.now() + 10000;
          while (Date.now() < mediaDeadline) {
            try {
              mediaState = await playerFrame.locator('video').first().evaluate((video) => ({
                currentTime: video.currentTime,
                paused: video.paused,
                readyState: video.readyState
              }));
            } catch {}
            if (mediaState?.currentTime >= 2 && mediaState.paused === false && mediaState.readyState >= 2) break;
            await page.waitForTimeout(500);
          }
        }
        results.push({
          browser: engine.name,
          source,
          startupMs: Math.round(performance.now() - startedAt),
          playerStarted,
          playerStatus,
          mediaState
        });
        await page.waitForTimeout(500);
        await page.locator('#offer-video-close').click();
        await page.locator('#offer-video-dialog').waitFor({ state: 'hidden' });
      }

      results.push({ browser: engine.name, source: 'diagnostics', ...diagnostics });
      await page.close();
    } finally {
      await browser.close();
    }
  }

  t.diagnostic(`VIDEO_PLAYBACK_RESULTS ${JSON.stringify(results)}`);
  const failures = results.filter((result) =>
    ['library', 'coverage'].includes(result.source)
    && (!result.playerStarted
    || result.mediaState?.currentTime < 2
      || result.mediaState?.paused !== false
      || result.mediaState?.readyState < 2)
  );
  assert.deepEqual(failures, [], `Video playback failed: ${JSON.stringify(failures)}`);
});
