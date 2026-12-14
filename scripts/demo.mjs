import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { networkInterfaces, tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createXlsxWorkbook } from '../data-access/xlsx-workbook.mjs';
import { createZipArchive } from '../data-access/zip-archive.mjs';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const settings = { lan: false, port: 8765, baseUrl: '' };
for (let index = 0; index < args.length; index += 1) {
  const argument = args[index];
  if (argument === '--help') {
    console.log('Usage: npm run demo -- [--lan] [--port=8765] [--base-url=http://192.168.1.10:8765]');
    process.exit(0);
  }
  if (argument === '--lan') {
    settings.lan = true;
    continue;
  }
  if (argument.startsWith('--port=')) {
    settings.port = Number(argument.slice('--port='.length));
    continue;
  }
  if (argument === '--port') {
    settings.port = Number(args[++index]);
    continue;
  }
  if (argument.startsWith('--base-url=')) {
    settings.baseUrl = argument.slice('--base-url='.length);
    continue;
  }
  if (argument === '--base-url') {
    settings.baseUrl = args[++index] || '';
    continue;
  }
  throw new Error(`Unknown demo option: ${argument}`);
}
if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) {
  throw new Error('--port must be a number from 1 to 65535.');
}

function isPrivateIpv4(address) {
  return /^10\./.test(address)
    || /^192\.168\./.test(address)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

function firstLanAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)) return entry.address;
    }
  }
  return '';
}

function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Provide --base-url as an HTTP(S) origin, for example http://192.168.1.10:8765.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin === 'null'
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('--base-url must be an HTTP(S) origin without a path, query, or credentials.');
  }
  const expectedPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (expectedPort !== settings.port) {
    throw new Error(`--base-url must use the selected server port ${settings.port}.`);
  }
  if (settings.lan && ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(url.hostname)) {
    throw new Error('--lan requires a base URL reachable from another device, not a loopback address.');
  }
  return url.origin;
}

const defaultHost = settings.lan ? firstLanAddress() : '127.0.0.1';
if (settings.lan && !defaultHost && !settings.baseUrl) {
  throw new Error('No private IPv4 address was found. Supply --base-url=http://<LAN-IP>:<port>.');
}
const publicBaseUrl = normalizeBaseUrl(settings.baseUrl || `http://${defaultHost}:${settings.port}`);
const bindHost = settings.lan ? '0.0.0.0' : '127.0.0.1';
const apiBaseUrl = `http://127.0.0.1:${settings.port}`;
if (settings.lan) {
  console.warn('تحذير: --lan يتيح النسخة التجريبية على الشبكة المحلية. استخدم شبكة موثوقة وبيانات وهمية فقط؛ أوقفها بـ Ctrl+C.');
}
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-demo-'));
const dataDir = resolve(tempDir, 'data');
const backupDir = resolve(tempDir, 'backups');
const fixtureDir = resolve(tempDir, 'fixtures');
const databasePath = resolve(dataDir, 'fikratak.sqlite');
const protectedDatabasePath = resolve(projectDir, 'data', 'fikratak.sqlite');
if (databasePath === protectedDatabasePath) throw new Error('Refusing to use the normal application database.');

const adminPassword = randomBytes(24).toString('base64url');
const linkKey = randomBytes(32).toString('base64url');
let app;
let appExit;
let stopping = false;

function request(path, { cookie = '', method = 'GET', body } = {}) {
  return fetch(new URL(path, apiBaseUrl), {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function jsonRequest(path, options = {}) {
  const response = await request(path, options);
  const contentType = response.headers.get('content-type') || '';
  const result = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} failed (${response.status}): ${
      typeof result === 'object' ? result.error || JSON.stringify(result) : result
    }`);
  }
  return { response, result };
}

async function waitUntilReady() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (app.exitCode !== null) throw new Error(`Demo server stopped with code ${app.exitCode}.`);
    try {
      const response = await fetch(apiBaseUrl);
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error('Demo server did not become ready within 10 seconds.');
}

function riyadhDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day) + offsetDays
  )).toISOString().slice(0, 10);
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return `"${text.replace(/"/g, '""')}"`;
}

function createSyntheticPng(variant) {
  const width = 64;
  const height = 64;
  const colors = variant === 1
    ? { background: [220, 237, 245], skin: [230, 184, 145], hair: [44, 58, 70], shirt: [45, 130, 196] }
    : { background: [250, 231, 210], skin: [201, 150, 114], hair: [67, 55, 52], shirt: [247, 142, 30] };
  const pixels = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    pixels[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const head = ((x - 32) / 13) ** 2 + ((y - 25) / 16) ** 2 <= 1;
      const shoulders = ((x - 32) / 27) ** 2 + ((y - 67) / 25) ** 2 <= 1;
      const hair = head && (y < 18 || (x < 22 && y < 31) || (x > 42 && y < 31));
      const color = shoulders ? colors.shirt : hair ? colors.hair : head ? colors.skin : colors.background;
      const pixelOffset = rowStart + 1 + x * 4;
      pixels[pixelOffset] = color[0];
      pixels[pixelOffset + 1] = color[1];
      pixels[pixelOffset + 2] = color[2];
      pixels[pixelOffset + 3] = 255;
    }
  }
  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    return crc >>> 0;
  });
  const crc32 = (data) => {
    let crc = 0xffffffff;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuffer = Buffer.from(type, 'ascii');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
    return Buffer.concat([length, typeBuffer, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function recordToSheetRow(record) {
  return sheetHeaders.map((header) => record[header] ?? '');
}

const sheetHeaders = [
  'Name', 'Country', 'Area', 'City', 'Country Code', 'Number', 'Full_Mobile_Number',
  'Username I', 'Followers Count I', 'Influencer Type I',
  'Username T', 'Followers Count T', 'Influencer Type T',
  'Username', 'Followers Count S', 'Influencer Type S',
  'Best Platform', 'Main_Username', 'Verified', 'Mawthouq',
  'Categories 1', 'Categories 2', 'Categories 3', 'Categories 4',
  'Full Classification', 'Classification', 'Note'
];

async function createFixtures(influencers) {
  await mkdir(fixtureDir, { recursive: true });
  const changedUsername = {
    ...influencers[0],
    'Username I': 'demo_ig_01_updated',
    Number: '',
    Full_Mobile_Number: ''
  };
  const addedOne = {
    Name: 'Demo New Creator 13', Country: 'Egypt', 'Country Code': '+20',
    Number: '0000000013', 'Full_Mobile_Number': '+200000000013',
    'Username I': 'demo_ig_new13', 'Followers Count I': '14500',
    'Best Platform': 'Instagram', Main_Username: 'demo_new13',
    'Categories 1': 'Food', 'Categories 2': 'Travel'
  };
  const addedTwo = {
    Name: 'Demo New Creator 14', Country: 'Qatar', 'Country Code': '+974',
    Number: '0000000014', 'Full_Mobile_Number': '+9740000000014',
    'Username T': 'demo_tt_new14', 'Followers Count T': '28000',
    'Best Platform': 'TikTok', Main_Username: 'demo_new14',
    'Categories 1': 'Lifestyle', 'Categories 2': 'Technology'
  };
  const updatedRows = [
    changedUsername,
    {
      Name: 'Demo Shared Phone Row',
      Country: influencers[2].Country,
      'Country Code': influencers[2]['Country Code'],
      Number: influencers[2].Number,
      'Full_Mobile_Number': influencers[2].Full_Mobile_Number,
      'Username T': 'demo_shared_phone_row',
      'Best Platform': 'TikTok',
      Main_Username: 'demo_shared_phone_row'
    },
    addedOne,
    addedTwo
  ];
  const csv = [
    sheetHeaders.map(escapeCsv).join(','),
    ...updatedRows.map((record) => recordToSheetRow(record).map(escapeCsv).join(','))
  ].join('\r\n');
  const updateWorkbook = createXlsxWorkbook(sheetHeaders, updatedRows.map(recordToSheetRow));
  await Promise.all([
    writeFile(join(fixtureDir, 'demo-influencer-update.csv'), `\uFEFF${csv}`, 'utf8'),
    writeFile(join(fixtureDir, 'demo-influencer-update.xlsx'), updateWorkbook)
  ]);

  const imageFiles = [
    { name: 'demo-profile-01.png', data: createSyntheticPng(1) },
    { name: 'demo-profile-02.png', data: createSyntheticPng(2) }
  ];
  const photoSheet = createXlsxWorkbook(
    ['Influencer ID', 'Main Username', 'Influencer Name', 'Image File Name', 'Optional Notes'],
    influencers.slice(0, 2).map((record, index) => [
      record.id, record.Main_Username, record.Name, imageFiles[index].name, 'Synthetic demo image'
    ])
  );
  const imageArchive = createZipArchive(imageFiles);
  await Promise.all([
    writeFile(join(fixtureDir, 'demo-profile-photo-map.xlsx'), photoSheet),
    writeFile(join(fixtureDir, 'demo-profile-photos.zip'), imageArchive)
  ]);
  return { updateWorkbook, photoSheet, imageArchive };
}

async function seedDemo() {
  const { response: setupResponse } = await jsonRequest('/api/setup', {
    method: 'POST',
    body: { username: 'demo-admin', password: adminPassword }
  });
  let adminCookie = setupResponse.headers.get('set-cookie')?.split(';')[0];
  if (!adminCookie) throw new Error('Demo admin session was not created.');

  const countries = [
    { name: 'Saudi Arabia', code: '+966', city: 'Riyadh' },
    { name: 'Egypt', code: '+20', city: 'Cairo' },
    { name: 'Qatar', code: '+974', city: 'Doha' }
  ];
  const influencers = [];
  for (let index = 0; index < 12; index += 1) {
    const country = countries[index % countries.length];
    const incomplete = index >= 10;
    const sharedPhone = index === 2 || index === 5;
    const localNumber = sharedPhone ? '123456' : `000000${String(index + 1).padStart(4, '0')}`;
    const record = {
      Name: `Demo Creator ${String(index + 1).padStart(2, '0')}`,
      Country: country.name,
      Area: country.city,
      City: country.city,
      'Country Code': country.code,
      Number: localNumber,
      'Full_Mobile_Number': `${country.code}${localNumber}`,
      'Best Platform': ['Instagram', 'TikTok', 'Snapchat'][index % 3],
      Main_Username: `demo_creator_${String(index + 1).padStart(2, '0')}`,
      'Categories 1': ['Food', 'Fashion', 'Travel', 'Lifestyle'][index % 4],
      'Categories 2': index % 2 ? 'Technology' : 'Beauty',
      'Categories 3': '',
      'Categories 4': '',
      Classification: index % 2 ? 'Nano' : 'Micro',
      'Full Classification': index % 2 ? 'Nano Creator' : 'Micro Creator',
      Note: 'Synthetic demo record'
    };
    if (!incomplete) {
      record['Username I'] = `demo_ig_${String(index + 1).padStart(2, '0')}`;
      record['Followers Count I'] = String(12_000 + index * 8_100);
      record['Influencer Type I'] = 'Micro';
      record['Username T'] = `demo_tt_${String(index + 1).padStart(2, '0')}`;
      record['Followers Count T'] = String(18_000 + index * 7_300);
      record['Influencer Type T'] = 'Micro';
      record.Username = `demo_snap_${String(index + 1).padStart(2, '0')}`;
      record['Followers Count S'] = String(8_000 + index * 6_500);
      record['Influencer Type S'] = 'Nano';
      record.Verified = index % 4 === 0 ? 'Yes' : '';
      record.Mawthouq = index % 5 === 0 ? 'Yes' : '';
      record.Speak = 'Arabic';
      record.language = 'Arabic';
      record.Gender = index % 2 ? 'Female' : 'Male';
    }
    const { result } = await jsonRequest('/api/influencers', {
      method: 'POST', cookie: adminCookie, body: record
    });
    influencers.push(result.record);
  }
  if (influencers.length !== 12 || !influencers[0].id) throw new Error('The demo influencer set is incomplete.');

  const startDate = riyadhDate();
  const endDate = riyadhDate(30);
  const visitCampaign = (await jsonRequest('/api/campaigns', {
    method: 'POST', cookie: adminCookie, body: {
      campaignName: 'Demo collaboration campaign',
      companyName: 'Synthetic Demo Company',
      campaignType: 'visit',
      serviceType: 'influencer',
      startDate,
      endDate,
      targets: influencers.slice(0, 3).map((record, index) => ({
        id: record.id,
        visitDate: riyadhDate(index),
        visitTime: `1${index}:30`,
        visitCity: record.City,
        visitBranch: `Demo Branch ${index + 1}`,
        visitStatus: 'pending_confirmation'
      }))
    }
  })).result.campaign;

  const deliveryCampaign = (await jsonRequest('/api/campaigns', {
    method: 'POST', cookie: adminCookie, body: {
      campaignName: 'Demo delivery campaign',
      companyName: 'Synthetic Demo Company',
      campaignType: 'delivery',
      serviceType: 'ugc',
      startDate,
      endDate,
      targets: influencers.slice(3, 6).map((record, index) => ({
        id: record.id,
        ...(index < 2 ? {
          recipientName: `Demo Recipient ${index + 1}`,
          recipientPhone: '0000000000',
          deliveryCity: record.City,
          deliveryDistrict: 'Demo District',
          deliveryAddress: `Synthetic address ${index + 1}`,
          orderDetails: 'Synthetic product set',
          giftDetails: 'Synthetic gift bundle',
          shippingStatus: 'pending_preparation'
        } : { recipientName: 'Demo Recipient 3' })
      }))
    }
  })).result.campaign;

  const potentialOffer = (await jsonRequest('/api/client-catalogs', {
    method: 'POST', cookie: adminCookie, body: {
      brandId: 'fkretk',
      offerName: 'Demo prospective offer',
      clientName: 'Demo Prospective Client',
      companyName: 'Synthetic Prospective Company',
      influencerIds: influencers.slice(0, 6).map((record) => record.id),
      offerStatus: 'published'
    }
  })).result;

  const schedule = (await jsonRequest('/api/visit-schedules', {
    method: 'POST', cookie: adminCookie, body: {
      title: 'Demo public visit schedule',
      clientName: 'Demo Visits Client',
      clientCompany: 'Synthetic Visits Company',
      clientNote: 'Synthetic demo schedule: three dates, a cancellation, and a confirmed visit.'
    }
  })).result.schedule;
  await jsonRequest(`/api/visit-schedules/${schedule.id}/visits`, {
    method: 'POST', cookie: adminCookie, body: {
      visits: [
        { influencerId: influencers[4].id, date: startDate, startTime: '10:00', endTime: '11:00', branchName: 'Demo Branch A' },
        { influencerId: influencers[1].id, date: startDate, startTime: '12:00', endTime: '13:00', branchName: 'Demo Branch B' },
        { influencerId: influencers[2].id, date: riyadhDate(1), startTime: '14:00', endTime: '15:00', branchName: 'Demo Branch C' },
        { influencerId: influencers[3].id, date: riyadhDate(2), startTime: '16:00', endTime: '17:00', branchName: 'Demo Branch D' },
        { influencerId: influencers[0].id, date: riyadhDate(1), startTime: '10:00', endTime: '11:00', branchName: 'Demo Branch E' }
      ]
    }
  });
  const visitList = (await jsonRequest('/api/visit-schedules', { cookie: adminCookie })).result.schedules
    .find((item) => item.id === schedule.id)?.visits;
  if (!visitList || visitList.length !== 5) throw new Error('The demo visit schedule is incomplete.');
  const cancelledVisit = visitList.find((visit) => visit.date === riyadhDate(1)
    && visit.username === influencers[2].Main_Username);
  const confirmedVisit = visitList.find((visit) => visit.date === riyadhDate(2));
  if (!cancelledVisit || !confirmedVisit) throw new Error('The demo visit status fixtures are incomplete.');
  await jsonRequest(`/api/visit-schedules/${schedule.id}/visits/${cancelledVisit.id}`, {
    method: 'PATCH', cookie: adminCookie,
    body: { statusOverride: 'cancelled', reason: 'Synthetic demo cancellation.' }
  });
  await jsonRequest(`/api/visit-schedules/${schedule.id}/visits/${confirmedVisit.id}`, {
    method: 'PATCH', cookie: adminCookie,
    body: { statusOverride: 'completed', reason: 'Synthetic demo confirmation.' }
  });
  const visitLink = (await jsonRequest(`/api/visit-schedules/${schedule.id}/publish`, {
    method: 'POST', cookie: adminCookie, body: {}
  })).result.url;
  const secondSchedule = (await jsonRequest('/api/visit-schedules', {
    method: 'POST', cookie: adminCookie, body: {
      title: 'Demo second client visit schedule',
      clientName: 'Demo Second Visits Client',
      clientCompany: 'Synthetic Second Visits Company',
      clientNote: 'Synthetic second-client schedule for the same creator at a separate time.'
    }
  })).result.schedule;
  await jsonRequest(`/api/visit-schedules/${secondSchedule.id}/visits`, {
    method: 'POST', cookie: adminCookie, body: {
      visits: [{
        influencerId: influencers[0].id,
        date: riyadhDate(1),
        startTime: '11:00',
        endTime: '12:00',
        branchName: 'Demo Second Client Branch'
      }]
    }
  });
  const secondVisitLink = (await jsonRequest(`/api/visit-schedules/${secondSchedule.id}/publish`, {
    method: 'POST', cookie: adminCookie, body: {}
  })).result.url;
  const firstPublicSchedule = (await jsonRequest(
    `/api/public-visit-schedules/${new URL(visitLink).pathname.split('/').pop()}`
  )).result;
  const secondPublicSchedule = (await jsonRequest(
    `/api/public-visit-schedules/${new URL(secondVisitLink).pathname.split('/').pop()}`
  )).result;
  const firstCreatorVisit = firstPublicSchedule.visits.find((visit) =>
    visit.username === influencers[0].Main_Username);
  const secondCreatorVisit = secondPublicSchedule.visits.find((visit) =>
    visit.username === influencers[0].Main_Username);
  assert.equal(firstPublicSchedule.visits.length, 5);
  assert.equal(secondPublicSchedule.visits.length, 1);
  assert.equal(firstCreatorVisit?.date, riyadhDate(1));
  assert.equal(firstCreatorVisit?.startTime, '10:00');
  assert.equal(secondCreatorVisit?.date, riyadhDate(1));
  assert.equal(secondCreatorVisit?.startTime, '11:00');
  assert.equal(firstPublicSchedule.visits.some((visit) => visit.startTime === '11:00'), false);
  assert.equal(secondPublicSchedule.visits.some((visit) => visit.startTime === '10:00'), false);
  const permanentQr = (await jsonRequest(`/api/influencers/${influencers[0].id}/checkin-link`, {
    cookie: adminCookie
  })).result;
  const permanentToken = new URL(permanentQr.checkinPath, publicBaseUrl).pathname.split('/').pop();
  const nearestAppointmentScan = (await jsonRequest(`/api/public-visit-checkin/${permanentToken}`, {
    method: 'POST', body: { locationAvailable: false }
  })).result;
  assert.equal(nearestAppointmentScan.status, 'confirmed');
  assert.equal(nearestAppointmentScan.visitDate, riyadhDate(1));
  assert.equal(nearestAppointmentScan.visitTime, '10:00');
  const { updateWorkbook, photoSheet, imageArchive } = await createFixtures(influencers);

  const importPreview = (await jsonRequest('/api/import/preview', {
    method: 'POST', cookie: adminCookie,
    body: { fileName: 'demo-influencer-update.xlsx', fileBase64: updateWorkbook.toString('base64') }
  })).result.preview;
  if (!importPreview?.integrity) throw new Error('The synthetic update-sheet preview did not complete.');
  if (importPreview.integrity.updates !== 1 || importPreview.integrity.creates !== 3
    || importPreview.integrity.sharedPhoneRows.length !== 1 || importPreview.integrity.conflicts !== 0) {
    throw new Error(`The synthetic update-sheet preview is incomplete: ${JSON.stringify(importPreview.integrity)}`);
  }
  const photoPreview = (await jsonRequest('/api/influencer-photos/preview', {
    method: 'POST', cookie: adminCookie,
    body: {
      fileName: 'demo-profile-photo-map.xlsx',
      fileBase64: photoSheet.toString('base64'),
      imageArchiveBase64: imageArchive.toString('base64')
    }
  })).result;
  if (photoPreview.summary.ready !== 2) {
    throw new Error(`The synthetic profile-photo ZIP preview is not ready: ${JSON.stringify({
      summary: photoPreview.summary,
      items: photoPreview.items
    })}`);
  }

  const links = [potentialOffer.url, visitLink, secondVisitLink];
  if (links.some((link) => new URL(link).origin !== publicBaseUrl)) {
    throw new Error('A generated demo link does not use FIKRATAK_PUBLIC_BASE_URL.');
  }
  const influencerQr = await jsonRequest(`/api/influencers/${influencers[0].id}/checkin-link`, { cookie: adminCookie });
  if (new URL(influencerQr.result.checkinPath).origin !== publicBaseUrl) {
    throw new Error('The influencer QR link does not use FIKRATAK_PUBLIC_BASE_URL.');
  }

  return {
    adminCookie,
    influencers,
    potentialOffer,
    visitLink,
    secondVisitLink,
    importPreview,
    photoPreview
  };
}

async function main() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const demoDatabase = new DatabaseSync(databasePath);
  demoDatabase.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE influencers (
      id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      phone_key TEXT,
      archived_at TEXT,
      archived_by TEXT,
      archive_previous_status TEXT,
      archive_previous_workflow TEXT
    );
    CREATE TABLE influencer_accounts (
      influencer_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      normalized_username TEXT NOT NULL,
      PRIMARY KEY (platform, normalized_username)
    );
    CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE interest_catalog (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE audit_events (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      actor_username TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      section TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      entity_label TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
      http_status INTEGER NOT NULL,
      old_values_json TEXT NOT NULL DEFAULT '',
      new_values_json TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL
    );
    CREATE TABLE campaigns (
      id TEXT PRIMARY KEY,
      campaign_name TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      company_name TEXT NOT NULL DEFAULT '',
      campaign_type TEXT NOT NULL DEFAULT 'visit',
      execution_mode TEXT NOT NULL DEFAULT 'visit',
      qr_enabled INTEGER NOT NULL DEFAULT 1,
      service_type TEXT NOT NULL DEFAULT 'influencer',
      start_date TEXT,
      end_date TEXT,
      field_visibility TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE campaign_schedule (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE campaign_targets (
      campaign_id TEXT NOT NULL,
      influencer_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      execution_type TEXT NOT NULL DEFAULT 'visit',
      visit_date TEXT,
      visit_time TEXT,
      visit_city TEXT,
      visit_branch TEXT,
      visit_address TEXT,
      visit_status TEXT,
      visit_notes TEXT,
      coverage_notes TEXT,
      delivery_recipient_name TEXT,
      delivery_recipient_phone TEXT,
      delivery_courier_contact TEXT,
      delivery_city TEXT,
      delivery_district TEXT,
      delivery_address TEXT,
      delivery_map_link TEXT,
      delivery_order_details TEXT,
      delivery_notes TEXT,
      gift_details TEXT NOT NULL DEFAULT '',
      visit_location TEXT,
      shipping_status TEXT,
      shipping_carrier TEXT,
      tracking_number TEXT,
      delivery_date TEXT,
      coverage_status TEXT,
      checkin_token TEXT
    );
    CREATE TABLE client_accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT,
      client_name TEXT NOT NULL,
      company_name TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE public_visit_schedules (
      id TEXT PRIMARY KEY,
      client_account_id TEXT,
      campaign_id TEXT,
      title TEXT NOT NULL,
      client_note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      active INTEGER NOT NULL DEFAULT 1,
      token_hash TEXT UNIQUE,
      link_ciphertext TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE public_visits (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      influencer_id TEXT NOT NULL,
      visit_date TEXT,
      start_time TEXT,
      end_time TEXT,
      status_override TEXT,
      status_override_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  demoDatabase.close();
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    FIKRATAK_DEMO_MODE: '1',
    PORT: String(settings.port),
    FIKRATAK_HOST: bindHost,
    FIKRATAK_DATA_DIR: dataDir,
    FIKRATAK_BACKUP_DIR: backupDir,
    FIKRATAK_LINK_KEY: linkKey,
    FIKRATAK_PUBLIC_BASE_URL: publicBaseUrl,
    FIKRATAK_ENABLE_VISIT_QR_MIGRATION: '1',
    FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION: '1'
  };
  delete env.FIKRATAK_ALLOWED_ORIGINS;
  delete env.FIKRATAK_SETUP_TOKEN;
  app = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: projectDir,
    env,
    stdio: 'inherit'
  });
  appExit = new Promise((resolveExit) => {
    app.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  const stop = () => {
    stopping = true;
    if (app.exitCode === null && app.signalCode === null) app.kill();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    await waitUntilReady();
    const demo = await seedDemo();
    const publicLink = (path) => new URL(path, publicBaseUrl).href;
    console.log('\nDemo data is ready in an isolated temporary SQLite database.');
    console.log(`Application: ${publicLink('/')}`);
    console.log(`Admin login: demo-admin / ${adminPassword}`);
    console.log(`Prospective offer: ${demo.potentialOffer.url}`);
    console.log(`Visit schedule: ${demo.visitLink}`);
    console.log(`Second client visit schedule: ${demo.secondVisitLink}`);
    console.log(`Demo update CSV / XLSX and photo map / ZIP: ${fixtureDir}`);
    await appExit;
    if (!stopping) throw new Error('The demo server stopped unexpectedly.');
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (app && app.exitCode === null && app.signalCode === null) {
      app.kill();
      await appExit;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

await main();
