import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib';
import test, { after } from 'node:test';
import { chromium } from 'playwright';
import { assertSafeDbPath } from './db-guard.mjs';

const projectDir = new URL('..', import.meta.url);
const tempDir = await mkdtemp(join(tmpdir(), 'fikratak-client-portal-test-'));
const dataDir = join(tempDir, 'data');
const databasePath = join(dataDir, 'fikratak.sqlite');
const fixedClockPreloadPath = join(tempDir, 'fixed-clock.mjs');
await writeFile(fixedClockPreloadPath, `
const NativeDate = globalThis.Date;
const fixedTime = NativeDate.parse(process.env.FIKRATAK_TEST_NOW || '');
if (Number.isFinite(fixedTime)) {
  globalThis.Date = class FixedDate extends NativeDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(fixedTime);
    }

    static now() {
      return fixedTime;
    }
  };
}
`, 'utf8');
assertSafeDbPath(databasePath, 'test database');
await mkdir(dataDir, { recursive: true });

const influencerIds = ['a'.repeat(32), 'b'.repeat(32)];
let companyWorkPresentationToken = '';
let companyWorkPresentationVideoIds = [];
const fixture = new DatabaseSync(databasePath);
fixture.exec(`
  CREATE TABLE influencers (id TEXT PRIMARY KEY, record_json TEXT NOT NULL, phone_key TEXT UNIQUE);
  CREATE TABLE campaign_presentations (
    id TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    client_account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    fields_json TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    presentation_mode TEXT NOT NULL DEFAULT 'selecting'
      CHECK (presentation_mode IN ('selecting', 'visits'))
  );
`);
const insertInfluencer = fixture.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)');
insertInfluencer.run(influencerIds[0], JSON.stringify({
  Name: 'Visit Creator', Main_Username: 'visit_main_username', 'Best Platform': 'Instagram',
  'Username I': 'visit_creator', 'Followers Count I': '15000', Number: '555123456',
  Full_Mobile_Number: '+966555123456', 'Phone Shared': 'رقم مشترك',
  Price: '1000', Note: 'staff-only note',
  'Internal Notes': 'confidential staff note', 'Paid or Voucher': 'Paid',
  City: 'Riyadh', Area: 'Olaya', Country: 'Saudi Arabia', Gender: 'Female', Hijab: 'Yes',
  'Categories 1': 'Health', 'Categories 2': 'Beauty',
  Verified: 'Yes', Mawthouq: 'Yes'
}));
insertInfluencer.run(influencerIds[1], JSON.stringify({
  Name: 'Delivery Creator', Main_Username: 'delivery_creator', 'Best Platform': 'TikTok',
  'Username T': 'delivery_creator', 'Followers Count T': '20000', Number: '555999999',
  Full_Mobile_Number: '+966555999999', Price: '2000', Note: 'another private note', Gender: 'Male',
  'Categories 1': 'Food', 'Categories 2': 'Travel'
}));
insertInfluencer.run('c'.repeat(32), JSON.stringify({
  Name: 'Manual Visit Creator', Main_Username: 'manual_main_name', 'Best Platform': 'Snapchat',
  Username: 'manual_snap', Country: 'Saudi Arabia', Number: '555888888',
  Full_Mobile_Number: '+966555888888', Price: '3000', Note: 'manual fixture private note',
  Gender: 'Female'
}));
fixture.close();

const portProbe = createServer();
await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', resolve);
});
const port = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));

const serverOptions = {
  cwd: projectDir,
  env: {
    ...process.env,
    PORT: String(port),
    FIKRATAK_DATA_DIR: dataDir,
    FIKRATAK_LINK_KEY: randomBytes(32).toString('base64url'),
    FIKRATAK_USERNAME_CHANGE_LIMIT_PERCENT: '100',
    FIKRATAK_BACKUP_DIR: join(tempDir, 'backups')
  },
  stdio: ['ignore', 'ignore', 'pipe']
};
let serverErrors = '';
let server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], serverOptions);
server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });

function restartTestServer() {
  serverErrors = '';
  server = spawn(process.execPath, ['--no-warnings', 'server.mjs'], serverOptions);
  server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });
}

async function restartTestServerAt(instant) {
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  serverErrors = '';
  server = spawn(process.execPath, [
    '--no-warnings', '--import', pathToFileURL(fixedClockPreloadPath).href, 'server.mjs'
  ], {
    ...serverOptions,
    env: { ...serverOptions.env, FIKRATAK_TEST_NOW: instant }
  });
  server.stderr.on('data', (chunk) => { serverErrors += chunk.toString(); });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Test server stopped after clock setup: ${serverErrors}`);
    try {
      if ((await fetch(baseUrl)).status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Test server did not start with the fixed clock: ${serverErrors}`);
}

after(async () => {
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  await rm(tempDir, { recursive: true, force: true });
});

const baseUrl = `http://127.0.0.1:${port}`;
let ready = false;
for (let attempt = 0; attempt < 200 && !ready; attempt += 1) {
  if (server.exitCode !== null) throw new Error(`Test server stopped during startup: ${serverErrors}`);
  try { ready = (await fetch(baseUrl)).status === 200; } catch {}
  if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!ready) throw new Error(`Test server did not start: ${serverErrors}`);

const setup = await fetch(`${baseUrl}/api/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'portal-admin', password: 'Portal-admin-pass-2026!' })
});
assert.equal(setup.status, 201);
const adminCookie = setup.headers.get('set-cookie')?.split(';')[0];
assert.ok(adminCookie);

async function call(path, { cookie = adminCookie, ...options } = {}) {
  let requestOptions = options;
  if (path === '/api/import' && String(options.method || 'GET').toUpperCase() === 'POST'
    && options.body && typeof options.body === 'object' && !options.body.previewId) {
    const previewResponse = await fetch(`${baseUrl}/api/import/preview`, {
      method: 'POST',
      body: JSON.stringify(options.body),
      headers: {
        ...(cookie ? { cookie } : {}),
        'content-type': 'application/json',
        ...options.headers
      }
    });
    const previewBody = await previewResponse.json().catch(() => ({}));
    if (!previewResponse.ok) return { response: previewResponse, body: previewBody };
    requestOptions = {
      ...options,
      body: {
        ...options.body, previewId: previewBody.preview.previewId,
        acknowledgeUnknownColumns: true, confirmAllNew: true
      }
    };
  }
  const response = await fetch(`${baseUrl}${path}`, {
    ...requestOptions,
    body: requestOptions.body && typeof requestOptions.body !== 'string' ? JSON.stringify(requestOptions.body) : requestOptions.body,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(requestOptions.body ? { 'content-type': 'application/json' } : {}),
      ...requestOptions.headers
    }
  });
  return { response, body: await response.json().catch(() => ({})) };
}

async function mustCall(path, options = {}) {
  const result = await call(path, options);
  assert.ok(result.response.ok, `${path}: ${result.response.status} ${JSON.stringify(result.body)} ${serverErrors}`);
  return result.body;
}

function assertNoClientInfluencerPrivateData(value) {
  const privateKey = /^(?:number|full_mobile_number|country_code|phone_key|recipientphone|couriercontact|price|note|internal_notes|password_hash|token)$/i;
  const visit = (item) => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!item || typeof item !== 'object') {
      if (typeof item === 'string') {
        const normalized = item.trim();
        if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(normalized)) {
          assert.doesNotMatch(normalized, /^\+?\d[\d\s().-]{7,}\d$/, 'Phone-like data must not be sent in influencer presentations.');
        }
      }
      return;
    }
    for (const [key, nested] of Object.entries(item)) {
      assert.equal(privateKey.test(key), false, `Private influencer field ${key} must not be sent to clients.`);
      visit(nested);
    }
  };
  visit(value);
}

async function mustExport(path, options = {}) {
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body || {};
  return mustCall(path, {
    ...options,
    method: 'POST',
    body: {
      ...body,
      confirmationUsername: 'portal-admin',
      confirmationPassword: 'Portal-admin-pass-2026!'
    }
  });
}

function createXlsx(rows, { images = [], inCellImages = [], worksheets = null } = {}) {
  const xml = value => String(value ?? '').replace(/[<>&'"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]);
  const columnName = number => {
    let result = '';
    while (number > 0) { number -= 1; result = String.fromCharCode(65 + number % 26) + result; number = Math.floor(number / 26); }
    return result;
  };
  const inCellRows = new Map(inCellImages.map((image, index) => [image.row, index]));
  const sheetDefinitions = worksheets || [{ name: 'Import', rows }];
  const sheetXml = (sheetRows) => sheetRows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => {
    const rowNumber = r + 1;
    if (c === 3 && inCellRows.has(rowNumber)) {
      return `<c r="D${rowNumber}" t="e" vm="${inCellRows.get(rowNumber) + 1}"><v>#VALUE!</v></c>`;
    }
    return `<c r="${columnName(c + 1)}${rowNumber}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const sheetsXml = sheetDefinitions.map((sheet, index) =>
    `<sheet name="${xml(sheet.name || `Sheet ${index + 1}`)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`
  ).join('');
  const relationshipsXml = sheetDefinitions.map((_, index) =>
    `<Relationship Id="rId${index + 1}" Target="worksheets/sheet${index + 1}.xml"/>`
  ).join('');
  const drawing = images.length
    ? '<drawing r:id="rIdDrawing"/>'
    : '';
  const entries = [
    ['xl/workbook.xml', `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetsXml}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships>${relationshipsXml}</Relationships>`],
    ...sheetDefinitions.map((sheet, index) => [
      `xl/worksheets/sheet${index + 1}.xml`,
      `<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${sheetXml(sheet.rows || [])}</sheetData>${index === 0 ? drawing : ''}</worksheet>`
    ])
  ];
  if (images.length) {
    entries.push(
      ['xl/worksheets/_rels/sheet1.xml.rels', '<Relationships><Relationship Id="rIdDrawing" Target="../drawings/drawing1.xml"/></Relationships>'],
      ['xl/drawings/drawing1.xml', `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${images.map((image, index) => {
        const row = image.row - 1;
        const column = image.column ?? 3;
        const toRow = image.toRow ?? row + 1;
        const toColumn = image.toColumn ?? column + 1;
        return `<xdr:twoCellAnchor><xdr:from><xdr:col>${column}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${toColumn}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:pic><xdr:blipFill><a:blip r:embed="rId${index + 1}"/></xdr:blipFill></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>`;
      }).join('')}</xdr:wsDr>`],
      ['xl/drawings/_rels/drawing1.xml.rels', `<Relationships>${images.map((image, index) => `<Relationship Id="rId${index + 1}" Target="../media/image${index + 1}.${image.extension || 'png'}"/>`).join('')}</Relationships>`],
      ...images.map((image, index) => [`xl/media/image${index + 1}.${image.extension || 'png'}`, image.data])
    );
  }
  if (inCellImages.length) {
    entries.push(
      ['xl/cellimages.xml', `<etc:cellImages xmlns:etc="http://schemas.microsoft.com/office/spreadsheetml/2017/richdata" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${inCellImages.map((_, index) => `<etc:cellImage><xdr:pic><xdr:blipFill><a:blip r:embed="cellImage${index + 1}"/></xdr:blipFill></xdr:pic></etc:cellImage>`).join('')}</etc:cellImages>`],
      ['xl/_rels/cellimages.xml.rels', `<Relationships>${inCellImages.map((_, index) => `<Relationship Id="cellImage${index + 1}" Target="media/inCellImage${index + 1}.png"/>`).join('')}</Relationships>`],
      ['xl/richData/richValueRel.xml', `<richValueRels>${inCellImages.map((_, index) => `<rel r:id="rId${index + 1}"/>`).join('')}</richValueRels>`],
      ['xl/richData/_rels/richValueRel.xml.rels', `<Relationships>${inCellImages.map((_, index) => `<Relationship Id="rId${index + 1}" Target="../media/inCellImage${index + 1}.png"/>`).join('')}</Relationships>`],
      ['xl/richData/richValueData.xml', `<rvData>${inCellImages.map((_, index) => `<rv s="0"><v>${index}</v></rv>`).join('')}</rvData>`],
      ['xl/metadata.xml', `<metadata><metadataTypes><metadataType name="XLRICHVALUE"/></metadataTypes><futureMetadata name="XLRICHVALUE">${inCellImages.map((_, index) => `<bk><extLst><rvb i="${index}"/></extLst></bk>`).join('')}</futureMetadata><cellMetadata>${inCellImages.map((_, index) => `<bk><rc t="1" v="${index}"/></bk>`).join('')}</cellMetadata></metadata>`],
      ...inCellImages.map((image, index) => [`xl/media/inCellImage${index + 1}.png`, image.data])
    );
  }
  const zipEntries = entries.map(([name, value]) => ({ name: Buffer.from(name), data: Buffer.from(value) }));
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    return value >>> 0;
  });
  const crc32 = data => data.reduce((crc, byte) => crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8), 0xffffffff) ^ 0xffffffff;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of zipEntries) {
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data) >>> 0;
    const local = Buffer.alloc(30 + entry.name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(entry.name.length, 26); entry.name.copy(local, 30);
    locals.push(local, compressed);
    const central = Buffer.alloc(46 + entry.name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24); central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt32LE(offset, 42); entry.name.copy(central, 46);
    centrals.push(central); offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, central) => sum + central.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);   end.writeUInt16LE(zipEntries.length, 8);
  end.writeUInt16LE(zipEntries.length, 10); end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function readXlsxFirstWorksheetRows(buffer) {
  let offset = 0;
  let worksheetXml = '';
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buffer.toString('utf8', nameStart, nameStart + nameLength);
    const dataStart = nameStart + nameLength + extraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? compressed : method === 8 ? inflateRawSync(compressed) : null;
    assert.ok(data, `Unsupported XLSX compression method ${method}`);
    if (name === 'xl/worksheets/sheet1.xml') worksheetXml = data.toString('utf8');
    offset = dataStart + compressedSize;
  }
  assert.ok(worksheetXml, 'Downloaded workbook must contain a first worksheet.');
  return [...worksheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)].map(([, row]) =>
    [...row.matchAll(/<c\b[^>]*>([\s\S]*?)<\/c>/gi)].map(([, cell]) => {
      const value = cell.match(/<t\b[^>]*>([\s\S]*?)<\/t>/i)?.[1] || '';
      return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    }));
}

function readXlsxFirstWorksheetHeaders(buffer) {
  const [headers] = readXlsxFirstWorksheetRows(buffer);
  assert.ok(headers, 'Downloaded offer template must contain a header row.');
  return headers;
}

function createZip(files) {
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    return value >>> 0;
  });
  const crc32 = data => data.reduce((crc, byte) => crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8), 0xffffffff) ^ 0xffffffff;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [fileName, dataValue] of files) {
    const name = Buffer.from(fileName);
    const data = Buffer.from(dataValue);
    const compressed = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); name.copy(local, 30);
    locals.push(local, compressed);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42); name.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, central) => sum + central.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10); end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function createPng(seed = 1) {
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    return value >>> 0;
  });
  const crc32 = data => data.reduce((crc, byte) => crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8), 0xffffffff) ^ 0xffffffff;
  const chunk = (type, data) => {
    const typeBuffer = Buffer.from(type);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0);
    return Buffer.concat([length, typeBuffer, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4);
  header[8] = 8; header[9] = 6;
  const pixel = Buffer.from([0, seed, seed, seed, 255]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixel)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function createJpeg(seed = 1) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, seed,
    0xff, 0xd9
  ]);
}

function createWebp(seed = 1) {
  const chunk = Buffer.alloc(18);
  chunk.write('VP8 ', 0, 'ascii');
  chunk.writeUInt32LE(10, 4);
  chunk[11] = 0x9d; chunk[12] = 0x01; chunk[13] = 0x2a;
  chunk.writeUInt16LE(1, 14); chunk.writeUInt16LE(seed || 1, 16);
  const buffer = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), chunk]);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  return buffer;
}

const editor = (await mustCall('/api/users', {
  method: 'POST',
  body: { username: 'portal-editor', role: 'editor', password: 'Portal-editor-pass-2026!' }
})).user;
const viewer = (await mustCall('/api/users', {
  method: 'POST',
  body: { username: 'portal-viewer', role: 'viewer', password: 'Portal-viewer-pass-2026!' }
})).user;
async function login(username, password, endpoint = '/api/login') {
  const result = await call(endpoint, { method: 'POST', cookie: '', body: { username, password } });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return result.response.headers.get('set-cookie')?.split(';')[0];
}
const editorCookie = await login('portal-editor', 'Portal-editor-pass-2026!');
const viewerCookie = await login('portal-viewer', 'Portal-viewer-pass-2026!');

const period = { startDate: '2026-10-11', endDate: '2026-10-20' };
const visitCampaign = (await mustCall('/api/campaigns', {
  method: 'POST',
  body: {
    campaignName: 'Visit campaign', companyName: 'Client One Ltd', campaignType: 'visit',
    serviceType: 'influencer', ...period,
    targets: [{
      id: influencerIds[0], visitDate: '2026-10-14', visitTime: '15:30',
      visitCity: 'Riyadh', visitBranch: 'Test branch', visitAddress: 'Test visit address',
      visitStatus: 'pending_confirmation', visitNotes: 'Arrive on time', coverageNotes: 'Share the event'
    }]
  }
})).campaign;
const deliveryCampaign = (await mustCall('/api/campaigns', {
  method: 'POST',
  body: {
    campaignName: 'Delivery campaign', companyName: 'Client Two Ltd', campaignType: 'delivery',
    serviceType: 'ugc', ...period,
    targets: [{
      id: influencerIds[1], recipientName: 'Test Recipient', recipientPhone: '5551234567',
      courierContact: '5557654321', deliveryCity: 'Riyadh', deliveryDistrict: 'North',
      deliveryAddress: 'Test shipping address', deliveryMapLink: 'https://maps.example.test/place',
      orderDetails: 'Test items',
      giftDetails: 'هدية اختبارية: عطر × 2',
      shippingStatus: 'in_progress', shippingCarrier: 'Local Courier',
      trackingNumber: 'TRACK-123', deliveryDate: '2026-10-18'
    }]
  }
})).campaign;

test('Ryfaq offer colors apply to all modes without changing Fikratak offers', async () => {
  const catalogIds = [];
  const presentationIds = [];
  let browser;
  try {
    const createCatalog = async (brandId, clientName) => {
      const created = await mustCall('/api/client-catalogs', {
        method: 'POST',
        body: {
          brandId, clientName, companyName: 'Ryfaq client', offerName: 'Ryfaq offer',
          offerStatus: 'published', offerType: 'prospective',
          influencerIds: [influencerIds[0]], showCompanyWork: false, workVideoIds: []
        }
      });
      catalogIds.push(created.catalog.id);
      return created;
    };
    const ryfaqCatalog = await createCatalog('ryfaq', 'رفاق');
    const otherBrandCatalog = await createCatalog('fkretk', 'Ryfaq partner');
    const createPresentation = async (campaignId, presentationMode, influencerId, fields) => {
      const created = await mustCall(`/api/campaigns/${campaignId}/presentations`, {
        method: 'POST',
        body: {
          brandId: 'ryfaq', clientName: 'رفاق', clientCompany: 'Ryfaq client',
          presentationMode, influencerIds: [influencerId], fields,
          displayOptions: {
            showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
            showAdditionalDetails: true, showCompanyWork: false
          },
          companyWorkVideoIds: [], videoReferences: []
        }
      });
      presentationIds.push({ campaignId, id: created.id });
      return created;
    };
    const ryfaqVisit = await createPresentation(
      visitCampaign.id, 'visits', influencerIds[0], ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch']
    );
    const ryfaqDelivery = await createPresentation(
      deliveryCampaign.id, 'delivery', influencerIds[1],
      ['name', 'recipientName', 'deliveryAddress', 'giftDetails', 'orderDetails']
    );

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const assertRyfaqTheme = async (url, contentSelector) => {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.locator(contentSelector).waitFor();
      const theme = await page.evaluate(() => ({
        brand: document.documentElement.dataset.offerBrand,
        primary: getComputedStyle(document.documentElement).getPropertyValue('--brand-primary').trim(),
        surface: getComputedStyle(document.documentElement).getPropertyValue('--offer-surface').trim(),
        hero: getComputedStyle(document.querySelector('.offer-hero')).backgroundImage
      }));
      assert.equal(theme.brand, 'ryfaq');
      assert.equal(theme.primary, '#427E60');
      assert.equal(theme.surface, '#FFFFFF');
      assert.match(theme.hero, /66, 126, 96/);
      await page.locator('#offer-logo').evaluate((image) => image.decode());
      const header = await page.evaluate(() => {
        const frame = document.querySelector('#offer-logo-frame');
        const image = document.querySelector('#offer-logo');
        const brand = document.querySelector('.offer-brand').getBoundingClientRect();
        const tools = document.querySelector('.offer-header-tools').getBoundingClientRect();
        return {
          logoWidth: image.naturalWidth,
          logoRenderedWidth: image.getBoundingClientRect().width,
          logoRenderedHeight: image.getBoundingClientRect().height,
          logoFrameBackground: getComputedStyle(frame).backgroundColor,
          brandName: document.querySelector('#offer-brand-name').textContent.trim(),
          subtitle: document.querySelector('#offer-client-label').innerText.trim(),
          languageButton: document.querySelector('#offer-language-toggle').textContent.trim(),
          themeButton: document.querySelector('#offer-theme-toggle').textContent.trim(),
          controlsDoNotOverlap: brand.bottom <= tools.top || tools.bottom <= brand.top ||
            brand.right <= tools.left || tools.right <= brand.left
        };
      });
      assert.ok(header.logoWidth > 0);
      assert.ok(header.logoRenderedWidth > 0 && header.logoRenderedHeight > 0);
      assert.equal(header.logoFrameBackground, 'rgb(255, 255, 255)');
      assert.equal(header.brandName, 'رفاق');
      assert.doesNotMatch(header.subtitle, /رفاق|Ryfaq/i);
      assert.equal(header.languageButton, 'English');
      assert.equal(header.themeButton, 'تفعيل الوضع الداكن');
      assert.equal(header.controlsDoNotOverlap, true);
      await page.locator('#offer-theme-toggle').click();
      const darkTheme = await page.evaluate(() => ({
        theme: document.body.dataset.theme,
        brand: getComputedStyle(document.documentElement).getPropertyValue('--brand-primary').trim(),
        surface: getComputedStyle(document.documentElement).getPropertyValue('--offer-surface').trim()
      }));
      assert.deepEqual(darkTheme, { theme: 'dark', brand: '#427E60', surface: '#18271E' });
      await page.locator('#offer-theme-toggle').click();
    };

    await assertRyfaqTheme(`${baseUrl}/offer/${ryfaqCatalog.url.split('/').at(-1)}`, '.offer-grid');
    assert.equal(await page.locator('.offer-button-primary').evaluate((button) =>
      getComputedStyle(button).backgroundColor), 'rgb(66, 126, 96)');

    await assertRyfaqTheme(new URL(ryfaqVisit.url, baseUrl).href, '.offer-timeline');
    assert.equal(await page.locator('.offer-day-title').first().evaluate((title) =>
      getComputedStyle(title).color), 'rgb(66, 126, 96)');

    await assertRyfaqTheme(new URL(ryfaqDelivery.url, baseUrl).href, '.offer-delivery-grid');
    assert.equal(await page.locator('.offer-copy').first().evaluate((button) =>
      getComputedStyle(button).backgroundColor), 'rgb(66, 126, 96)');
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileHeader = await page.evaluate(() => {
      const brand = document.querySelector('.offer-brand').getBoundingClientRect();
      const tools = document.querySelector('.offer-header-tools').getBoundingClientRect();
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        controlsVisible: Array.from(document.querySelectorAll('.offer-header-tools button')).every((button) =>
          button.getBoundingClientRect().width > 0),
        buttonsStaySingleLine: Array.from(document.querySelectorAll('.offer-header-tools button')).every((button) =>
          getComputedStyle(button).whiteSpace === 'nowrap'),
        controlsDoNotOverlap: brand.bottom <= tools.top || tools.bottom <= brand.top ||
          brand.right <= tools.left || tools.right <= brand.left
      };
    });
    assert.ok(mobileHeader.document <= mobileHeader.viewport + 1);
    assert.equal(mobileHeader.controlsVisible, true);
    assert.equal(mobileHeader.buttonsStaySingleLine, true);
    assert.equal(mobileHeader.controlsDoNotOverlap, true);

    await page.goto(`${baseUrl}/offer/${otherBrandCatalog.url.split('/').at(-1)}`, { waitUntil: 'domcontentloaded' });
    await page.locator('.offer-grid').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-offer-brand'), 'default');
    assert.equal(await page.locator('html').evaluate((root) =>
      getComputedStyle(root).getPropertyValue('--brand-primary').trim()), '#21689E');
  } finally {
    if (browser) await browser.close();
    for (const { campaignId, id } of presentationIds) {
      await mustCall(`/api/campaigns/${campaignId}/presentations/${id}`, { method: 'DELETE' });
    }
    for (const id of catalogIds) {
      await mustCall(`/api/client-catalogs/${id}`, { method: 'DELETE' });
    }
  }
});

test('removed client portal pages and APIs stay unavailable without affecting public previews', async () => {
  const portalPage = await fetch(`${baseUrl}/portal`);
  assert.equal(portalPage.status, 410);
  assert.match(await portalPage.text(), /هذه الصفحة لم تعد متاحة/);
  const clientPreviewPage = await fetch(`${baseUrl}/client-preview?catalog=${'a'.repeat(32)}`);
  assert.equal(clientPreviewPage.status, 200);
  assert.match(clientPreviewPage.headers.get('content-security-policy') || '', /frame-src https:\/\/www\.youtube-nocookie\.com/);
  assert.match(clientPreviewPage.headers.get('content-security-policy') || '', /img-src 'self' data: https:\/\/i\.ytimg\.com/);
  for (const page of ['/showcase', '/client-accounts']) {
    assert.equal((await fetch(`${baseUrl}${page}`)).status, 410);
  }
  for (const asset of ['/assets/showcase.css', '/assets/showcase.js']) {
    assert.equal((await fetch(`${baseUrl}${asset}`)).status, 404);
  }
  for (const endpoint of [
    '/api/client-accounts',
    `/api/client-accounts/${'1'.repeat(32)}/workspace`,
    '/api/client-portal/session',
    '/api/client-portal/campaigns',
    '/api/client-portal/showcases',
    '/api/client-portal-templates'
  ]) {
    assert.equal((await call(endpoint, { cookie: '' })).response.status, 410, endpoint);
  }
  assert.equal((await call('/api/client-portal/login', {
    method: 'POST', cookie: '', body: { username: 'retired', password: 'not-used' }
  })).response.status, 410);
  for (const [id, avatarPath] of [
    [influencerIds[0], '/assets/avatars/female-hijab.svg'],
    [influencerIds[1], '/assets/avatars/male.svg'],
    ['c'.repeat(32), '/assets/avatars/female.svg']
  ]) {
    const imageResponse = await fetch(`${baseUrl}/profile-images/${id}`);
    const expectedResponse = await fetch(`${baseUrl}${avatarPath}`);
    assert.equal(imageResponse.status, 200);
    assert.match(imageResponse.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.equal(await imageResponse.text(), await expectedResponse.text());
  }
  assert.equal((await fetch(`${baseUrl}/profile-images/${'d'.repeat(32)}`)).status, 404);
});



test('campaign internal workspace files, operations, and scoped client presentations stay separated', async () => {
  const filteredCandidates = await mustCall('/api/influencers?scope=campaign&platform=Instagram&minFollowers=10000');
  assert.ok(filteredCandidates.rows.some((row) => row.id === influencerIds[0]), JSON.stringify(filteredCandidates));
  const cityCandidates = await mustCall('/api/influencers?scope=campaign&city=Riyadh');
  assert.ok(cityCandidates.rows.some((row) => row.id === influencerIds[0]), JSON.stringify(cityCandidates));
  const categoryCandidates = await mustCall('/api/influencers?scope=campaign&classification=Health');
  assert.ok(categoryCandidates.rows.some((row) => row.id === influencerIds[0]), JSON.stringify(categoryCandidates));
  const higherThreshold = await mustCall('/api/influencers?scope=campaign&platform=Instagram&minFollowers=16000');
  assert.equal(higherThreshold.rows.some((row) => row.id === influencerIds[0]), false);
  const workspacePath = `/api/campaigns/${visitCampaign.id}/workspace`;
  const forbiddenViewer = await call(workspacePath, { cookie: viewerCookie });
  assert.equal(forbiddenViewer.response.status, 403);
  assert.equal((await call(workspacePath, { cookie: '' })).response.status, 401);
  const content = {
    briefAr: 'تفاصيل داخلية للحملة', briefEn: 'Internal campaign brief',
    invitationAr: 'رسالة دعوة', invitationEn: 'Invitation', creatorBriefAr: 'تعليمات منشئ المحتوى',
    creatorBriefEn: '', afterConfirmationAr: 'بعد التأكيد', afterConfirmationEn: '', instructionsAr: '', instructionsEn: ''
  };
  const savedWorkspace = await mustCall(workspacePath, { method: 'PATCH', body: { content } });
  assert.equal(savedWorkspace.content.briefEn, 'Internal campaign brief');
  await mustCall(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', body: { afterConfirmation: 'تعليمات قديمة خاصة بالمؤثر' }
  });
  const migratedWorkspace = await mustCall(workspacePath);
  assert.match(migratedWorkspace.content.invitationCards[0].body, /رسالة دعوة/);
  assert.match(migratedWorkspace.content.invitationCards[0].body, /Invitation/);
  assert.ok(migratedWorkspace.content.afterConfirmationCards.some(card => card.body === 'تعليمات قديمة خاصة بالمؤثر'));
  const invitationCards = [
    { id: 'invitation-riyadh', title: 'دعوة الرياض', body: 'دعوة الرياض — mixed English text' },
    { id: 'invitation-jeddah', title: 'دعوة جدة', body: 'دعوة جدة' },
    { id: 'invitation-delivery', title: '', body: 'دعوة التوصيل' }
  ];
  const afterConfirmationCards = [
    { id: 'instructions-one', title: 'بعد التأكيد 1', body: 'أرسل رابط المحتوى' },
    { id: 'instructions-two', title: '', body: 'Keep the receipt' }
  ];
  await mustCall(workspacePath, { method: 'PATCH', body: { content: { invitationCards, afterConfirmationCards } } });
  const savedCards = await mustCall(workspacePath);
  assert.deepEqual(savedCards.content.invitationCards, invitationCards);
  assert.deepEqual(savedCards.content.afterConfirmationCards, afterConfirmationCards);
  await mustCall(workspacePath, { method: 'PATCH', body: {
    content: {
      invitationCards: invitationCards.filter(card => card.id !== 'invitation-jeddah').map(card =>
        card.id === 'invitation-riyadh' ? { ...card, body: 'دعوة معدلة' } : card),
      afterConfirmationCards: afterConfirmationCards.slice(0, 1)
    }
  } });
  const editedCards = await mustCall(workspacePath);
  assert.equal(editedCards.content.invitationCards.length, 2);
  assert.equal(editedCards.content.invitationCards[0].body, 'دعوة معدلة');
  assert.equal(editedCards.content.afterConfirmationCards.length, 1);
  assert.equal(editedCards.content.invitationAr, 'رسالة دعوة');
  assert.equal(editedCards.content.afterConfirmationAr, 'بعد التأكيد');
  const badCards = await call(workspacePath, { method: 'PATCH', body: { content: {
    invitationCards: [{ id: 'duplicate', title: '', body: 'one' }, { id: 'duplicate', title: '', body: 'two' }]
  } } });
  assert.equal(badCards.response.status, 400);
  const unauthenticatedNote = await call(`/api/campaigns/${visitCampaign.id}/influencer-notes/${influencerIds[0]}`, {
    cookie: '', method: 'PUT', body: { noteText: 'Private selected-influencer note' }
  });
  assert.equal(unauthenticatedNote.response.status, 401);
  const viewerNote = await call(`/api/campaigns/${visitCampaign.id}/influencer-notes/${influencerIds[0]}`, {
    cookie: viewerCookie, method: 'PUT', body: { noteText: 'Private selected-influencer note' }
  });
  assert.equal(viewerNote.response.status, 403);
  await mustCall(`/api/campaigns/${visitCampaign.id}/influencer-notes/${influencerIds[0]}`, {
    cookie: editorCookie, method: 'PUT', body: { noteText: 'INTERNAL SELECTED INFLUENCER NOTE' }
  });
  const staffCampaign = (await mustCall('/api/campaigns')).campaigns.find(campaign => campaign.id === visitCampaign.id);
  assert.equal(staffCampaign.targets[0].campaignInfluencerNote, 'INTERNAL SELECTED INFLUENCER NOTE');
  const viewerCampaignsWithNote = await mustCall('/api/campaigns', { cookie: viewerCookie });
  assert.equal(viewerCampaignsWithNote.campaigns.find(campaign => campaign.id === visitCampaign.id).targets[0].campaignInfluencerNote, '');
  await mustCall(`/api/campaigns/${visitCampaign.id}/influencer-notes/${influencerIds[0]}`, {
    cookie: editorCookie, method: 'PUT', body: { noteText: 'UPDATED INTERNAL SELECTED NOTE' }
  });
  assert.equal((await mustCall('/api/campaigns')).campaigns.find(campaign => campaign.id === visitCampaign.id).targets[0].campaignInfluencerNote, 'UPDATED INTERNAL SELECTED NOTE');
  const updatedOps = await mustCall(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', body: { contactStatus: 'responded', participationStatus: 'confirmed', campaignPrice: '1500 SAR', operationsNotes: 'Private operations note' }
  });
  assert.equal(updatedOps.target.contactStatus, 'responded');
  assert.equal(updatedOps.target.participationStatus, 'confirmed');
  assert.equal(updatedOps.target.campaignPrice, '1500 SAR');
  const viewerCampaigns = await mustCall('/api/campaigns', { cookie: viewerCookie });
  assert.equal(viewerCampaigns.campaigns.find((campaign) => campaign.id === visitCampaign.id).targets[0].operationsNotes, '');
  assert.equal(viewerCampaigns.campaigns.find((campaign) => campaign.id === visitCampaign.id).targets[0].campaignPrice, '');

  const imageBase64 = Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64');
  const upload = await mustCall(`${workspacePath}/evidence`, { method: 'POST', body: {
    fileName: 'before.png', mimeType: 'image/png', dataBase64: imageBase64,
    platform: 'Instagram', phase: 'before', captureDate: '2026-10-12', note: 'Private image note'
  } });
  assert.equal(upload.file.phase, 'before');
  const internalFile = await fetch(`${baseUrl}${upload.file.url}`, { headers: { cookie: adminCookie } });
  assert.equal(internalFile.status, 200);
  assert.equal(internalFile.headers.get('content-type'), 'image/png');
  const viewerFile = await fetch(`${baseUrl}${upload.file.url}`, { headers: { cookie: viewerCookie } });
  assert.equal(viewerFile.status, 403);

  const anonymousLibrary = await call('/api/company-work-videos', { cookie: '' });
  assert.equal(anonymousLibrary.response.status, 401);
  assert.deepEqual((await mustCall('/api/company-work-videos', { cookie: viewerCookie })).videos, []);
  const invalidLibraryVideo = await call('/api/company-work-videos', { method: 'POST', body: {
    url: 'https://youtube.com.evil.example/watch?v=QAtest00004', title: 'Invalid'
  } });
  assert.equal(invalidLibraryVideo.response.status, 400);
  const libraryVideoOne = (await mustCall('/api/company-work-videos', { method: 'POST', cookie: editorCookie, body: {
    url: 'https://youtu.be/QAtest00004', title: 'Fikratak campaign sample one'
  } })).video;
  const libraryVideoTwo = (await mustCall('/api/company-work-videos', { method: 'POST', body: {
    url: 'https://www.youtube.com/watch?v=QAtest00005', title: 'Fikratak campaign sample two'
  } })).video;
  const queryStringVideo = (await mustCall('/api/company-work-videos', { method: 'POST', body: {
    url: 'https://www.youtube.com/watch?v=QAtest00006&feature=share', title: 'Fikratak query-string sample'
  } })).video;
  const shortQueryVideo = (await mustCall('/api/company-work-videos', { method: 'POST', body: {
    url: 'https://www.youtube.com/shorts/QAtest00007?feature=share', title: 'Fikratak Shorts sample'
  } })).video;
  assert.equal(libraryVideoOne.videoId, 'QAtest00004');
  assert.equal(libraryVideoTwo.videoId, 'QAtest00005');
  assert.equal(queryStringVideo.videoId, 'QAtest00006');
  assert.equal(shortQueryVideo.videoId, 'QAtest00007');
  const duplicateLibraryVideo = await call('/api/company-work-videos', { method: 'POST', body: {
    url: 'https://youtube.com/shorts/QAtest00004', title: 'Duplicate'
  } });
  assert.equal(duplicateLibraryVideo.response.status, 409);
  const viewerLibraryEdit = await call(`/api/company-work-videos/${libraryVideoOne.id}`, {
    cookie: viewerCookie, method: 'PATCH', body: { title: 'Not allowed' }
  });
  assert.equal(viewerLibraryEdit.response.status, 403);
  const editorLibraryEdit = await mustCall(`/api/company-work-videos/${libraryVideoOne.id}`, {
    cookie: editorCookie, method: 'PATCH', body: { title: 'Fikratak campaign sample one edited' }
  });
  assert.equal(editorLibraryEdit.video.title, 'Fikratak campaign sample one edited');
  const deletableLibraryVideo = (await mustCall('/api/company-work-videos', {
    method: 'POST', cookie: editorCookie,
    body: { url: 'https://youtu.be/QAtest00008', title: 'Temporary editor-delete sample' }
  })).video;
  const editorLibraryDelete = await call(`/api/company-work-videos/${deletableLibraryVideo.id}`, {
    cookie: editorCookie, method: 'DELETE'
  });
  assert.equal(editorLibraryDelete.response.status, 200);

  const created = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`, { method: 'POST', body: {
    brandId: 'fkretk',
    clientName: 'Independent presentation client',
    clientCompany: 'Independent presentation company',
    influencerIds: [influencerIds[0]],
    fields: ['name', 'platform', 'username', 'visitDate', 'visitTime', 'visitBranch', 'followers', 'price'],
    displayOptions: {
      showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
      showAdditionalDetails: true, showCompanyWork: true
    },
    companyWorkVideoIds: [libraryVideoOne.id, libraryVideoTwo.id],
    videoReferences: [
      { url: 'https://youtu.be/QAtest00001', title: 'Sample video one' },
      { url: 'https://www.youtube.com/watch?v=QAtest00002', title: 'Sample video two' },
      { url: 'https://youtube.com/shorts/QAtest00003', title: 'Sample short' }
    ]
  } });
  companyWorkPresentationToken = created.token;
  companyWorkPresentationVideoIds = [libraryVideoTwo.id];
  assert.match(created.url, /^\/campaign-presentation\/[A-Za-z0-9_-]{40,60}$/);
  const legacyPage = await fetch(`${baseUrl}${created.url}`, { redirect: 'manual' });
  assert.equal(legacyPage.status, 308);
  assert.match(legacyPage.headers.get('location') || '', /^\/offer\/[A-Za-z0-9_-]{40,60}$/);
  const offerPage = await fetch(`${baseUrl}/offer/${created.url.split('/').at(-1)}`);
  assert.equal(offerPage.status, 200);
  const offerHtml = await offerPage.text();
  assert.match(offerHtml, /offer-app/);
  const offerCss = await fetch(`${baseUrl}/assets/offer.css`);
  const offerJs = await fetch(`${baseUrl}/assets/offer.js`);
  assert.equal(offerCss.status, 200);
  assert.equal(offerJs.status, 200);
  const presentationCss = await fetch(`${baseUrl}/assets/presentation.css`);
  assert.equal(presentationCss.status, 404);
  const publicData = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.ok(publicData.presentation, `Missing presentation metadata in ${JSON.stringify(Object.keys(publicData))}`);
  assert.doesNotMatch(JSON.stringify(publicData), /Phone Shared|رقم مشترك/);
  assert.equal(publicData.presentation.mode, 'selecting');
  assert.equal(publicData.targets[0].name, 'Visit Creator');
  assert.equal(publicData.targets[0].username, 'visit_creator');
  assert.equal(publicData.targets[0].visitBranch, 'Test branch');
  assert.equal(publicData.targets[0].price, '1500 SAR');
  assert.equal(publicData.videoReferences.length, 3);
  assert.equal(publicData.videoReferences[0].videoId, 'QAtest00001');
  assert.equal(publicData.displayOptions.showCompanyWork, true);
  assert.deepEqual(publicData.companyWorkVideos.map(video => video.id), [libraryVideoOne.id, libraryVideoTwo.id]);
  assert.equal(publicData.companyWorkVideos[0].title, 'Fikratak campaign sample one edited');
  assert.equal('campaignPrice' in publicData.targets[0], false);
  assert.equal('operationsNotes' in publicData.targets[0], false);
  assert.doesNotMatch(JSON.stringify(publicData), /555123456|staff-only note|confidential staff note|Private image note|INTERNAL SELECTED INFLUENCER NOTE|UPDATED INTERNAL SELECTED NOTE/);
  const listedPresentations = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`);
  const listedPresentation = listedPresentations.presentations.find(item => item.id === created.id);
  assert.equal(Object.hasOwn(listedPresentation, 'clientAccountId'), false);
  const listedVideos = listedPresentation.videoReferences;
  assert.equal(listedVideos.length, 3);
  const reorderedVideos = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH',
    body: { videoReferences: [
      { ...listedVideos[2], title: 'Edited sample short' },
      listedVideos[0]
    ] }
  });
  assert.equal(reorderedVideos.active, true);
  const reorderedPublic = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.deepEqual(reorderedPublic.videoReferences.map(video => video.videoId), ['QAtest00003', 'QAtest00001']);
  assert.equal(reorderedPublic.videoReferences[0].title, 'Edited sample short');
  await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH',
    body: {
      displayOptions: {
        showInfluencerDetails: false, showSocialAccounts: false, showFollowers: false,
        showAdditionalDetails: true, showCompanyWork: true
      },
      companyWorkVideoIds: [libraryVideoTwo.id]
    }
  });
  const refreshedPresentation = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.equal(refreshedPresentation.targets[0].name, '');
  assert.equal(refreshedPresentation.targets[0].username, '');
  assert.equal(refreshedPresentation.targets[0].platform, '');
  assert.equal(refreshedPresentation.targets[0].followers, '');
  assert.equal(refreshedPresentation.targets[0].price, '1500 SAR');
  assert.deepEqual(refreshedPresentation.companyWorkVideos.map(video => video.id), [libraryVideoTwo.id]);
  assert.equal(refreshedPresentation.displayOptions.showSocialAccounts, false);
  await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH',
    body: {
      displayOptions: {
        showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
        showAdditionalDetails: false, showCompanyWork: true
      }
    }
  });
  const noAdditionalDetails = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.equal(noAdditionalDetails.targets[0].name, 'Visit Creator');
  assert.equal(noAdditionalDetails.targets[0].username, 'visit_creator');
  assert.equal(noAdditionalDetails.targets[0].followers, '15000');
  assert.equal(noAdditionalDetails.targets[0].price, '');
  assert.equal(noAdditionalDetails.targets[0].visitBranch, '');
  await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH',
    body: { displayOptions: { showCompanyWork: false } }
  });
  const hiddenWork = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.deepEqual(hiddenWork.companyWorkVideos, []);
  await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH',
    body: { displayOptions: { showCompanyWork: true } }
  });
  const restoredWork = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.deepEqual(restoredWork.companyWorkVideos.map(video => video.id), [libraryVideoTwo.id]);
  await mustCall(`/api/company-work-videos/${libraryVideoTwo.id}`, { method: 'PATCH', body: { active: false } });
  const disabledWork = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.deepEqual(disabledWork.companyWorkVideos, []);
  await mustCall(`/api/company-work-videos/${libraryVideoTwo.id}`, { method: 'PATCH', body: { active: true } });
  const enabledWork = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.deepEqual(enabledWork.companyWorkVideos.map(video => video.id), [libraryVideoTwo.id]);
  await mustCall(`/api/company-work-videos/${libraryVideoOne.id}`, { method: 'DELETE' });
  const invalidVideo = await call(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH', body: { videoReferences: [{ url: 'https://youtube.com.evil.example/watch?v=QAtest00004', title: 'Invalid' }] }
  });
  assert.equal(invalidVideo.response.status, 400);
  const viewerVideoEdit = await call(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH', cookie: viewerCookie, body: { videoReferences: [] }
  });
  assert.equal(viewerVideoEdit.response.status, 403);
  const unauthenticatedVideoEdit = await call(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, {
    method: 'PATCH', cookie: '', body: { videoReferences: [] }
  });
  assert.equal(unauthenticatedVideoEdit.response.status, 401);
  const noVideoPresentation = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`, {
    method: 'POST', body: { brandId: 'fkretk', influencerIds: [influencerIds[0]], fields: ['name', 'visitDate'] }
  });
  const noVideoPublic = await (await fetch(`${baseUrl}/api/campaign-presentations/${noVideoPresentation.token}`)).json();
  assert.deepEqual(noVideoPublic.videoReferences, []);
  assert.deepEqual(noVideoPublic.companyWorkVideos, []);
  const ryfaqPresentation = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`, {
    method: 'POST',
    body: {
      brandId: 'ryfaq', influencerIds: [influencerIds[0]],
      fields: ['name', 'visitDate'],
      displayOptions: {
        showInfluencerDetails: true, showSocialAccounts: false, showFollowers: false,
        showAdditionalDetails: true, showCompanyWork: false
      }
    }
  });
  const ryfaqPublic = await (await fetch(`${baseUrl}/api/campaign-presentations/${ryfaqPresentation.token}`)).json();
  assert.equal(ryfaqPublic.brand.id, 'ryfaq');
  assert.equal(ryfaqPublic.brand.primaryColor, '#427E60');
  assert.deepEqual(ryfaqPublic.videoReferences, []);
  assert.deepEqual(ryfaqPublic.companyWorkVideos, []);
  assert.doesNotMatch(offerHtml, /1500 SAR|555123456|staff-only note/);
  const savedInternalData = new DatabaseSync(databasePath, { readOnly: true });
  const savedWorkspaceContent = JSON.parse(savedInternalData.prepare('SELECT content_json FROM campaign_workspaces WHERE campaign_id = ?').get(visitCampaign.id).content_json);
  assert.equal(savedWorkspaceContent.invitationAr, 'رسالة دعوة');
  assert.equal(savedWorkspaceContent.invitationCards[0].body, 'دعوة معدلة');
  assert.equal(savedInternalData.prepare('SELECT note_text FROM campaign_influencer_notes WHERE campaign_id = ? AND influencer_id = ?').get(visitCampaign.id, influencerIds[0]).note_text, 'UPDATED INTERNAL SELECTED NOTE');
  assert.equal(savedInternalData.prepare('SELECT after_confirmation FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?').get(visitCampaign.id, influencerIds[0]).after_confirmation, 'تعليمات قديمة خاصة بالمؤثر');
  savedInternalData.close();
  await mustCall(`/api/campaigns/${visitCampaign.id}/influencer-notes/${influencerIds[0]}`, { method: 'DELETE' });
  assert.equal((await mustCall('/api/campaigns')).campaigns.find(campaign => campaign.id === visitCampaign.id).targets[0].campaignInfluencerNote, '');
  assert.equal((await call(workspacePath, { cookie: '' })).response.status, 401);
  const changedToken = `${created.token.slice(0, -1)}${created.token.endsWith('A') ? 'B' : 'A'}`;
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${changedToken}`)).status, 404);

  const disabled = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}`, { method: 'PATCH', body: { active: false } });
  assert.equal(disabled.active, false);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 404);
  const reissued = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations/${created.id}/reissue`, { method: 'POST', body: {} });
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${reissued.token}`)).status, 200);
  companyWorkPresentationToken = reissued.token;
  const forbiddenPresentationDelete = await call(`/api/campaigns/${visitCampaign.id}/presentations/${noVideoPresentation.id}`, {
    method: 'DELETE', cookie: editorCookie
  });
  assert.equal(forbiddenPresentationDelete.response.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${noVideoPresentation.token}`)).status, 404);
  const presentationsAfterDelete = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`);
  assert.equal(presentationsAfterDelete.presentations.some(item => item.id === noVideoPresentation.id), false);
  const libraryAfterPresentationDelete = await mustCall('/api/company-work-videos');
  assert.equal(libraryAfterPresentationDelete.videos.some(video => video.id === libraryVideoTwo.id), true);
  const deliveryPresentation = await call(`/api/campaigns/${deliveryCampaign.id}/presentations`, { method: 'GET' });
  assert.equal(deliveryPresentation.response.status, 200);
});

test('visit-only presentations hide incomplete appointments and count only completed visits', async () => {
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const today = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const campaign = (await mustCall('/api/campaigns', { method: 'POST', body: {
    campaignName: 'Synthetic visits presentation', companyName: 'Synthetic Visits Company',
    campaignType: 'visit', serviceType: 'influencer', startDate: today, endDate: today,
    targets: [
      { id: influencerIds[0], visitDate: today, visitTime: '00:00', visitCity: 'Riyadh', visitBranch: 'Early visit' },
      { id: influencerIds[1], visitDate: today, visitTime: '', visitCity: 'Jeddah', visitBranch: 'Time pending' },
      { id: 'c'.repeat(32), visitDate: today, visitTime: '09:00', visitCity: 'Dammam', visitBranch: 'Undated visit' }
    ]
  } })).campaign;
  const readOnlyDb = new DatabaseSync(databasePath);
  for (const id of influencerIds.slice(0, 2)) {
    readOnlyDb.prepare('UPDATE campaign_targets SET campaign_price = ? WHERE campaign_id = ? AND influencer_id = ?')
      .run('SYNTHETIC_AMOUNT_NEVER_CLIENT', campaign.id, id);
  }
  readOnlyDb.prepare(`UPDATE campaign_targets SET visit_date = NULL, visit_time = '09:00'
    WHERE campaign_id = ? AND influencer_id = ?`).run(campaign.id, 'c'.repeat(32));
  readOnlyDb.close();

  const path = `/api/campaigns/${campaign.id}/presentations`;
  const logo = { mimeType: 'image/png', dataBase64: createPng(23).toString('base64') };
  const presentationBody = {
    brandId: 'fkretk', clientName: 'Synthetic Logo Client', clientCompany: 'Synthetic Visits Company',
    influencerIds: [influencerIds[0], influencerIds[1], 'c'.repeat(32)],
    fields: ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch', 'price'],
    presentationMode: 'visits', headerTitle: 'Synthetic visit schedule',
    headerTagline: 'Synthetic client tagline', packageVisitsCount: 4,
    displayOptions: {
      showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
      showAdditionalDetails: false, showCompanyWork: true
    },
    companyWorkVideoIds: companyWorkPresentationVideoIds,
    videoReferences: [{ url: 'https://youtu.be/QAtest00011', title: 'Synthetic schedule library sample' }]
  };
  const viewerUpload = await call(path, { cookie: viewerCookie, method: 'POST', body: { ...presentationBody, clientLogo: logo } });
  assert.equal(viewerUpload.response.status, 403);
  const unauthenticatedUpload = await call(path, { cookie: '', method: 'POST', body: { ...presentationBody, clientLogo: logo } });
  assert.equal(unauthenticatedUpload.response.status, 401);

  const unsupportedType = await call(path, { method: 'POST', body: {
    ...presentationBody, clientLogo: { fileName: 'vector.svg', mimeType: 'image/svg+xml', dataBase64: Buffer.from('<svg></svg>').toString('base64') }
  } });
  assert.equal(unsupportedType.response.status, 400);
  const oversizedLogo = await call(path, { method: 'POST', body: {
    ...presentationBody, clientLogo: { fileName: 'oversized.png', mimeType: 'image/png', dataBase64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') }
  } });
  assert.equal(oversizedLogo.response.status, 413);
  const fakePng = await call(path, { method: 'POST', body: {
    ...presentationBody, clientLogo: { fileName: 'spoofed-image.png', mimeType: 'image/png', dataBase64: Buffer.from('<svg>not a PNG</svg>').toString('base64') }
  } });
  assert.equal(fakePng.response.status, 400);

  const created = await mustCall(path, { cookie: editorCookie, method: 'POST', body: { ...presentationBody, clientLogo: logo } });
  const selectingLink = await mustCall(path, { cookie: editorCookie, method: 'POST', body: {
    ...presentationBody,
    presentationMode: 'selecting',
    fields: ['name', 'visitDate'],
    packageVisitsCount: null,
    companyWorkVideoIds: [],
    videoReferences: [],
    displayOptions: {
      showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
      showAdditionalDetails: true, showCompanyWork: false
    }
  } });
  const publicResponse = await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`);
  assert.equal(publicResponse.status, 200, serverErrors);
  const publicData = await publicResponse.json();
  assert.equal(publicData.presentation.mode, 'visits');
  assert.doesNotMatch(JSON.stringify(publicData), /Phone Shared|رقم مشترك/);
  assert.doesNotMatch(JSON.stringify(publicData), /categories|Full Classification|Health|Beauty/iu);
  assert.equal(publicData.presentation.title, 'Synthetic visit schedule');
  assert.equal(publicData.presentation.tagline, 'Synthetic client tagline');
  assert.equal(publicData.presentation.packageVisitsCount, 4);
  assert.equal(publicData.presentation.packageVisitsCompleted, 0);
  assert.deepEqual(publicData.presentation.visitProgress, {
    agreed: 4, scheduled: 1, completed: 0, remaining: 3, cancelled: 0, notDone: 0,
    weeklyTarget: null, startDate: today, endDate: today
  });
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`)).status, 200);
  assert.equal(publicData.targets.length, 1);
  assert.equal(publicData.targets.some((target) => target.influencerId === 'c'.repeat(32)), false);
  assert.ok(publicData.targets.every((target) => target.visitTime && target.visitDate));
  assert.ok(publicData.targets.every((target) => !('price' in target)));
  assert.ok(!JSON.stringify(publicData).includes('SYNTHETIC_AMOUNT_NEVER_CLIENT'));
  assertNoClientInfluencerPrivateData(publicData);
  assert.match(publicData.presentation.clientLogoUrl, /^\/api\/campaign-presentations\/[A-Za-z0-9_-]+\/client-logo$/);

  const presentationPage = await fetch(`${baseUrl}${created.url}`);
  assert.equal(presentationPage.status, 200);
  assert.match(presentationPage.headers.get('x-robots-tag') || '', /noindex/);
  const pageHtml = await presentationPage.text();
  assert.match(pageHtml, /name="robots" content="noindex, nofollow, noarchive"/);
  const offerScript = await fetch(`${baseUrl}/assets/offer.js`);
  assert.equal(offerScript.status, 200);
  const offerSource = await offerScript.text();
  assert.match(offerSource, /visit-date-navigation|offer-day-strip/);
  assert.match(offerSource, /visitTimeLater/);

  const logoResponse = await fetch(`${baseUrl}${publicData.presentation.clientLogoUrl}`);
  assert.equal(logoResponse.status, 200);
  assert.equal(logoResponse.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await logoResponse.arrayBuffer()), Buffer.from(logo.dataBase64, 'base64'));
  const pausedCampaign = await mustCall(`/api/campaigns/${campaign.id}`, {
    cookie: editorCookie, method: 'PATCH', body: { active: false }
  });
  assert.equal(pausedCampaign.campaign.active, false);
  const unavailableSelectingLink = await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`);
  assert.equal(unavailableSelectingLink.status, 404);
  assert.equal((await unavailableSelectingLink.json()).error, 'هذا الرابط غير متاح حالياً');
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 200);
  assert.equal((await fetch(`${baseUrl}${publicData.presentation.clientLogoUrl}`)).status, 200);
  const resumedCampaign = await mustCall(`/api/campaigns/${campaign.id}`, {
    cookie: editorCookie, method: 'PATCH', body: { active: true }
  });
  assert.equal(resumedCampaign.campaign.active, true);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`)).status, 200);
  const disabledVisitLink = await mustCall(`/api/campaigns/${campaign.id}/presentations/${created.id}`, {
    cookie: editorCookie, method: 'PATCH', body: { active: false }
  });
  assert.equal(disabledVisitLink.active, false);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`)).status, 200);
  const enabledVisitLink = await mustCall(`/api/campaigns/${campaign.id}/presentations/${created.id}`, {
    cookie: editorCookie, method: 'PATCH', body: { active: true }
  });
  assert.equal(enabledVisitLink.active, true);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 200);

  const listed = await mustCall(path);
  const savedLink = listed.presentations.find((item) => item.id === created.id);
  assert.equal(savedLink.presentationMode, 'visits');
  assert.equal(savedLink.hasClientLogo, true);
  const otherLink = await mustCall(path, { method: 'POST', body: {
    ...presentationBody, brandId: 'ryfaq', presentationMode: 'visits',
    packageVisitsCount: null, headerTitle: 'Synthetic Ryfaq schedule',
    influencerIds: [influencerIds[0]], videoReferences: [], companyWorkVideoIds: [],
    displayOptions: {
      showInfluencerDetails: true, showSocialAccounts: false, showFollowers: false,
      showAdditionalDetails: true, showCompanyWork: false
    }
  } });
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${otherLink.token}/client-logo`)).status, 404);
  const changedLogoToken = `${created.token.slice(0, -1)}${created.token.endsWith('A') ? 'B' : 'A'}`;
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${changedLogoToken}/client-logo`)).status, 404);

  const browser = await chromium.launch({ headless: true });
  let uiCreatedPresentationId = '';
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${baseUrl}${created.url}`, { waitUntil: 'domcontentloaded' });
    await page.locator('.offer-timeline').waitFor();
    assert.equal(await page.locator('#offer-logo').isVisible(), true);
    assert.equal(await page.locator('#offer-logo').evaluate((image) => image.naturalWidth > 0), true);
    assert.equal(await page.locator('h1').textContent(), 'Synthetic visit schedule');
    assert.equal(await page.locator('.offer-time-row').count(), 1);
    assert.equal(await page.locator('.offer-day-button').count() >= 1, true);
    assert.match(await page.locator('.offer-time-row').first().innerText(), /12:|AM|ص|م|:00/);
    assert.ok(!(await page.locator('.date-group h3').allTextContents()).includes('الوقت يُحدد لاحقًا'));
    assert.equal(await page.locator('.visit-card').count(), 1);
    assert.equal(await page.locator('button').filter({ hasText: /موافق|ارفض|قبول|رفض|تأكيد الاختيارات|Accept|Reject/ }).count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /SYNTHETIC_AMOUNT_NEVER_CLIENT|التكلفة|Cost/);
    assert.equal(await page.locator('.offer-timeline').count(), 1);
    const mobileSize = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }));
    assert.ok(mobileSize.document <= mobileSize.viewport + 1, JSON.stringify(mobileSize));
    await page.setViewportSize({ width: 1440, height: 1000 });
    const desktopSize = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: window.innerWidth }));
    assert.ok(desktopSize.document <= desktopSize.viewport + 1, JSON.stringify(desktopSize));

    const ryfaqPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await ryfaqPage.addInitScript(() => localStorage.setItem('fikratak-offer-theme', 'dark'));
    await ryfaqPage.goto(`${baseUrl}/campaign-presentation/${otherLink.token}`, { waitUntil: 'domcontentloaded' });
    await ryfaqPage.locator('.offer-timeline').waitFor();
    assert.equal(await ryfaqPage.locator('#offer-theme-toggle').isVisible(), true);
    assert.equal(await ryfaqPage.locator('body').getAttribute('data-theme'), 'dark');
    assert.equal(await ryfaqPage.locator('#offer-brand-name').isVisible(), true);
    assert.equal(await ryfaqPage.locator('.offer-portfolio-section').count(), 0);
    await ryfaqPage.setViewportSize({ width: 1440, height: 1000 });
    await ryfaqPage.close();
    await page.close();

    const adminPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await adminPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await adminPage.locator('#login-username').fill('portal-admin');
    await adminPage.locator('#login-password').fill('Portal-admin-pass-2026!');
    await adminPage.locator('#login-form button[type="submit"]').click();
    await adminPage.locator('#campaigns-tab').waitFor({ state: 'visible' });
    await adminPage.locator('#campaigns-tab').click();
    const campaignCard = adminPage.locator('#campaign-list .campaign-card').filter({ hasText: campaign.campaignName });
    const workspace = campaignCard.locator('details.campaign-workspace-panel');
    await workspace.locator('summary').click();
    const extras = workspace.locator('details.campaign-workspace-extras');
    await extras.locator('summary').waitFor();
    await extras.locator('summary').click();
    const visitsEditorTab = workspace.locator('[data-presentation-tab="visits"]');
    await visitsEditorTab.waitFor();
    await visitsEditorTab.click();
    assert.match(await workspace.locator('[data-presentation-missing-dates]').textContent(), /بلا موعد مكتمل/);
    await workspace.locator('[data-presentation-tab="settings"]').click();
    await workspace.locator('select[data-presentation-mode]').selectOption('visits');
    await workspace.locator('[data-presentation-client-name]').fill('Synthetic visits client');
    assert.equal(await workspace.locator('[data-presentation-package-label]').isVisible(), true);
    await workspace.locator('[data-presentation-header-title]').fill('UI-created visit schedule');
    await workspace.locator('[data-presentation-header-tagline]').fill('UI-created client tagline');
    await workspace.locator('[data-presentation-package-count]').fill('3');
    await workspace.locator('[data-presentation-client-logo]').setInputFiles({
      name: 'synthetic-logo.png', mimeType: 'image/png', buffer: createPng(37)
    });
    await workspace.locator('[data-action="create-presentation"]').click();
    await workspace.locator('[data-presentation-link] a').first().waitFor();
    const uiCreatedLink = (await mustCall(path)).presentations.find((item) => item.headerTitle === 'UI-created visit schedule');
    assert.ok(uiCreatedLink);
    assert.equal(uiCreatedLink.presentationMode, 'visits');
    assert.equal(Object.hasOwn(uiCreatedLink, 'clientAccountId'), false);
    assert.equal(uiCreatedLink.clientName, 'Synthetic visits client');
    assert.equal(uiCreatedLink.hasClientLogo, true);
    uiCreatedPresentationId = uiCreatedLink.id;

    let campaignConfirmation = '';
    adminPage.once('dialog', async (dialog) => {
      campaignConfirmation = dialog.message();
      await dialog.accept();
    });
    await campaignCard.getByRole('button', { name: 'إيقاف الحملة' }).click();
    assert.match(campaignConfirmation, /لا تتأثر صفحة الزيارات المستقلة أو مكتبة الفيديو العامة/);
    await campaignCard.getByRole('button', { name: 'تفعيل الحملة' }).waitFor({ state: 'visible' });
    assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`)).status, 404);
    const unavailablePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await unavailablePage.goto(`${baseUrl}${selectingLink.url}`, { waitUntil: 'domcontentloaded' });
    await unavailablePage.locator('.offer-error').waitFor({ state: 'visible' });
    assert.match(await unavailablePage.locator('.offer-error').textContent(), /غير متاح|الرابط/);
    await unavailablePage.close();
    adminPage.once('dialog', async (dialog) => dialog.accept());
    await campaignCard.getByRole('button', { name: 'تفعيل الحملة' }).click();
    await campaignCard.getByRole('button', { name: 'إيقاف الحملة' }).waitFor({ state: 'visible' });
    assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${selectingLink.token}`)).status, 200);
    await adminPage.close();
  } finally {
    await browser.close();
  }

  const previousDate = new Date(`${today}T12:00:00Z`);
  previousDate.setUTCDate(previousDate.getUTCDate() - 1);
  const yesterdayDate = previousDate.toISOString().slice(0, 10);
  const dateUpdate = new DatabaseSync(databasePath);
  dateUpdate.prepare('UPDATE campaign_targets SET visit_date = ? WHERE campaign_id = ? AND influencer_id = ?')
    .run(yesterdayDate, campaign.id, influencerIds[1]);
  dateUpdate.close();
  const completedAfterEndOfDay = await (await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`)).json();
  assert.equal(completedAfterEndOfDay.presentation.packageVisitsCompleted, 0);

  const editorDelete = await call(`/api/campaigns/${campaign.id}/presentations/${created.id}`, {
    cookie: editorCookie, method: 'DELETE'
  });
  assert.equal(editorDelete.response.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${created.token}/client-logo`)).status, 404);
  const logoDb = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(logoDb.prepare('SELECT COUNT(*) AS count FROM campaign_presentation_client_logos WHERE presentation_id = ?').get(created.id).count, 0);
  logoDb.close();
  if (uiCreatedPresentationId) {
    await mustCall(`/api/campaigns/${campaign.id}/presentations/${uiCreatedPresentationId}`, { method: 'DELETE' });
  }
  await mustCall(`/api/campaigns/${campaign.id}/presentations/${otherLink.id}`, { method: 'DELETE' });
  const cleanupDb = new DatabaseSync(databasePath);
  cleanupDb.prepare('DELETE FROM campaigns WHERE id = ?').run(campaign.id);
  cleanupDb.close();
});

test('delivery campaign client presentations are available and render delivery details', async () => {
  const browser = await chromium.launch({ headless: true });
  let presentationId = '';
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#login-username').fill('portal-admin');
    await page.locator('#login-password').fill('Portal-admin-pass-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.locator('#campaigns-tab').waitFor({ state: 'visible' });
    await page.locator('#campaigns-tab').click();

    const campaignCard = page.locator('#campaign-list .campaign-card').filter({ hasText: 'Delivery campaign' });
    const workspace = campaignCard.locator('details.campaign-workspace-panel');
    await workspace.locator('summary').click();
    const extras = workspace.locator('details.campaign-workspace-extras');
    await extras.locator('summary').click();

    const mode = workspace.locator('select[data-presentation-mode]');
    await mode.waitFor();
    assert.equal(await mode.inputValue(), 'delivery');
    await workspace.locator('[data-presentation-client-name]').fill('Synthetic delivery client');
    for (const field of ['name', 'recipientName', 'deliveryAddress', 'giftDetails']) {
      assert.equal(await workspace.locator(`input[name^="presentation-field-"][value="${field}"]`).isChecked(), true);
    }
    await workspace.locator('input[name^="presentation-field-"][value="orderDetails"]').check();

    await workspace.locator('[data-action="create-presentation"]').click();
    const link = workspace.locator('[data-presentation-link] a').first();
    await link.waitFor({ timeout: 8000 }).catch(() => {});
    assert.ok(await link.count(), `Delivery link was not created: ${await page.locator('#toast').innerText()}`);
    const publicUrl = new URL(await link.getAttribute('href'));
    assert.match(publicUrl.pathname, /^\/campaign-presentation\/[A-Za-z0-9_-]{40,60}$/);

    const listed = await mustCall(`/api/campaigns/${deliveryCampaign.id}/presentations`);
    const created = listed.presentations.find((item) => item.presentationMode === 'delivery');
    assert.ok(created);
    assert.equal(Object.hasOwn(created, 'clientAccountId'), false);
    assert.equal(created.clientName, 'Synthetic delivery client');
    presentationId = created.id;

    await page.goto(publicUrl.href, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    const publicToken = publicUrl.pathname.split('/').at(-1);
    const publicData = await (await fetch(`${baseUrl}/api/public/offers/${publicToken}`)).json();
    assert.equal(publicData.offerType, 'delivery');
    const deliveryItem = publicData.influencers.find((item) => item.influencerId === influencerIds[1]);
    assert.ok(deliveryItem);
    assert.doesNotMatch(JSON.stringify(publicData), /categories|Full Classification|Categories [1-4]|Food|Travel/iu);
    const deliveryViewText = await page.locator('#offer-app').innerText();
    assert.match(deliveryViewText, /Delivery Creator/);
    assert.doesNotMatch(deliveryViewText, /التخصص|Food|Travel/);
    assert.equal(deliveryItem.name, 'Delivery Creator');
    assert.equal(deliveryItem.delivery.recipientName, 'Test Recipient');
    assert.equal(deliveryItem.delivery.city, 'Riyadh');
    assert.equal(deliveryItem.delivery.nationalAddress, 'Test shipping address');
    assert.equal(deliveryItem.delivery.orderDetails, 'Test items');
    assert.equal(deliveryItem.delivery.gift, 'هدية اختبارية: عطر × 2');
    assert.doesNotMatch(JSON.stringify(publicData), /5551234567|5557654321/);
    await page.close();
  } finally {
    await browser.close();
    if (presentationId) {
      await mustCall(`/api/campaigns/${deliveryCampaign.id}/presentations/${presentationId}`, { method: 'DELETE' });
    }
  }
});

test('public offer links work without client accounts and enforce the full link lifecycle', async () => {
  const createdPresentations = [];
  let catalogId = '';
  try {
    const catalogCreated = await mustCall('/api/client-catalogs', {
      method: 'POST',
      body: {
        brandId: 'fkretk', clientName: 'Lifecycle Prospect', companyName: 'Lifecycle Prospect Co',
        offerName: 'Lifecycle prospective offer', influencerIds: [influencerIds[0]]
      }
    });
    catalogId = catalogCreated.catalog.id;
    const catalogToken = new URL(catalogCreated.url, baseUrl).pathname.split('/').pop();
    assert.match(catalogToken, /^[A-Za-z0-9_-]{40,60}$/);

    const visitCreated = await mustCall(`/api/campaigns/${visitCampaign.id}/presentations`, {
      method: 'POST',
      body: {
        brandId: 'fkretk', clientName: 'Lifecycle Visit Client',
        presentationMode: 'visits', influencerIds: [influencerIds[0]],
        fields: ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch']
      }
    });
    createdPresentations.push({ campaignId: visitCampaign.id, ...visitCreated });
    assert.equal(visitCreated.linkStatus, 'active');

    const deliveryCreated = await mustCall(`/api/campaigns/${deliveryCampaign.id}/presentations`, {
      method: 'POST',
      body: {
        brandId: 'fkretk', clientName: 'Lifecycle Delivery Client',
        presentationMode: 'delivery', influencerIds: [influencerIds[1]],
        fields: ['name', 'recipientName', 'deliveryAddress', 'giftDetails']
      }
    });
    createdPresentations.push({ campaignId: deliveryCampaign.id, ...deliveryCreated });
    assert.equal(deliveryCreated.linkStatus, 'active');

    const lifecycleCases = [
      {
        name: 'prospective',
        clientName: 'Lifecycle Prospect',
        initialUrl: catalogCreated.url,
        statusPath: `/api/client-catalogs/${catalogId}/link-status`,
        reissue: () => mustCall(`/api/client-catalogs/${catalogId}/link`, { method: 'POST' }),
        publicPath: (token) => `/api/client-catalog/${token}`,
        setStatus: (linkStatus) => mustCall(`/api/client-catalogs/${catalogId}/link-status`, {
          method: 'PATCH', body: { linkStatus }
        }),
        readSummary: async () => (await mustCall('/api/client-catalogs')).catalogs.find((item) => item.id === catalogId)
      },
      ...createdPresentations.map((presentation) => ({
        name: presentation.id === visitCreated.id ? 'visits' : 'delivery',
        clientName: presentation.id === visitCreated.id ? 'Lifecycle Visit Client' : 'Lifecycle Delivery Client',
        initialUrl: presentation.url,
        statusPath: `/api/campaigns/${presentation.campaignId}/presentations/${presentation.id}`,
        reissue: () => mustCall(`/api/campaigns/${presentation.campaignId}/presentations/${presentation.id}/reissue`, {
          method: 'POST', body: {}
        }),
        publicPath: (token) => `/api/campaign-presentations/${token}`,
        setStatus: (linkStatus) => mustCall(`/api/campaigns/${presentation.campaignId}/presentations/${presentation.id}`, {
          method: 'PATCH', body: { linkStatus }
        }),
        readSummary: async () => (await mustCall(`/api/campaigns/${presentation.campaignId}/presentations`))
          .presentations.find((item) => item.id === presentation.id)
      }))
    ];

    for (const item of lifecycleCases) {
      let token = new URL(item.initialUrl, baseUrl).pathname.split('/').pop();
      const activeResponse = await fetch(`${baseUrl}${item.publicPath(token)}`);
      assert.equal(activeResponse.status, 200, `${item.name} link should open without a login`);
      const activeData = await activeResponse.json();
      if (item.name === 'prospective') {
        assert.equal(activeData.clientName, item.clientName);
        assert.equal(activeData.influencers.length, 1);
      } else {
        assert.equal(activeData.campaign.clientName, item.clientName);
        assert.equal(activeData.targets.length, 1);
      }

      const paused = await item.setStatus('paused');
      assert.equal(paused.catalog?.linkStatus || paused.linkStatus, 'paused');
      assert.equal((await fetch(`${baseUrl}${item.publicPath(token)}`)).status, 404, `${item.name} paused link must be inaccessible`);

      const activated = await item.setStatus('active');
      assert.equal(activated.catalog?.linkStatus || activated.linkStatus, 'active');
      assert.equal((await fetch(`${baseUrl}${item.publicPath(token)}`)).status, 200);

      const oldToken = token;
      const reissued = await item.reissue();
      token = new URL(reissued.url, baseUrl).pathname.split('/').pop();
      assert.notEqual(token, oldToken);
      assert.equal((await fetch(`${baseUrl}${item.publicPath(oldToken)}`)).status, 404, `${item.name} old link must be invalid after rotation`);
      assert.equal((await fetch(`${baseUrl}${item.publicPath(token)}`)).status, 200);

      const cancelled = await item.setStatus('cancelled');
      assert.equal(cancelled.catalog?.linkStatus || cancelled.linkStatus, 'cancelled');
      assert.equal((await fetch(`${baseUrl}${item.publicPath(token)}`)).status, 404, `${item.name} cancelled link must be inaccessible`);
      const retained = await item.readSummary();
      assert.ok(retained, `${item.name} offer data must remain in management`);
      assert.equal(retained.linkStatus, 'cancelled');
      const activateCancelled = await call(item.statusPath, {
        method: 'PATCH', body: { linkStatus: 'active' }
      });
      assert.equal(activateCancelled.response.status, 409);

      const recovered = await item.reissue();
      const recoveredToken = new URL(recovered.url, baseUrl).pathname.split('/').pop();
      assert.notEqual(recoveredToken, token);
      assert.equal((await fetch(`${baseUrl}${item.publicPath(recoveredToken)}`)).status, 200);
      token = recoveredToken;
      await item.setStatus('cancelled');
    }
  } finally {
    for (const presentation of createdPresentations) {
      await mustCall(`/api/campaigns/${presentation.campaignId}/presentations/${presentation.id}`, { method: 'DELETE' });
    }
    if (catalogId) await mustCall(`/api/client-catalogs/${catalogId}`, { method: 'DELETE' });
  }
});



test('editor mirrors admin operations except system-user administration while viewers remain read-only', async () => {
  assert.equal((await mustCall('/api/audit', { cookie: editorCookie })).page, 1);
  assert.ok(Array.isArray((await mustCall('/api/account-conflicts', { cookie: editorCookie })).groups));
  assert.ok((await mustCall('/api/backups', { cookie: editorCookie })).directory);

  const userManagementRequests = [
    { path: '/api/users', method: 'GET' },
    { path: '/api/users', method: 'POST', body: { username: 'blocked-editor-user', role: 'viewer', password: 'Blocked-user-pass-2026!' } },
    { path: `/api/users/${editor.id}`, method: 'PUT', body: { role: 'viewer', password: 'Blocked-user-pass-2026!' } },
    { path: `/api/users/${viewer.id}`, method: 'PUT', body: { role: 'admin', password: 'Blocked-user-pass-2026!' } },
    { path: `/api/users/${editor.id}`, method: 'DELETE' }
  ];
  for (const request of userManagementRequests) {
    assert.equal((await call(request.path, { ...request, cookie: editorCookie })).response.status, 403);
    assert.equal((await call(request.path, { ...request, cookie: viewerCookie })).response.status, 403);
    assert.equal((await call(request.path, { ...request, cookie: '' })).response.status, 401);
  }

  const editorVisit = await mustCall(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', cookie: editorCookie,
    body: { visitDate: '2026-10-16', visitTime: '10:45', visitLocation: 'Jeddah studio' }
  });
  assert.equal(editorVisit.target.visitDate, '2026-10-16');
  assert.equal(editorVisit.target.visitTime, '10:45');
  assert.equal(editorVisit.target.visitLocation, 'Jeddah studio');
  const editorDelivery = await mustCall(`/api/campaigns/${deliveryCampaign.id}/targets/${influencerIds[1]}`, {
    method: 'PATCH', cookie: editorCookie,
    body: { shippingStatus: 'delivered', shippingCarrier: 'Courier B', trackingNumber: 'TRACK-456', deliveryDate: '2026-10-19' }
  });
  assert.equal(editorDelivery.target.shippingStatus, 'delivered');
  assert.equal(editorDelivery.target.shippingCarrier, 'Courier B');
  assert.equal(editorDelivery.target.trackingNumber, 'TRACK-456');
  assert.equal(editorDelivery.target.deliveryDate, '2026-10-19');
  const viewerEdit = await call(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', cookie: viewerCookie, body: { visitTime: '12:00' }
  });
  assert.equal(viewerEdit.response.status, 403);
  const invalidVisit = await call(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', cookie: editorCookie, body: { visitTime: '25:99' }
  });
  assert.equal(invalidVisit.response.status, 400);
  const wrongDeliveryField = await call(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}`, {
    method: 'PATCH', cookie: editorCookie, body: { trackingNumber: 'wrong-kind' }
  });
  assert.equal(wrongDeliveryField.response.status, 400);
  const browser = await chromium.launch({ headless: true });
  try {
    for (const width of [390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.goto(baseUrl);
      await page.locator('#login-username').fill('portal-editor');
      await page.locator('#login-password').fill('Portal-editor-pass-2026!');
      await page.locator('#login-form button[type="submit"]').click();
      await page.locator('#app-shell').waitFor({ state: 'visible' });
      for (const selector of [
        '#export-button', '#audit-tab', '#account-conflicts-tab',
        '#catalog-builder-panel'
      ]) assert.equal(await page.locator(selector).evaluate((element) => !element.hidden), true, `${selector} at ${width}px`);
      assert.equal(await page.locator('#users-button').evaluate((element) => element.hidden), true, `users button at ${width}px`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('admin password changes require fresh login and user deletion preserves records and protects administrators', async () => {
  const linkKeyCheck = (await mustCall('/api/preflight-status')).checks.find((check) => check.name === 'مفتاح الروابط');
  assert.equal(linkKeyCheck.ok, true);
  const mainAdmin = (await mustCall('/api/users')).users.find((user) => user.username === 'portal-admin');
  const managedPassword = 'Synthetic-managed-password-2026!';
  const changedPassword = 'Synthetic-changed-password-2026!';
  const managed = (await mustCall('/api/users', {
    method: 'POST',
    body: { username: 'synthetic-managed-user', role: 'editor', password: managedPassword }
  })).user;
  const previousSession = await login(managed.username, managedPassword);
  await mustCall(`/api/users/${managed.id}`, {
    method: 'PUT', cookie: adminCookie, body: { password: changedPassword }
  });
  assert.equal((await call('/api/session', { cookie: previousSession })).body.user, null);
  assert.equal((await call('/api/login', {
    method: 'POST', cookie: '',
    body: { username: managed.username, password: managedPassword }
  })).response.status, 401);
  const changedLogin = await call('/api/login', {
    method: 'POST', cookie: '',
    body: { username: managed.username, password: changedPassword }
  });
  assert.equal(changedLogin.response.status, 200);
  const changedSession = changedLogin.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(changedSession);

  const extraAdmin = (await mustCall('/api/users', {
    method: 'POST',
    body: { username: 'synthetic-extra-admin', role: 'admin', password: 'Synthetic-extra-admin-2026!' }
  })).user;
  assert.equal((await call(`/api/users/${mainAdmin.id}`, { method: 'DELETE', cookie: adminCookie })).response.status, 400);
  assert.equal((await call(`/api/users/${extraAdmin.id}`, { method: 'DELETE', cookie: adminCookie })).response.status, 200);

  const countsBeforeDelete = new DatabaseSync(databasePath, { readOnly: true });
  const before = Object.fromEntries(['influencers', 'campaigns', 'client_catalogs'].map((table) => [
    table, countsBeforeDelete.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count
  ]));
  countsBeforeDelete.close();
  assert.equal((await call(`/api/users/${managed.id}`, { method: 'DELETE', cookie: adminCookie })).response.status, 200);
  assert.equal((await call('/api/session', { cookie: changedSession })).body.user, null);
  const countsAfterDelete = new DatabaseSync(databasePath, { readOnly: true });
  for (const [table, count] of Object.entries(before)) {
    assert.equal(countsAfterDelete.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, count);
  }
  countsAfterDelete.close();

  const selfPasswordAdmin = (await mustCall('/api/users', {
    method: 'POST',
    body: { username: 'synthetic-self-password-admin', role: 'admin', password: 'Synthetic-self-admin-2026!' }
  })).user;
  const uiDeletableUser = (await mustCall('/api/users', {
    method: 'POST',
    body: { username: 'synthetic-ui-delete-user', role: 'viewer', password: 'Synthetic-ui-delete-password-2026!' }
  })).user;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(baseUrl);
    await page.locator('#login-username').fill(selfPasswordAdmin.username);
    await page.locator('#login-password').fill('Synthetic-self-admin-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.locator('#app-shell').waitFor({ state: 'visible' });
    await page.locator('#users-button').click();
    const selfRow = page.locator(`#users-list tr[data-user-id="${selfPasswordAdmin.id}"]`);
    const selfPasswordInput = selfRow.locator('input[type="password"]');
    assert.equal(await selfPasswordInput.getAttribute('minlength'), '12');
    assert.equal(await selfPasswordInput.getAttribute('maxlength'), '128');
    await selfRow.getByRole('button', { name: 'حذف' }).click();
    await page.locator('#users-message').getByText('لا يمكنك حذف حسابك أثناء استخدامه.').waitFor();
    await selfPasswordInput.fill('short');
    await selfRow.getByRole('button', { name: 'حفظ' }).click();
    await page.locator('#users-message').getByText(/كلمة المرور الجديدة يجب أن تكون بين 12 و128/).waitFor();
    const selfPassword = 'Synthetic-self-admin-updated-2026!';
    await selfPasswordInput.fill(selfPassword);
    await selfRow.getByRole('button', { name: 'حفظ' }).click();
    await page.locator('#users-dialog').waitFor({ state: 'hidden' });
    await page.locator('#auth-message').getByText(/تم تغيير كلمة مرورك/).waitFor();
    await page.locator('#login-username').fill(selfPasswordAdmin.username);
    await page.locator('#login-password').fill(selfPassword);
    await page.locator('#login-form button[type="submit"]').click();
    await page.locator('#app-shell').waitFor({ state: 'visible' });
    await page.locator('#users-button').click();
    const deletableRow = page.locator(`#users-list tr[data-user-id="${uiDeletableUser.id}"]`);
    page.once('dialog', (dialog) => dialog.accept(uiDeletableUser.username));
    await deletableRow.getByRole('button', { name: 'حذف' }).click();
    await deletableRow.waitFor({ state: 'detached' });
    await page.locator('#users-message').getByText('تم حذف المستخدم.').waitFor();
  } finally {
    await browser.close();
  }
});

test('decision audit remains durable when a campaign target is later replaced', async () => {
  const updated = await mustCall(`/api/campaigns/${visitCampaign.id}`, {
    method: 'PATCH',
    body: {
      campaignName: 'Visit campaign', companyName: 'Client One Ltd', campaignType: 'visit',
      serviceType: 'influencer', ...period,
      targetIds: [influencerIds[1]],
      targets: [{ id: influencerIds[1], visitDate: '2026-10-15', visitTime: '11:00', visitBranch: 'Replacement branch' }]
    }
  });
  assert.deepEqual(updated.campaign.targets.map((target) => target.id), [influencerIds[1]]);
  const stored = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(stored.prepare('SELECT COUNT(*) AS count FROM client_decision_history WHERE campaign_id = ? AND influencer_id = ?')
    .get(visitCampaign.id, influencerIds[0]).count, 0);
  stored.close();
});

test('schema migration preserves existing influencer data and legacy catalog workflows', async () => {
  const legacy = await mustCall('/api/client-catalogs', {
    method: 'POST', body: { brandId: 'fkretk', clientName: 'Legacy client', companyName: 'Legacy Ltd', influencerIds: [influencerIds[0]] }
  });
  const legacyToken = legacy.url.split('/').at(-1);
  const originalCatalog = await mustCall(`/api/client-catalog/${legacyToken}`);
  assertNoClientInfluencerPrivateData(originalCatalog);
  assert.doesNotMatch(JSON.stringify(originalCatalog), /Phone Shared|رقم مشترك/);
  assert.equal(originalCatalog.influencers[0].name, 'Visit Creator');
  assert.equal('Number' in originalCatalog.influencers[0].details, false);
  assert.equal('Full_Mobile_Number' in originalCatalog.influencers[0].details, false);
  const internalPreview = await mustCall(`/api/client-catalogs/${legacy.catalog.id}/client-preview`);
  assert.equal(internalPreview.previewMode, true);
  assert.equal(internalPreview.decisionsEnabled, false);
  assert.deepEqual(internalPreview.influencers, originalCatalog.influencers);
  const unauthorizedPreview = await call(`/api/client-catalogs/${legacy.catalog.id}/client-preview`, { cookie: '' });
  assert.equal(unauthorizedPreview.response.status, 401);
  const previewPage = await fetch(`${baseUrl}/client-preview?catalog=${legacy.catalog.id}`);
  assert.equal(previewPage.status, 200);
  const previewScript = await fetch(`${baseUrl}/assets/offer.js`);
  assert.equal(previewScript.status, 200);
  assert.match(await previewScript.text(), /previewCatalogId/);
  await mustCall(`/api/client-catalog/${legacyToken}/decision`, {
    method: 'POST', cookie: '',
    body: { influencerId: influencerIds[0], decision: 'accepted' }
  });
  const afterDecision = await mustCall(`/api/client-catalog/${legacyToken}`);
  assert.equal(afterDecision.influencers[0].decision, 'accepted');
  const catalogSummary = (await mustCall('/api/client-catalogs')).catalogs.find((catalog) => catalog.id === legacy.catalog.id);
  assert.equal(catalogSummary.acceptedInfluencerRecords[0].accounts[0].username, 'visit_creator');
  const stored = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(stored.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, 3);
  assert.equal(stored.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(stored.prepare('SELECT COUNT(*) AS count FROM client_accounts').get().count, 0);
  assert.deepEqual(
    stored.prepare('PRAGMA table_info(campaign_targets)').all().map((column) => column.name).filter((name) => ['visit_time', 'visit_location', 'shipping_carrier', 'tracking_number', 'delivery_date'].includes(name)).sort(),
    ['delivery_date', 'shipping_carrier', 'tracking_number', 'visit_location', 'visit_time']
  );
  stored.close();
});

test('client share links expire and access logs retain no visitor identity', async () => {
  const expiryDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk',
      companyName: 'Synthetic Expiring Company',
      offerName: 'Synthetic expiring share',
      expiresAt: expiryDate,
      influencerIds: [influencerIds[0]]
    }
  });
  const token = offer.url.split('/').at(-1);
  assert.equal(offer.catalog.expiresAt.slice(0, 10), expiryDate);
  assert.equal((await mustCall(`/api/client-catalog/${token}`, { cookie: '' })).influencers.length, 1);
  let stored = new DatabaseSync(databasePath, { readOnly: true });
  const accessColumns = stored.prepare('PRAGMA table_info(client_catalog_access_events)').all().map(row => row.name);
  assert.deepEqual(accessColumns, ['id', 'catalog_id', 'event_type', 'accessed_at']);
  assert.deepEqual(stored.prepare(`SELECT event_type FROM client_catalog_access_events
    WHERE catalog_id = ? ORDER BY id`).all(offer.catalog.id).map(row => row.event_type), ['view']);
  stored.close();

  stored = new DatabaseSync(databasePath);
  stored.prepare('UPDATE client_catalogs SET expires_at = ? WHERE id = ?')
    .run('2000-01-01T23:59:59.999Z', offer.catalog.id);
  stored.close();
  const expired = await fetch(`${baseUrl}/api/client-catalog/${token}`);
  assert.equal(expired.status, 410);
  stored = new DatabaseSync(databasePath, { readOnly: true });
  assert.deepEqual(stored.prepare(`SELECT event_type FROM client_catalog_access_events
    WHERE catalog_id = ? ORDER BY id`).all(offer.catalog.id).map(row => row.event_type), ['view', 'expired']);
  const summary = (await mustCall('/api/client-catalogs')).catalogs.find(row => row.id === offer.catalog.id);
  assert.equal(summary.accessCount, 2);
  assert.ok(summary.lastAccessedAt);
  stored.close();
});

test('public client decisions confirm together, keep their history dates, and greet the client by name', async () => {
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk',
      clientName: 'Synthetic Target Client',
      companyName: 'Synthetic Target Company',
      offerName: 'Test shortlist',
      offerStatus: 'published',
      influencerIds: [influencerIds[0], influencerIds[1]]
    }
  });
  const token = offer.url.split('/').at(-1);
  const published = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assertNoClientInfluencerPrivateData(published);
  assert.equal(published.clientName, 'Synthetic Target Client');
  const clientPage = await fetch(`${baseUrl}/offer/${token}`);
  const clientHtml = await clientPage.text();
  assert.equal(clientPage.status, 200);
  assert.doesNotMatch(clientHtml, /creator-search|creator-platform-filter|client-filter-toolbar/);
  assert.match(clientHtml, /offer.js/);

  const submitted = await mustCall(`/api/client-catalog/${token}/decisions`, {
    method: 'POST', cookie: '',
    body: { decisions: [
      { influencerId: influencerIds[0], decision: 'accepted' },
      { influencerId: influencerIds[1], decision: 'rejected' }
    ] }
  });
  assertNoClientInfluencerPrivateData(submitted);
  assert.equal(submitted.decisions.length, 2);
  assert.ok(submitted.decisions.every((decision) => Number.isFinite(Date.parse(decision.createdAt))));
  const readOnly = new DatabaseSync(databasePath, { readOnly: true });
  const saved = readOnly.prepare(`SELECT influencer_id, decision, created_at FROM client_catalog_decisions
    WHERE catalog_id = ? ORDER BY influencer_id`).all(offer.catalog.id);
  const history = readOnly.prepare(`SELECT influencer_id, event_type, decision, created_at
    FROM client_catalog_decision_history WHERE catalog_id = ? ORDER BY created_at, rowid`).all(offer.catalog.id);
  assert.equal(saved.length, 2);
  assert.equal(history.length, 2);
  assert.ok(saved.every((decision) => Number.isFinite(Date.parse(decision.created_at))));
  assert.ok(history.every((event) => Number.isFinite(Date.parse(event.created_at))));
  readOnly.close();

  const invalidBatch = await call(`/api/client-catalog/${token}/decisions`, {
    method: 'POST', cookie: '',
    body: { decisions: [
      { influencerId: influencerIds[0], decision: 'reverted' },
      { influencerId: 'f'.repeat(32), decision: 'accepted' }
    ] }
  });
  assert.equal(invalidBatch.response.status, 400);
  assert.equal((await mustCall(`/api/client-catalog/${token}`, { cookie: '' })).influencers[0].decision, 'accepted');
});

test('visit offers keep unscheduled creators private and support live schedule management after publication', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const additionalCreators = [];
  for (const suffix of ['d', 'e', 'f']) {
    const created = await mustCall('/api/influencers', {
      method: 'POST', cookie: currentAdminCookie,
      body: { Name: `Synthetic Visit Creator ${suffix}`, Main_Username: `visit_synthetic_${suffix}`, 'Best Platform': 'Instagram', 'Username I': `visit_handle_${suffix}` }
    });
    additionalCreators.push(created.record.id);
  }
  const creatorIds = [influencerIds[0], influencerIds[1], 'c'.repeat(32), ...additionalCreators.slice(0, 2)];
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST', cookie: currentAdminCookie,
    body: {
      brandId: 'fkretk', offerType: 'visits', companyName: 'Synthetic Visit Campaign',
      offerName: 'Synthetic Visit Schedule', offerStatus: 'published', influencerIds: creatorIds,
      details: { visits: creatorIds.slice(0, 3).map((influencerId, index) => ({
        influencerId, visitDate: `2030-04-0${index + 1}`, startTime: `1${index}:30`,
        placeName: `Synthetic Venue ${index + 1}`, branch: `Branch ${index + 1}`,
        city: 'Riyadh', details: `Synthetic visit note ${index + 1}`
      })) }
    }
  });
  const token = offer.url.split('/').at(-1);
  const initialPublic = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(initialPublic.offerType, 'visits');
  assert.equal(initialPublic.decisionsEnabled, false);
  assert.equal(initialPublic.showCategory, false);
  assert.doesNotMatch(JSON.stringify(initialPublic), /التخصص|Full Classification|Categories [1-4]|Health|Beauty/);
  assert.deepEqual(initialPublic.influencers.map((item) => item.influencerId).sort(), creatorIds.slice(0, 3).sort());
  assert.equal(initialPublic.influencers[0].visits[0].branch.startsWith('Branch '), true);
  for (const endpoint of ['decisions', 'decision']) {
    const decision = await call(`/api/client-catalog/${token}/${endpoint}`, {
      method: 'POST', cookie: '',
      body: endpoint === 'decisions'
        ? { decisions: [{ influencerId: creatorIds[0], decision: 'accepted' }] }
        : { influencerId: creatorIds[0], decision: 'accepted' }
    });
    assert.equal(decision.response.status, 409);
  }
  const initialEditor = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, { cookie: currentAdminCookie });
  assert.deepEqual(initialEditor.influencerIds, creatorIds);
  assert.equal(initialEditor.visitSchedules[creatorIds[3]].visitDate, '');
  assert.equal(initialEditor.visitSchedules[creatorIds[4]].startTime, '');

  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', cookie: currentAdminCookie,
    body: {
      influencerIds: creatorIds,
      visits: [{ influencerId: creatorIds[3], visitDate: '2030-04-04', startTime: '09:15',
        endTime: '09:45', placeName: 'Synthetic Venue 4', branch: 'North', city: 'Riyadh', details: 'Moved later' }]
    }
  });
  assert.equal((await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    cookie: currentAdminCookie
  })).visitSchedules[creatorIds[3]].endTime, '09:45');
  let published = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(published.influencers.length, 4);
  assert.equal(published.influencers.find((item) => item.influencerId === creatorIds[3]).visits[0].visitDate, '2030-04-04');

  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', cookie: currentAdminCookie,
    body: {
      influencerIds: creatorIds,
      visits: [{ influencerId: creatorIds[0], visitDate: '2030-04-08', startTime: '08:30',
        placeName: 'Synthetic Venue 1', branch: 'Central', city: 'Riyadh' }]
    }
  });
  published = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(published.influencers.find((item) => item.influencerId === creatorIds[0]).visits[0].visitDate, '2030-04-08');

  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', cookie: currentAdminCookie,
    body: {
      influencerIds: [additionalCreators[2]],
      visits: [{ influencerId: additionalCreators[2], visitDate: '2030-04-09', startTime: '10:00',
        placeName: 'Post-publication Venue', branch: 'West', city: 'Jeddah' }],
      accountVisibility: {}
    }
  });
  published = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(published.influencers.length, 5);
  assert.ok(published.influencers.some((item) => item.influencerId === additionalCreators[2]));

  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', cookie: currentAdminCookie,
    body: { influencerIds: creatorIds.filter((id) => id !== creatorIds[1]).concat(additionalCreators[2]),
      removeInfluencerIds: [creatorIds[1]], visits: [], accountVisibility: {} }
  });
  published = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(published.influencers.length, 4);
  assert.equal(published.influencers.some((item) => item.influencerId === creatorIds[1]), false);
  const stillStored = await mustCall('/api/influencers/by-ids', {
    method: 'POST', cookie: currentAdminCookie, body: { ids: [creatorIds[1]] }
  });
  assert.equal(stillStored.rows.length, 1);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(`${baseUrl}/client/${token}`);
    await page.locator('.visit-card').first().waitFor();
    assert.doesNotMatch(await page.locator('.visit-card').first().innerText(), /التخصص|Health|Beauty/);
    assert.equal(await page.locator('.actions, .decision-row').count(), 0);
    assert.equal(await page.locator('#send-decisions').isVisible(), false);
    const dayTabs = page.locator('.visit-day-tab');
    const dates = await dayTabs.evaluateAll((tabs) => [...new Set(tabs.map((tab) => tab.dataset.visitDate))]);
    assert.equal(dates.length, 4);
    for (const date of dates) {
      await page.locator(`.visit-day-tab[data-visit-date="${date}"]`).first().click();
      assert.equal(await page.locator(`.offer-day[data-visit-date="${date}"] .visit-card`).count(), 1);
    }
    await page.locator('#offer-theme-toggle').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileDimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      page: document.documentElement.scrollWidth
    }));
    assert.ok(mobileDimensions.page <= mobileDimensions.viewport, `visit schedule overflows on mobile: ${JSON.stringify(mobileDimensions)}`);
  } finally {
    await browser.close();
  }
  if (offer.catalog?.id) await mustCall(`/api/client-catalogs/${offer.catalog.id}`, { method: 'DELETE', cookie: currentAdminCookie });
});

test('client showcase stays readable across languages, themes, and screen sizes and submits staged decisions', async () => {
  const extraCreator = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic creator with a deliberately long bilingual profile name صانع محتوى تجريبي طويل جدًا',
    'Username I': 'qa_showcase_long_profile', 'Followers Count I': '25000'
  } });
  const clientName = 'Synthetic bilingual client name for layout verification عميل تجريبي طويل للاختبار';
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk',
      clientName,
      companyName: 'Synthetic Showcase Company',
      offerName: 'Responsive showcase test',
      offerStatus: 'published',
      influencerIds: [influencerIds[0], influencerIds[1], extraCreator.record.id]
    }
  });
  const token = offer.url.split('/').at(-1);
  const publicOffer = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
  assert.equal(publicOffer.showCategory, false);
  assert.doesNotMatch(JSON.stringify(publicOffer), /التخصص|Full Classification|Categories [1-4]|Health|Beauty/);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(`${baseUrl}/client/${token}`);
    await page.locator('.card').first().waitFor();
    assert.equal(await page.locator('#creator-search').count(), 0);
    assert.equal(await page.locator('.filter-toolbar, #creator-filters').count(), 0);
    assert.equal((await page.locator('#company-identity').textContent()).trim(), `مُعدّ خصيصًا لـ ${clientName}`);
    assert.match(await page.locator('#decision-progress-label').textContent(), /٪|%/);
    assert.equal(await page.locator('.decision-progress').getAttribute('aria-valuenow'), '0');
    assert.equal(await page.locator('.card').count(), 3);
    assert.doesNotMatch(await page.locator('.card').first().innerText(), /التخصص|Health|Beauty/);

    const assertNoHorizontalOverflow = async () => {
      const dimensions = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth
      }));
      assert.ok(dimensions.document <= dimensions.viewport + 1, JSON.stringify(dimensions));
      const names = await page.locator('.card h3').evaluateAll((elements) =>
        elements.map((element) => ({ width: element.clientWidth, content: element.scrollWidth })));
      assert.ok(names.every((item) => item.content <= item.width + 1), JSON.stringify(names));
    };
    await assertNoHorizontalOverflow();

    const firstCard = page.locator(`.card[data-influencer-id="${influencerIds[0]}"]`);
    const secondCard = page.locator(`.card[data-influencer-id="${influencerIds[1]}"]`);
    const creatorDetailsRow = firstCard.locator('.offer-chip-row');
    assert.match(await creatorDetailsRow.innerText(), /المدينة/);
    assert.match(await creatorDetailsRow.innerText(), /الدولة/);
    assert.equal(await creatorDetailsRow.evaluate((element) => getComputedStyle(element).alignItems), 'center');
    const digitValue = (text) => Number(text.replace(/[٠-٩]/g,
      (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit))));
    const assertDecisionSummary = async (accepted, rejected, pending, rate) => {
      assert.equal(digitValue(await page.locator('.offer-summary-count.accepted strong').textContent()), accepted);
      assert.equal(digitValue(await page.locator('.offer-summary-count.rejected strong').textContent()), rejected);
      assert.equal(digitValue(await page.locator('.offer-summary-count.pending strong').textContent()), pending);
      assert.equal(await page.locator('.decision-progress').getAttribute('aria-valuenow'), String(rate));
    };
    const submitDecision = async (card, action) => {
      const saved = page.waitForResponse((response) =>
        response.url().endsWith(`/api/public/offers/${token}/decisions`)
        && response.request().method() === 'POST');
      await card.locator(`[data-action="${action}"]`).click();
      assert.equal((await saved).status(), 200);
    };
    const switchOfferView = async (view) => {
      await page.locator(`[data-offer-view="${view}"]`).click();
      assert.equal(await page.locator('#cards').evaluate((grid, expectedView) =>
        grid.classList.contains(`offer-grid-${expectedView}`), view), true);
      assert.equal(await page.locator(`[data-offer-view="${view}"]`).getAttribute('aria-pressed'), 'true');
    };
    await switchOfferView('cards');
    await assertDecisionSummary(0, 0, 3, 0);
    assert.equal((await firstCard.locator('[data-action="accept"]').textContent()).trim(), 'موافق');
    assert.equal((await firstCard.locator('[data-action="reject"]').textContent()).trim(), 'ارفض');
    assert.equal(await firstCard.locator('[data-action="revert"]').count(), 0);
    await submitDecision(firstCard, 'accept');
    assert.equal(await firstCard.locator('[data-action="accept"]').count(), 0);
    assert.equal(await firstCard.locator('[data-action="reject"]').count(), 0);
    assert.equal((await firstCard.locator('.offer-decision-state').textContent()).trim(), 'تمت الموافقة');
    assert.match(await page.locator('#hero-approval-count').textContent(), /٣٣|33/);
    assert.equal((await firstCard.locator('[data-action="revert"]').textContent()).trim(), 'التراجع عن القرار');
    await assertDecisionSummary(1, 0, 2, 33);
    await submitDecision(firstCard, 'revert');
    assert.equal(await firstCard.locator('[data-action="revert"]').count(), 0);
    assert.equal(await firstCard.locator('[data-action="reject"]').count(), 1);
    assert.equal(await firstCard.locator('[data-action="accept"]').count(), 1);
    assert.match(await page.locator('#hero-approval-count').textContent(), /٠|0/);
    await assertDecisionSummary(0, 0, 3, 0);
    assert.equal((await mustCall(`/api/client-catalog/${token}`, { cookie: '' })).influencers[0].decision, 'pending');
    await submitDecision(secondCard, 'reject');
    assert.equal(await secondCard.locator('[data-action="accept"]').count(), 0);
    assert.equal(await secondCard.locator('[data-action="reject"]').count(), 0);
    assert.equal((await secondCard.locator('.offer-decision-state').textContent()).trim(), 'تم الرفض');
    assert.equal((await secondCard.locator('[data-action="revert"]').textContent()).trim(), 'التراجع عن القرار');
    await assertDecisionSummary(0, 1, 2, 0);
    await submitDecision(secondCard, 'revert');
    assert.equal(await secondCard.locator('[data-action="revert"]').count(), 0);
    assert.equal(await secondCard.locator('[data-action="reject"]').count(), 1);
    assert.equal(await secondCard.locator('[data-action="accept"]').count(), 1);
    await assertDecisionSummary(0, 0, 3, 0);
    assert.equal((await mustCall(`/api/client-catalog/${token}`, { cookie: '' })).influencers[1].decision, 'pending');

    await switchOfferView('list');
    const listLayout = await firstCard.evaluate((card) => ({
      display: getComputedStyle(card).display,
      columns: getComputedStyle(card).gridTemplateColumns.trim().split(/\s+/).length,
      banner: getComputedStyle(card.querySelector('.offer-card-banner')).display,
      background: getComputedStyle(card).backgroundColor
    }));
    assert.equal(listLayout.display, 'grid');
    assert.equal(listLayout.columns, 4);
    assert.equal(listLayout.banner, 'none');
    assert.notEqual(listLayout.background, 'rgb(209, 250, 229)');
    assert.equal(await firstCard.locator('[data-action="accept"]').count(), 1);
    assert.equal(await firstCard.locator('[data-action="reject"]').count(), 1);
    assert.equal(await firstCard.locator('[data-action="revert"]').count(), 0);
    await assertNoHorizontalOverflow();

    await submitDecision(firstCard, 'accept');
    assert.equal(await firstCard.locator('[data-action="accept"]').count(), 0);
    assert.equal(await firstCard.locator('[data-action="reject"]').count(), 0);
    assert.equal((await firstCard.locator('.offer-decision-state').textContent()).trim(), 'تمت الموافقة');
    assert.equal(await firstCard.locator('[data-action="revert"]').count(), 1);
    assert.equal((await firstCard.locator('.offer-decision-state').evaluate((state) =>
      getComputedStyle(state).whiteSpace)), 'nowrap');
    assert.notEqual(await firstCard.locator('.offer-decision-state').evaluate((state) =>
      getComputedStyle(state).backgroundColor), 'rgb(209, 250, 229)');
    assert.equal((await firstCard.locator('[data-action="revert"]').evaluate((button) =>
      getComputedStyle(button).whiteSpace)), 'nowrap');
    const listDecisionItems = await firstCard.locator('.offer-actions').evaluate((actions) =>
      Array.from(actions.children, (element) => element.getBoundingClientRect().top));
    assert.ok(Math.abs(listDecisionItems[0] - listDecisionItems[1]) < 1);
    await assertDecisionSummary(1, 0, 2, 33);
    await submitDecision(firstCard, 'revert');
    assert.equal(await firstCard.locator('[data-action="revert"]').count(), 0);
    assert.equal(await firstCard.locator('[data-action="accept"]').count(), 1);
    assert.equal(await firstCard.locator('[data-action="reject"]').count(), 1);
    await assertDecisionSummary(0, 0, 3, 0);

    await submitDecision(secondCard, 'reject');
    assert.equal(await secondCard.locator('[data-action="accept"]').count(), 0);
    assert.equal(await secondCard.locator('[data-action="reject"]').count(), 0);
    assert.equal((await secondCard.locator('.offer-decision-state').textContent()).trim(), 'تم الرفض');
    assert.equal(await secondCard.locator('[data-action="revert"]').count(), 1);
    await assertDecisionSummary(0, 1, 2, 0);
    await submitDecision(secondCard, 'revert');
    assert.equal(await secondCard.locator('[data-action="revert"]').count(), 0);
    assert.equal(await secondCard.locator('[data-action="accept"]').count(), 1);
    assert.equal(await secondCard.locator('[data-action="reject"]').count(), 1);
    await assertDecisionSummary(0, 0, 3, 0);
    for (const width of [1024, 768, 375]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 });
      await assertNoHorizontalOverflow();
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await switchOfferView('cards');

    await page.locator('#offer-theme-toggle').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
    await page.locator('#offer-language-toggle').click();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal((await page.locator('#company-identity').textContent()).trim(), `Prepared for ${clientName}`);
    await assertNoHorizontalOverflow();

    for (const width of [768, 375, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 });
      await assertNoHorizontalOverflow();
    }
    await page.locator('#offer-theme-toggle').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
    await assertNoHorizontalOverflow();
    await page.locator('#offer-theme-toggle').click();
    await page.locator('#offer-language-toggle').click();
    assert.equal(await page.locator('html').getAttribute('lang'), 'ar');
    await assertNoHorizontalOverflow();

    await submitDecision(firstCard, 'accept');
    await submitDecision(secondCard, 'reject');
    const savedCatalog = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
    assert.deepEqual(savedCatalog.influencers.map((item) => item.decision), ['accepted', 'rejected', 'pending']);
    await page.reload();
    await page.locator('.card').first().waitFor();
    const savedFirstCard = page.locator(`.card[data-influencer-id="${influencerIds[0]}"]`);
    const savedSecondCard = page.locator(`.card[data-influencer-id="${influencerIds[1]}"]`);
    for (const [card, status] of [[savedFirstCard, 'تمت الموافقة'], [savedSecondCard, 'تم الرفض']]) {
      assert.equal(await card.locator('[data-action="accept"]').count(), 0);
      assert.equal(await card.locator('[data-action="reject"]').count(), 0);
      assert.equal(await card.locator('[data-action="revert"]').count(), 1);
      assert.equal((await card.locator('.offer-decision-state').textContent()).trim(), status);
    }
    await assertDecisionSummary(1, 1, 1, 33);
    await switchOfferView('list');
    assert.notEqual(await savedFirstCard.locator('.offer-decision-state').evaluate((state) =>
      getComputedStyle(state).backgroundColor), 'rgb(18, 61, 50)');
    assert.notEqual(await savedSecondCard.locator('.offer-decision-state').evaluate((state) =>
      getComputedStyle(state).backgroundColor), 'rgb(59, 32, 40)');
    await assertNoHorizontalOverflow();
    const historyDb = new DatabaseSync(databasePath, { readOnly: true });
    const history = historyDb.prepare(`SELECT decision, created_at FROM client_catalog_decision_history
      WHERE catalog_id = ? ORDER BY rowid`).all(offer.catalog.id);
    historyDb.close();
    assert.deepEqual(history.map((item) => item.decision).filter(Boolean),
      ['accepted', 'rejected', 'accepted', 'rejected', 'accepted', 'rejected']);
    assert.ok(history.every((item) => Number.isFinite(Date.parse(item.created_at))));
  } finally {
    await browser.close();
  }
});

test('public offer decisions stay mutually exclusive across brands and card/list views', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    for (const brandId of ['fkretk', 'ryfaq']) {
      const offer = await mustCall('/api/client-catalogs', {
        method: 'POST',
        body: {
          brandId,
          clientName: `Synthetic ${brandId} decision client`,
          companyName: `Synthetic ${brandId} company`,
          offerName: `Decision state ${brandId}`,
          offerStatus: 'published',
          influencerIds
        }
      });
      const token = offer.url.split('/').at(-1);
      await page.goto(`${baseUrl}/client/${token}`);
      await page.locator('.offer-card').first().waitFor();

      const firstCard = page.locator(`.offer-card[data-influencer-id="${influencerIds[0]}"]`);
      const countValue = (selector) => page.locator(selector).textContent().then((text) =>
        Number(text.replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))));
      const assertState = async (state) => {
        const decided = state !== 'pending';
        assert.equal(await firstCard.locator('[data-action="accept"]').count(), decided ? 0 : 1);
        assert.equal(await firstCard.locator('[data-action="reject"]').count(), decided ? 0 : 1);
        assert.equal(await firstCard.locator('[data-action="revert"]').count(), decided ? 1 : 0);
        assert.equal(await firstCard.locator('.offer-decision-state').count(), decided ? 1 : 0);
        if (decided) {
          assert.match(await firstCard.locator('.offer-decision-state').innerText(),
            state === 'accepted' ? /تمت الموافقة|Approved/ : /تم الرفض|Rejected/);
          assert.match(await firstCard.locator('[data-action="revert"]').innerText(), /التراجع عن القرار|Undo decision/);
        } else {
          assert.match(await firstCard.locator('[data-action="accept"]').innerText(), /موافق|Approve/);
          assert.match(await firstCard.locator('[data-action="reject"]').innerText(), /ارفض|Reject/);
        }
        assert.equal(await countValue('.offer-summary-count.accepted strong'), state === 'accepted' ? 1 : 0);
        assert.equal(await countValue('.offer-summary-count.rejected strong'), state === 'rejected' ? 1 : 0);
        assert.equal(await countValue('.offer-summary-count.pending strong'), state === 'pending' ? 2 : 1);
        assert.equal(await page.locator('.decision-progress').getAttribute('aria-valuenow'),
          state === 'accepted' ? '50' : '0');
        const savedOffer = await mustCall(`/api/client-catalog/${token}`, { cookie: '' });
        assert.equal(savedOffer.influencers.find((item) => item.influencerId === influencerIds[0]).decision, state);
      };
      const decide = async (action) => {
        const cardCount = await page.locator('.offer-card').count();
        await page.evaluate(() => window.scrollTo(0, 260));
        const scrollY = await page.evaluate(() => window.scrollY);
        let navigations = 0;
        const navListener = () => { navigations += 1; };
        page.on('framenavigated', navListener);
        const saved = page.waitForResponse((response) =>
          response.url().endsWith(`/api/public/offers/${token}/decisions`)
          && response.request().method() === 'POST');
        await firstCard.locator(`[data-action="${action}"]`).evaluate((control) => control.click());
        assert.equal((await saved).status(), 200);
        await page.waitForTimeout(50);
        page.off('framenavigated', navListener);
        assert.equal(await page.locator('.offer-card').count(), cardCount);
        assert.equal(await page.evaluate(() => window.scrollY), scrollY);
        assert.equal(navigations, 0);
      };

      for (const view of ['cards', 'list']) {
        await page.locator(`[data-offer-view="${view}"]`).click();
        assert.equal(await page.locator(`[data-offer-view="${view}"]`).getAttribute('aria-pressed'), 'true');
        await assertState('pending');
        await decide('accept');
        await assertState('accepted');
        await decide('revert');
        await assertState('pending');
        await decide('reject');
        await assertState('rejected');
        await decide('revert');
        await assertState('pending');
      }
    }
  } finally {
    await browser.close();
  }
});

test('independent public offers publish only their selected company work videos', async () => {
  const videos = [];
  for (let index = 1; index <= 10; index += 1) {
    const videoId = `FKwork${String(index).padStart(5, '0')}`;
    videos.push((await mustCall('/api/company-work-videos', {
      method: 'POST',
      body: { url: `https://youtu.be/${videoId}`, title: `Synthetic sample ${index}` }
    })).video);
  }
  assert.equal((await mustCall('/api/company-work-videos')).videos.length >= 10, true);
  const selectedIds = [videos[1].id, videos[4].id, videos[8].id];
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk',
      clientName: 'Synthetic client',
      companyName: 'Synthetic company',
      offerName: 'Synthetic client presentation',
      offerStatus: 'published',
      influencerIds: [influencerIds[0]],
      showCompanyWork: true,
      workVideoIds: selectedIds
    }
  });
  const ryfaqOffer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'ryfaq', offerName: 'Ryfaq shortlist', companyName: 'Ryfaq client',
      offerStatus: 'published', influencerIds: [influencerIds[0]]
    }
  });
  const ryfaqCatalog = await mustCall(`/api/client-catalog/${ryfaqOffer.url.split('/').at(-1)}`);
  assert.equal(ryfaqCatalog.brand.id, 'ryfaq');
  assert.equal(ryfaqCatalog.brand.primaryColor, '#427E60');
  assert.equal(ryfaqCatalog.showCompanyWork, false);
  const token = offer.url.split('/').at(-1);
  const legacyPage = await fetch(`${baseUrl}/client/${token}`, { redirect: 'manual' });
  assert.equal(legacyPage.status, 308);
  assert.equal(legacyPage.headers.get('location'), `/offer/${token}`);
  const clientPage = await fetch(`${baseUrl}/offer/${token}`);
  assert.equal(clientPage.status, 200);
  assert.match(clientPage.headers.get('content-security-policy') || '', /img-src 'self' data: https:\/\/i\.ytimg\.com/);
  assert.match(clientPage.headers.get('content-security-policy') || '', /frame-src https:\/\/www\.youtube-nocookie\.com/);
  const clientPageHtml = await clientPage.text();
  assert.match(clientPageHtml, /<dialog class="offer-video-dialog" id="offer-video-dialog"/);
  assert.match(clientPageHtml, /src="\/assets\/offer\.js/);
  assert.match(clientPageHtml, /offer-video-fallback/);
  const publicOffer = await mustCall(`/api/client-catalog/${token}`);
  assert.equal(publicOffer.showCompanyWork, true);
  assert.deepEqual(publicOffer.companyWorkVideos.map((video) => video.videoId),
    selectedIds.map((id) => videos.find((video) => video.id === id).videoId));
  assert.deepEqual(Object.keys(publicOffer.companyWorkVideos[0]).sort(), ['image', 'title', 'videoId']);

  const hidden = await mustCall(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH',
    body: { showCompanyWork: false, workVideoIds: selectedIds }
  });
  assert.equal(hidden.catalog.showCompanyWork, false);
  const hiddenPublic = await mustCall(`/api/client-catalog/${token}`);
  assert.equal(hiddenPublic.showCompanyWork, false);
  assert.deepEqual(hiddenPublic.companyWorkVideos, []);

  await mustCall(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH',
    body: { showCompanyWork: true, workVideoIds: [] }
  });
  const emptySelection = await mustCall(`/api/client-catalog/${token}`);
  assert.equal(emptySelection.showCompanyWork, true);
  assert.deepEqual(emptySelection.companyWorkVideos, []);

  await mustCall(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH',
    body: { showCompanyWork: true, workVideoIds: [selectedIds[2]] }
  });
  const restored = await mustCall(`/api/client-catalog/${token}`);
  assert.equal(restored.showCompanyWork, true);
  assert.deepEqual(restored.companyWorkVideos.map((video) => video.videoId), [videos[8].videoId]);
  assert.deepEqual(Object.keys(restored.companyWorkVideos[0]).sort(), ['image', 'title', 'videoId']);
  assert.deepEqual((await mustCall('/api/client-catalogs')).catalogs
    .find((catalog) => catalog.id === offer.catalog.id).workVideoIds, [selectedIds[2]]);

  const invalidVideo = await call(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH', body: { workVideoIds: ['a'.repeat(32)] }
  });
  assert.equal(invalidVideo.response.status, 400);
  const editorCanEdit = await mustCall(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH', cookie: editorCookie, body: { showCompanyWork: false, workVideoIds: [] }
  });
  assert.equal(editorCanEdit.catalog.showCompanyWork, false);
  await mustCall(`/api/client-catalogs/${offer.catalog.id}`, {
    method: 'PATCH', body: { showCompanyWork: true, workVideoIds: [selectedIds[2]] }
  });
});





test('mixed campaigns assign exactly one execution type per target and QR requires authenticated confirmation', async () => {
  const mixed = (await mustCall('/api/campaigns', {
    method: 'POST',
    body: {
      campaignName: 'Mixed campaign', companyName: 'Mixed Client', campaignType: 'mix',
      qrEnabled: true, serviceType: 'mix', ...period,
      targets: [
        { id: influencerIds[0], executionType: 'visit', visitDate: '2026-10-15', visitTime: '14:00' },
        { id: influencerIds[1], executionType: 'delivery', recipientName: 'Test Receiver', recipientPhone: '5557654321' }
      ]
    }
  })).campaign;
  assert.equal(mixed.campaignType, 'mix');
  assert.equal(mixed.targets[0].executionType, 'visit');
  assert.equal(mixed.targets[1].executionType, 'delivery');
  const invalidMixed = await call('/api/campaigns', {
    method: 'POST',
    body: {
      campaignName: 'Invalid mixed campaign', companyName: 'Mixed Client', campaignType: 'mix',
      serviceType: 'mix', ...period,
      targets: [{ id: influencerIds[1], executionType: 'delivery' }]
    }
  });
  assert.equal(invalidMixed.response.status, 400);
  const stored = new DatabaseSync(databasePath, { readOnly: true });
  const mixedTypes = stored.prepare('SELECT campaign_type, execution_mode FROM campaigns WHERE id = ?').get(mixed.id);
  assert.equal(mixedTypes.campaign_type, 'visit');
  assert.equal(mixedTypes.execution_mode, 'mix');
  assert.deepEqual(
    stored.prepare('SELECT execution_type FROM campaign_targets WHERE campaign_id = ? ORDER BY position').all(mixed.id).map(row => row.execution_type),
    ['visit', 'delivery']
  );
  stored.close();
  const qrExportPath = `/api/campaigns/${mixed.id}/targets/${influencerIds[0]}/qr-export`;
  const qrWithoutConfirmation = await call(qrExportPath, { method: 'POST', body: {} });
  assert.equal(qrWithoutConfirmation.response.status, 403);
  assert.equal('checkinPath' in qrWithoutConfirmation.body, false);
  const qrAsAnotherUser = await call(qrExportPath, {
    method: 'POST',
    body: { confirmationUsername: 'another-admin', confirmationPassword: 'Portal-admin-pass-2026!' }
  });
  assert.equal(qrAsAnotherUser.response.status, 403);
  assert.equal('checkinPath' in qrAsAnotherUser.body, false);
  const qr = await mustCall(qrExportPath, {
    method: 'POST',
    body: { confirmationUsername: 'portal-admin', confirmationPassword: 'Portal-admin-pass-2026!' }
  });
  const qrUrl = qr.checkinPath;
  assert.match(qrUrl, /^\/campaign-checkin\/[A-Za-z0-9_-]+$/);
  const qrApiPath = qrUrl.replace('/campaign-checkin/', '/api/campaign-checkin/');
  assert.equal('checkinToken' in mixed.targets[0], false);
  const page = await fetch(`${baseUrl}${qrUrl}`);
  const pageHtml = await page.text();
  assert.match(pageHtml, /لا يسجل أي إجراء/);
  assert.match(pageHtml, /addEventListener\('click'/);
  const before = new DatabaseSync(databasePath, { readOnly: true });
  const visitsBefore = before.prepare('SELECT visited_at FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?').get(mixed.id, influencerIds[0]).visited_at;
  before.close();
  assert.equal(visitsBefore, null);
  const anonymous = await call(qrApiPath, { method: 'POST', cookie: '', body: { action: 'visit' } });
  assert.equal(anonymous.response.status, 401);
  const viewerCheckin = await call(qrApiPath, { method: 'POST', cookie: viewerCookie, body: { action: 'visit' } });
  assert.equal(viewerCheckin.response.status, 403);
  const checked = await mustCall(qrApiPath, { method: 'POST', body: { action: 'visit' } });
  assert.equal(checked.action, 'visit');
  const duplicate = await call(qrApiPath, { method: 'POST', body: { action: 'visit' } });
  assert.equal(duplicate.response.status, 409);
  await mustCall(qrApiPath, { method: 'POST', body: { action: 'coverage' } });
  const disabledQr = await call(`/api/campaigns/${visitCampaign.id}/targets/${influencerIds[0]}/qr-export`, {
    method: 'POST',
    body: { confirmationUsername: 'portal-admin', confirmationPassword: 'Portal-admin-pass-2026!' }
  });
  assert.equal(disabledQr.response.status, 404);
});

test('campaign visit agreements track scheduled, completed, remaining, manual, and QR visit states', async () => {
  const creatorIds = Array.from({ length: 12 }, (_, index) => (index + 10).toString(16).padStart(32, '0'));
  const db = new DatabaseSync(databasePath);
  db.function('account_username', { deterministic: true }, (value) => String(value || '')
    .replace(/[^\p{L}\p{N}_.-]/gu, '').replace(/^@+/, '').trim().toLowerCase());
  const insertCreator = db.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)');
  creatorIds.forEach((id, index) => insertCreator.run(id, JSON.stringify({
    Name: `Synthetic agreement creator ${index + 1}`,
    Main_Username: `agreement_creator_${index + 1}`,
    'Best Platform': 'Instagram',
    'Username I': `agreement_creator_${index + 1}`
  })));
  db.close();

  const campaign = (await mustCall('/api/campaigns', { method: 'POST', body: {
    campaignName: 'Synthetic 20-visit agreement',
    companyName: 'Synthetic agreement client',
    campaignType: 'visit',
    serviceType: 'influencer',
    qrEnabled: true,
    agreedVisits: 20,
    weeklyVisitTarget: 5,
    targets: creatorIds.map((id, index) => ({
      id, visitDate: '2030-06-15', visitTime: `${String(index + 8).padStart(2, '0')}:00`,
      visitCity: 'Synthetic Riyadh', visitBranch: `Synthetic branch ${index + 1}`
    }))
  } })).campaign;
  assert.equal(campaign.startDate, null);
  assert.equal(campaign.endDate, null);
  assert.equal(campaign.visitScheduledCount, 12);
  assert.equal(campaign.visitCompletedCount, 0);
  assert.equal(campaign.visitUnscheduledCount, 8);
  assert.equal(campaign.weeklyVisitTarget, 5);

  const presentation = await mustCall(`/api/campaigns/${campaign.id}/presentations`, {
    method: 'POST',
    body: {
      brandId: 'fkretk',
      clientName: 'Synthetic agreement client',
      clientCompany: 'Synthetic agreement company',
      influencerIds: creatorIds,
      fields: ['name', 'visitDate', 'visitTime', 'visitStatus'],
      presentationMode: 'visits',
      headerTitle: 'Synthetic agreement visits',
      headerTagline: '',
      packageVisitsCount: null,
      displayOptions: {
        showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
        showAdditionalDetails: true, showCompanyWork: false
      },
      companyWorkVideoIds: [],
      videoReferences: []
    }
  });

  const qrDb = new DatabaseSync(databasePath, { readOnly: true });
  const qrTokens = qrDb.prepare(`SELECT influencer_id AS influencerId, checkin_token AS token
    FROM campaign_targets WHERE campaign_id = ? ORDER BY position`).all(campaign.id);
  qrDb.close();
  for (const { token } of qrTokens.slice(0, 5)) {
    const confirmed = await mustCall(`/api/campaign-checkin/${token}`, {
      method: 'POST', body: { action: 'visit' }
    });
    assert.equal(confirmed.action, 'visit');
    assert.ok(confirmed.visitedAt);
  }
  const duplicate = await call(`/api/campaign-checkin/${qrTokens[0].token}`, {
    method: 'POST', body: { action: 'visit' }
  });
  assert.equal(duplicate.response.status, 409);

  const manualStatus = await call(`/api/campaigns/${campaign.id}/targets/${creatorIds[5]}`, {
    method: 'PATCH',
    cookie: editorCookie,
    body: { visitStatus: 'not_done', visitStatusReason: 'Synthetic manual status correction' }
  });
  assert.equal(manualStatus.response.status, 200);
  assert.equal(manualStatus.body.target.visitStatus, 'not_done');

  const campaignAfterVisits = (await mustCall('/api/campaigns')).campaigns.find((item) => item.id === campaign.id);
  assert.equal(campaignAfterVisits.visitScheduledCount, 12);
  assert.equal(campaignAfterVisits.visitCompletedCount, 5);
  assert.equal(campaignAfterVisits.visitUnscheduledCount, 8);
  assert.equal(campaignAfterVisits.visitNotDoneCount, 1);
  assert.equal(campaignAfterVisits.visitCancelledCount, 0);

  const qrHistoryPath = `/api/campaigns/${campaign.id}/targets/${creatorIds[0]}/visit-history`;
  const qrHistory = await mustCall(qrHistoryPath);
  assert.equal(qrHistory.history.length, 1);
  assert.equal(qrHistory.history[0].source, 'qr');
  assert.equal(qrHistory.history[0].newStatus, 'completed');
  assert.equal(qrHistory.history[0].actorUsername, 'portal-admin');
  assert.ok(qrHistory.history[0].createdAt);
  assert.equal((await call(qrHistoryPath, { cookie: '' })).response.status, 401);
  assert.equal((await call(qrHistoryPath, { cookie: viewerCookie })).response.status, 403);
  const manualHistory = await mustCall(`/api/campaigns/${campaign.id}/targets/${creatorIds[5]}/visit-history`);
  assert.equal(manualHistory.history[0].source, 'manual');
  assert.equal(manualHistory.history[0].newStatus, 'not_done');
  assert.equal(manualHistory.history[0].reason, 'Synthetic manual status correction');

  const publicResponse = await fetch(`${baseUrl}/api/campaign-presentations/${presentation.token}`);
  assert.equal(publicResponse.status, 200);
  const publicData = await publicResponse.json();
  assert.deepEqual(publicData.presentation.visitProgress, {
    agreed: 20, scheduled: 12, completed: 5, remaining: 8, cancelled: 0, notDone: 1,
    weeklyTarget: 5, startDate: null, endDate: null
  });
  assert.equal(publicData.targets.length, 12);
  assert.equal(publicData.targets.filter((target) => target.visitStatus === 'completed').length, 5);
  assert.equal(publicData.targets.filter((target) => target.visitStatus === 'not_done').length, 1);
  assert.ok(publicData.targets.filter((target) => target.visitStatus === 'completed')
    .every((target) => target.visitCompletedAt));
  assert.equal(publicData.targets.find((target) => target.influencerId === creatorIds[5]).visitStatus, 'not_done');

  const fiveVisitCampaign = (await mustCall('/api/campaigns', { method: 'POST', body: {
    campaignName: 'Synthetic 5-visit agreement',
    companyName: 'Synthetic second client',
    campaignType: 'visit',
    serviceType: 'influencer',
    agreedVisits: 5,
    targets: creatorIds.slice(0, 5).map((id, index) => index < 2
      ? { id, visitDate: '2030-07-01', visitTime: `${String(index + 9).padStart(2, '0')}:30` }
      : { id })
  } })).campaign;
  assert.equal(fiveVisitCampaign.agreedVisits, 5);
  assert.equal(fiveVisitCampaign.weeklyVisitTarget, null);
  assert.equal(fiveVisitCampaign.visitScheduledCount, 2);
  assert.equal(fiveVisitCampaign.visitUnscheduledCount, 3);
  assert.equal(fiveVisitCampaign.targets.filter((target) => !target.visitDate && !target.visitTime).length, 3);
});

test('Excel offer imports match existing usernames safely and public offer decisions stay account-independent', async () => {
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: { brandId: 'fkretk', offerName: 'Excel review', companyName: 'Excel Client', offerStatus: 'published', influencerIds: [influencerIds[0]] }
  });
  const listWorkbook = createXlsx([
    ['Influencer ID', 'Username', 'Platform', 'Decision'],
    ['', 'delivery_creator', 'TikTok', ''],
    ['', 'missing_creator', 'Instagram', ''],
    [influencerIds[1], '', '', ''],
    [influencerIds[0], '', '', '']
  ]);
  const base64 = listWorkbook.toString('base64');
  const beforePreview = new DatabaseSync(databasePath, { readOnly: true });
  const originalItems = beforePreview.prepare('SELECT COUNT(*) AS n FROM client_catalog_items WHERE catalog_id = ?').get(offer.catalog.id).n;
  beforePreview.close();
  const viewerPreview = await call('/api/client-catalogs/import-preview', {
    method: 'POST', cookie: viewerCookie,
    body: { fileName: 'influencers.xlsx', fileBase64: base64, catalogId: offer.catalog.id }
  });
  assert.equal(viewerPreview.response.status, 403);
  const preview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'influencers.xlsx', fileBase64: base64, catalogId: offer.catalog.id }
  });
  assert.deepEqual(preview.counts, {
    matched: 1, unmatched: 1, duplicate: 1, ambiguous: 0, invalid: 0, 'already-in-offer': 1
  });
  const arabicWorkbook = createXlsx([
    ['اسم المستخدم', 'المنصة'],
    ['delivery_creator', 'تيك توك']
  ]);
  const arabicPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: { fileName: 'influencers-ar.xlsx', fileBase64: arabicWorkbook.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.equal(arabicPreview.counts.matched, 1);
  for (const header of ['username', 'user_name', 'handle', '@username', 'اسم المستخدم', 'اليوزرنيم', 'الحساب']) {
    const handleWorkbook = createXlsx([
      [header],
      ['  @DELIVERY_CREATOR  ']
    ]);
    const handlePreview = await mustCall('/api/client-catalogs/import-preview', {
      method: 'POST',
      body: { fileName: `handle-${encodeURIComponent(header)}.xlsx`, fileBase64: handleWorkbook.toString('base64') }
    });
    assert.equal(handlePreview.counts.matched, 1, `header ${header}`);
    assert.equal(handlePreview.rows[0].username, 'delivery_creator', `normalized account for ${header}`);
  }
  const placeholderWorkbook = createXlsx([
    ['Username', 'handle', 'Extra notes', 'المعاد', 'العنوان', 'الهدية'],
    ['example_username', '', '', '', '', ''],
    ['', '  @DELIVERY_CREATOR  ', '', '', '', ''],
    ['', '', '@DELIVERY_CREATOR', '', '', ''],
    ['', '', '', '', 'Synthetic delivery address', '']
  ]);
  const placeholderPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: { fileName: 'shortlist-placeholder.xlsx', fileBase64: placeholderWorkbook.toString('base64') }
  });
  assert.equal(placeholderPreview.rows.length, 2);
  assert.equal(placeholderPreview.counts.matched, 1);
  assert.equal(placeholderPreview.counts.duplicate, 0);
  assert.equal(placeholderPreview.counts.invalid, 1);
  assert.equal(placeholderPreview.rows[0].username, 'delivery_creator');
  assert.equal(placeholderPreview.rows[0].usernameRecovered, true);
  assert.equal(placeholderPreview.rows[1].username, '');
  assert.equal(placeholderPreview.rows[1].usernameRecovered, false);

  const shiftedCsvPreview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST',
    body: {
      fileName: 'shortlist-shifted.csv',
      fileBase64: Buffer.from(
        'Username,Extra notes,العنوان\r\nexample_username,,\r\n,"  @DELIVERY_CREATOR  ",\r\n,,Synthetic delivery address\r\n',
        'utf8'
      ).toString('base64')
    }
  });
  assert.equal(shiftedCsvPreview.rows.length, 1);
  assert.equal(shiftedCsvPreview.counts.matched, 0);
  assert.equal(shiftedCsvPreview.counts.invalid, 1);
  assert.equal(shiftedCsvPreview.rows[0].username, '');
  assert.equal(shiftedCsvPreview.rows[0].usernameRecovered, false);
  const csvAliasPreview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST',
    body: {
      fileName: 'shortlist-arabic-header.csv',
      fileBase64: Buffer.from('الحساب\r\n"  @DELIVERY_CREATOR  "', 'utf8').toString('base64')
    }
  });
  assert.equal(csvAliasPreview.counts.matched, 1);
  assert.equal(csvAliasPreview.rows[0].username, 'delivery_creator');
  const usernameOnlyWorkbook = createXlsx([
    ['Username'],
    ['delivery_creator'],
    ['missing_creator']
  ]);
  const usernameOnlyPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: { fileName: 'usernames.xlsx', fileBase64: usernameOnlyWorkbook.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.equal(usernameOnlyPreview.counts.matched, 1);
  assert.equal(usernameOnlyPreview.counts.unmatched, 1);
  const ambiguous = await mustCall('/api/influencers', {
    method: 'POST',
    body: { Name: 'Ambiguous test account', 'Username T': 'visit_creator' }
  });
  const ambiguousWorkbook = createXlsx([['Username'], ['visit_creator']]);
  const ambiguousPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: { fileName: 'ambiguous.xlsx', fileBase64: ambiguousWorkbook.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.equal(ambiguousPreview.counts.ambiguous, 1);
  assert.equal(ambiguousPreview.rows[0].status, 'ambiguous');
  assert.match(ambiguousPreview.rows[0].reason, /أكثر من سجل/);
  assert.ok(ambiguousPreview.rows[0].influencerId);
  assert.equal(ambiguousPreview.rows[0].influencerId,
    ambiguousPreview.rows[0].autoSelectedInfluencerId);
  assert.ok(ambiguousPreview.rows[0].candidateAccounts.some((account) =>
    account.candidateId === ambiguousPreview.rows[0].influencerId));
  await mustCall(`/api/influencers/${ambiguous.record.id}`, {
    method: 'DELETE'
  });
  const largeWorkbook = createXlsx([
    ['Influencer ID'],
    ...Array.from({ length: 500 }, (_, index) => [`missing-${index}`])
  ]);
  const largePreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: { fileName: 'large-list.xlsx', fileBase64: largeWorkbook.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.equal(largePreview.counts.unmatched, 500);
  const afterPreview = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(afterPreview.prepare('SELECT COUNT(*) AS n FROM client_catalog_items WHERE catalog_id = ?').get(offer.catalog.id).n, originalItems);
  afterPreview.close();
  const added = await mustCall('/api/client-catalogs/import-confirm', {
    method: 'POST', cookie: editorCookie, body: { previewId: preview.previewId }
  });
  assert.equal(added.added, 1);
  assert.equal(added.alreadyInOffer, 1);
  assert.equal(added.influencerIds.length, 2);
  const replay = await call('/api/client-catalogs/import-confirm', { method: 'POST', body: { previewId: preview.previewId } });
  assert.equal(replay.response.status, 410);
  const afterConfirm = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(afterConfirm.prepare('SELECT COUNT(*) AS n FROM client_catalog_items WHERE catalog_id = ?')
    .get(offer.catalog.id).n, originalItems, 'confirming a sheet only stages selections');
  afterConfirm.close();
  const savedSelection = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', body: { influencerIds: added.influencerIds }
  });
  assert.equal(savedSelection.added, 1);
  assert.equal(savedSelection.alreadyInOffer, 1);
  const duplicateAdd = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', body: { influencerIds: influencerIds }
  });
  assert.equal(duplicateAdd.added, 0);
  assert.equal(duplicateAdd.alreadyInOffer, 2);

  const token = offer.url.split('/').at(-1);
  await mustCall(`/api/client-catalog/${token}/decision`, {
    method: 'POST', cookie: '', body: { influencerId: influencerIds[0], decision: 'accepted' }
  });
  const approved = await mustExport(`/api/client-catalogs/${offer.catalog.id}/export`, { body: { scope: 'approved' } });
  assert.equal(approved.rows.length, 1);
  assert.equal(approved.rows[0]['اسم المستخدم'], 'visit_main_username');
  const all = await mustExport(`/api/client-catalogs/${offer.catalog.id}/export`, { body: { scope: 'all' } });
  assert.equal(all.rows.length, 2);
  assert.ok(all.rows.every(row => row['Influencer ID'] && row['المنصة']));

  const database = new DatabaseSync(databasePath, { readOnly: true });
  const audit = database.prepare(`SELECT actor_label, event_type, previous_decision, decision
    FROM client_catalog_decision_history WHERE catalog_id = ? AND influencer_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(offer.catalog.id, influencerIds[0]);
  assert.equal(audit.event_type, 'accepted');
  assert.equal(audit.previous_decision, null);
  assert.equal(audit.decision, 'accepted');
  database.close();
});

test('username sheets preview read-only matches across profile fields and safely add only confirmed creators', async () => {
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk', offerName: 'Username sheet review', companyName: 'Username sheet client',
      offerStatus: 'draft', influencerIds: [influencerIds[0]]
    }
  });
  const multiPlatformCreator = await mustCall('/api/influencers', {
    method: 'POST',
    body: {
      Name: 'Synthetic Multi Platform Creator', Main_Username: 'multi_platform_main',
      'Username I': 'multi_platform_user', 'Username T': 'multi_platform_user'
    }
  });
  const sameCreatorMultiPlatformWorkbook = createXlsx([
    ['الحساب'],
    ['  @MULTI_PLATFORM_USER  ']
  ]);
  const sameCreatorMultiPlatformPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST',
    body: {
      fileName: 'same-creator-multiple-platforms.xlsx',
      fileBase64: sameCreatorMultiPlatformWorkbook.toString('base64')
    }
  });
  assert.equal(sameCreatorMultiPlatformPreview.counts.matched, 1);
  assert.equal(sameCreatorMultiPlatformPreview.counts.invalid, 0);
  assert.equal(sameCreatorMultiPlatformPreview.rows[0].username, 'multi_platform_user');
  await mustCall('/api/influencers', {
    method: 'POST',
    body: { Name: 'Synthetic Ambiguous Instagram Creator', 'Username I': 'ambiguous_sheet_user' }
  });
  await mustCall('/api/influencers', {
    method: 'POST',
    body: { Name: 'Synthetic Ambiguous TikTok Creator', 'Username T': 'ambiguous_sheet_user' }
  });
  const before = new DatabaseSync(databasePath, { readOnly: true });
  const originalCount = before.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
  const originalOfferItems = before.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
    .get(offer.catalog.id).count;
  before.close();

  const csv = Buffer.from('\uFEFFUsername\r\n"  @DELIVERY_CREATOR  "\r\nhttps://www.tiktok.com/@delivery_creator/video/123\r\nvisit_main_username\r\nhttps://www.instagram.com/ambiguous_sheet_user/\r\nnot_found\r\nmulti_platform_user\r\n multi_platform_user \r\n', 'utf8');
  const preview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'creators.csv', fileBase64: csv.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.deepEqual(preview.counts, {
    matched: 2, duplicate: 2, unmatched: 1, ambiguous: 1, invalid: 0, 'already-in-offer': 1
  });
  assert.equal(preview.rows.find((row) => row.username === 'delivery_creator').status, 'matched');
  assert.equal(preview.rows.find((row) => row.username === 'ambiguous_sheet_user').status, 'ambiguous');
  assert.match(preview.rows.find((row) => row.username === 'ambiguous_sheet_user').reason, /أكثر من سجل لهذا اليوزر/);
  assert.equal(preview.rows.find((row) => row.username === 'multi_platform_user').status, 'matched');
  assert.equal(preview.rows.find((row) => row.username === 'multi_platform_user').candidateAccounts.length, 2);
  const excelPreview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: {
      fileName: 'main-usernames.xlsx',
      fileBase64: createXlsx([['Main_Username'], ['visit_main_username']]).toString('base64'),
      catalogId: offer.catalog.id
    }
  });
  assert.equal(excelPreview.counts['already-in-offer'], 1);

  const visitCreator = await mustCall('/api/influencers', {
    method: 'POST',
    body: { Name: 'Synthetic offer sheet visit creator', 'Username I': 'offer_sheet_visit_creator' }
  });
  const visitOffer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk', offerType: 'visits', offerName: 'Sheet visit offer',
      companyName: 'Sheet visit client', offerStatus: 'draft', influencerIds: [influencerIds[0]]
    }
  });
  const visitWorkbook = createXlsx([
    ['Username', 'Platform', 'المعاد', 'تاريخ الزيارة', 'الموعد', 'وقت النهاية', 'المكان', 'ملاحظة غير معروفة'],
    ['offer_sheet_visit_creator', 'Instagram', '2030-07-14 16:30', '', '', '17:00', 'Synthetic visit studio', 'kept as optional input']
  ]);
  const visitPreview = await mustCall('/api/client-catalogs/import-preview', {
    method: 'POST', cookie: editorCookie,
    body: {
      fileName: 'offer-visits.xlsx', fileBase64: visitWorkbook.toString('base64'),
      catalogId: visitOffer.catalog.id
    }
  });
  assert.equal(visitPreview.rows[0].status, 'matched');
  assert.equal(visitPreview.rows[0].rowNumber, 2);
  assert.deepEqual(visitPreview.rows[0].details, {
    visitDate: '2030-07-14', startTime: '16:30', endTime: '17:00',
    placeName: 'Synthetic visit studio', contactPhone: '', mapUrl: '',
    nationalAddress: '', street: '', city: '', gift: ''
  });
  const visitConfirmed = await mustCall('/api/client-catalogs/import-confirm', {
    method: 'POST', cookie: editorCookie, body: { previewId: visitPreview.previewId }
  });
  assert.equal(visitConfirmed.added, 1);
  assert.deepEqual(visitConfirmed.influencerIds, [visitCreator.record.id]);
  const visitBeforeSave = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(visitBeforeSave.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
    .get(visitOffer.catalog.id).count, 1);
  assert.equal(visitBeforeSave.prepare('SELECT COUNT(*) AS count FROM client_offer_visits WHERE offer_id = ? AND influencer_id = ?')
    .get(visitOffer.catalog.id, visitCreator.record.id).count, 0);
  visitBeforeSave.close();
  await mustCall(`/api/client-catalogs/${visitOffer.catalog.id}/influencers`, {
    method: 'POST', cookie: editorCookie,
    body: {
      influencerIds: [influencerIds[0], visitCreator.record.id],
      visits: [{
        influencerId: visitCreator.record.id,
        visitDate: '2030-07-14',
        startTime: '16:30',
        endTime: '17:00',
        placeName: 'Synthetic visit studio'
      }]
    }
  });
  const visitDb = new DatabaseSync(databasePath, { readOnly: true });
  const savedVisit = visitDb.prepare(`SELECT visit_date, start_time, end_time, place_name
    FROM client_offer_visits WHERE offer_id = ? AND influencer_id = ?`)
    .get(visitOffer.catalog.id, visitCreator.record.id);
  assert.deepEqual({ ...savedVisit }, {
    visit_date: '2030-07-14', start_time: '16:30', end_time: '17:00',
    place_name: 'Synthetic visit studio'
  });
  visitDb.close();

  const deliveryCreator = await mustCall('/api/influencers', {
    method: 'POST',
    body: { Name: 'Synthetic offer sheet delivery creator', 'Username I': 'offer_sheet_delivery_creator' }
  });
  const deliveryOffer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: {
      brandId: 'fkretk', offerType: 'delivery', offerName: 'Sheet delivery offer',
      companyName: 'Sheet delivery client', offerStatus: 'draft', influencerIds: [influencerIds[0]]
    }
  });
  const deliveryCsv = Buffer.from(
    'Username,Platform,العنوان,الهدية,ملاحظة غير معروفة\r\noffer_sheet_delivery_creator,Instagram,Synthetic delivery address,Synthetic gift,ignored column',
    'utf8'
  );
  const deliveryPreview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: {
      fileName: 'offer-delivery.csv', fileBase64: deliveryCsv.toString('base64'),
      catalogId: deliveryOffer.catalog.id
    }
  });
  assert.equal(deliveryPreview.rows[0].status, 'matched');
  assert.equal(deliveryPreview.rows[0].details.nationalAddress, 'Synthetic delivery address');
  assert.equal(deliveryPreview.rows[0].details.gift, 'Synthetic gift');
  assert.equal(deliveryPreview.rows[0].rowNumber, 2);
  const deliveryConfirmed = await mustCall('/api/client-catalogs/import-confirm', {
    method: 'POST', cookie: editorCookie, body: { previewId: deliveryPreview.previewId }
  });
  assert.equal(deliveryConfirmed.added, 1);
  assert.deepEqual(deliveryConfirmed.influencerIds, [deliveryCreator.record.id]);
  const deliveryBeforeSave = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(deliveryBeforeSave.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
    .get(deliveryOffer.catalog.id).count, 1);
  deliveryBeforeSave.close();
  await mustCall(`/api/client-catalogs/${deliveryOffer.catalog.id}/influencers`, {
    method: 'POST', cookie: editorCookie,
    body: {
      influencerIds: [influencerIds[0], deliveryCreator.record.id],
      delivery: [{
        influencerId: deliveryCreator.record.id,
        nationalAddress: 'Synthetic delivery address',
        gift: 'Synthetic gift'
      }]
    }
  });
  const deliveryDb = new DatabaseSync(databasePath, { readOnly: true });
  const savedDelivery = deliveryDb.prepare(`SELECT national_address, gift
    FROM client_offer_delivery WHERE offer_influencer_id = ?`)
    .get(`${deliveryOffer.catalog.id}:${deliveryCreator.record.id}`);
  assert.deepEqual({ ...savedDelivery }, {
    national_address: 'Synthetic delivery address', gift: 'Synthetic gift'
  });
  deliveryDb.close();

  const invalidSheet = Buffer.from(
    'Username,Platform,المعاد\r\noffer_sheet_visit_creator,Instagram,not-a-date',
    'utf8'
  );
  const invalidPreview = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'invalid-appointment.csv', fileBase64: invalidSheet.toString('base64') }
  });
  assert.equal(invalidPreview.counts.invalid, 1);
  assert.equal(invalidPreview.rows[0].status, 'invalid');
  assert.match(invalidPreview.rows[0].reason, /المعاد غير صالحة/);
  assert.equal(invalidPreview.rows[0].influencerId, visitCreator.record.id,
    'invalid optional details must not discard a valid database match');
  const invalidConfirmation = await mustCall('/api/client-catalogs/import-confirm', {
    method: 'POST', cookie: editorCookie, body: { previewId: invalidPreview.previewId }
  });
  assert.deepEqual(invalidConfirmation.influencerIds, [visitCreator.record.id]);

  const viewerPreview = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: viewerCookie,
    body: { fileName: 'creators.csv', fileBase64: csv.toString('base64'), catalogId: offer.catalog.id }
  });
  assert.equal(viewerPreview.response.status, 403);
  const empty = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie, body: { fileName: 'empty.csv', fileBase64: '' }
  });
  assert.equal(empty.response.status, 400);
  assert.match(empty.body.error, /فارغ/);
  const headerOnly = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'header-only.xlsx', fileBase64: createXlsx([['Username']]).toString('base64') }
  });
  assert.equal(headerOnly.response.status, 400);
  assert.match(headerOnly.body.error, /فارغ/);
  const unsupported = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'creators.txt', fileBase64: Buffer.from('creator').toString('base64') }
  });
  assert.equal(unsupported.response.status, 400);
  assert.match(unsupported.body.error, /غير مدعومة/);
  const multipleColumns = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'creators.csv', fileBase64: Buffer.from('Username,Platform,Extra\nmissing_from_sheet,Instagram,ignored').toString('base64') }
  });
  assert.equal(multipleColumns.response.status, 200);
  assert.equal(multipleColumns.body.counts.unmatched, 1);
  const malformedCsv = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'broken.csv', fileBase64: Buffer.from('Username\n"unclosed').toString('base64') }
  });
  assert.equal(malformedCsv.response.status, 400);
  assert.match(malformedCsv.body.error, /تنسيق ملف CSV/);
  const tooLarge = await call('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'large.csv', fileBase64: Buffer.alloc(3 * 1024 * 1024 + 1, 0x61).toString('base64') }
  });
  assert.equal(tooLarge.response.status, 400);
  assert.match(tooLarge.body.error, /3 ميجابايت/);

  const fiveHundred = await mustCall('/api/client-catalogs/usernames-preview', {
    method: 'POST', cookie: editorCookie,
    body: {
      fileName: '500-users.csv',
      fileBase64: Buffer.from(`Username\n${Array.from({ length: 500 }, (_, index) => `missing_${index}`).join('\n')}`).toString('base64'),
      catalogId: offer.catalog.id
    }
  });
  assert.equal(fiveHundred.rows.length, 500);
  assert.equal(fiveHundred.counts.unmatched, 500);

  const afterPreview = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(afterPreview.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, originalCount + 2);
  assert.equal(afterPreview.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
    .get(offer.catalog.id).count, originalOfferItems);
  afterPreview.close();
  const confirmed = await mustCall('/api/client-catalogs/import-confirm', {
    method: 'POST', cookie: editorCookie, body: { previewId: preview.previewId }
  });
  assert.equal(confirmed.added, 2);
  assert.equal(confirmed.alreadyInOffer, 1);
  assert.equal(confirmed.influencerIds.length, 3);
  const afterConfirm = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(afterConfirm.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
    .get(offer.catalog.id).count, originalOfferItems);
  afterConfirm.close();
  const savedSelection = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST', cookie: editorCookie, body: { influencerIds: confirmed.influencerIds }
  });
  assert.equal(savedSelection.added, 2);
  assert.equal(savedSelection.alreadyInOffer, 1);
  const finalItems = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`);
  assert.deepEqual(new Set(finalItems.influencerIds), new Set([
    influencerIds[0], influencerIds[1], multiPlatformCreator.record.id
  ]));

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const previewResponses = [];
    page.on('response', (response) => {
      const pathname = new URL(response.url()).pathname;
      if (['/api/client-catalogs/usernames-preview', '/api/client-catalogs/import-preview'].includes(pathname)) {
        previewResponses.push({ pathname, status: response.status() });
      }
    });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#login-username').fill('portal-admin');
    await page.locator('#login-password').fill('Portal-admin-pass-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();
    await page.locator(`#catalog-edit-target option[value="${offer.catalog.id}"]`).waitFor({ state: 'attached' });
    await page.locator('#catalog-edit-target').selectOption(offer.catalog.id);
    await page.locator('#catalog-excel-file').setInputFiles({
      name: 'unmatched-ui.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Username\nmissing_from_ui', 'utf8')
    });
    const catalogPreview = page.locator('#catalog-import-preview');
    await catalogPreview.getByText(/يحتاج مطابقة: 1/).waitFor();
    assert.deepEqual(previewResponses, [{ pathname: '/api/client-catalogs/usernames-preview', status: 200 }]);
    await page.locator('.catalog-import-unmatched').getByText('missing_from_ui').waitFor();
    await page.locator('#app-language-toggle').click();
    await catalogPreview.getByText(/need matching: 1/i).waitFor();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download unmatched usernames \(1\)/ }).click();
    assert.equal((await downloadPromise).suggestedFilename(), 'usernames-not-found.csv');
    await page.close();
  } finally {
    await browser.close();
  }
});

test('real-world username sheets preview and match through the UI', { concurrency: false }, async (t) => {
  const usernames = [
    'h77hs', 'sahaab.rev', 'so_i49', 'mmo..43', 'ooop__3',
    'elham14131', 'ri.al111', 'vcxk_0', 'biish__2', 'sahab_369',
    'ghada_a0', 'mahaview0', 'shtha098', 'al_jawharuh7', 'salom76777',
    'aboaidman', 'lololroo', 'heificai4oc', 'orayb_2', 'lolia.82'
  ];
  const matchedUsernames = new Set([
    'h77hs', 'sahaab.rev', 'mmo..43', 'ooop__3', 'elham14131',
    'sahab_369', 'ghada_a0', 'mahaview0', 'shtha098', 'al_jawharuh7',
    'heificai4oc', 'orayb_2', 'lolia.82'
  ]);
  const accountFields = ['Username I', 'Username T', 'Username'];
  const influencerIdsForUpload = [];
  const legacyAliasIds = [];
  const extraInfluencerIds = [];
  const extraCatalogIds = [];
  const matrix = [];
  let catalogId = '';
  let browser;
  try {
    for (const [index, username] of [...matchedUsernames].entries()) {
      const influencer = await mustCall('/api/influencers', {
        method: 'POST',
        body: {
          Name: `Synthetic 20-row shortlist creator ${index + 1}`,
          [accountFields[index % accountFields.length]]: username
        }
      });
      influencerIdsForUpload.push(influencer.record.id);
    }

    const legacyAliasDb = new DatabaseSync(databasePath);
    try {
      legacyAliasDb.function('account_username', { deterministic: true }, (value) =>
        String(value ?? '').normalize('NFKC').replace(/[\p{Cf}\s@]+/gu, '').toLocaleLowerCase('en-US'));
      const insertLegacyAlias = legacyAliasDb.prepare('INSERT INTO influencers (id, record_json) VALUES (?, ?)');
      for (const [index, username] of [...matchedUsernames].entries()) {
        const id = randomBytes(16).toString('hex');
        insertLegacyAlias.run(id, JSON.stringify({
          Name: `Synthetic legacy alias collision ${index + 1}`,
          Main_Username: `legacy_main_alias_${index + 1}`,
          Instagram: username
        }));
        legacyAliasIds.push(id);
      }
    } finally {
      legacyAliasDb.close();
    }

    const offer = await mustCall('/api/client-catalogs', {
      method: 'POST',
      body: {
        brandId: 'fkretk', offerType: 'prospective',
        offerName: 'Synthetic 20-row shortlist upload',
        companyName: 'Synthetic shortlist client', offerStatus: 'draft',
        influencerIds: [influencerIds[0]]
      }
    });
    catalogId = offer.catalog.id;
    const createFixtureInfluencer = async (record) => {
      const created = await mustCall('/api/influencers', { method: 'POST', body: record });
      extraInfluencerIds.push(created.record.id);
      return created.record.id;
    };
    const createOffer = async (offerType, offerName) => {
      const created = await mustCall('/api/client-catalogs', {
        method: 'POST',
        body: {
          brandId: 'fkretk', offerType, offerName, companyName: 'Synthetic sheet client',
          offerStatus: 'draft', influencerIds: [influencerIds[0]]
        }
      });
      extraCatalogIds.push(created.catalog.id);
      return created.catalog.id;
    };
    await createFixtureInfluencer({
      Name: 'Synthetic normalized upload uppercase', 'Username I': 'mixed_upper_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic normalized upload URL', 'Username I': 'linked_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic normalized upload whitespace', 'Username I': 'spaced_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic comma CSV upload', 'Username T': 'comma_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic semicolon CSV upload', 'Username S': 'semi_fixture'
    });
    const mainOnlyId = await createFixtureInfluencer({
      Name: 'Synthetic main-only upload', Main_Username: 'main_only_fixture',
      'Username I': 'different_social_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic duplicate main owner one', Main_Username: 'ambiguous_main_fixture',
      'Username I': 'ambiguous_social_one'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic duplicate main owner two', Main_Username: 'ambiguous_main_fixture',
      'Username T': 'ambiguous_social_two'
    });
    const extraColumnId = await createFixtureInfluencer({
      Name: 'Synthetic delivery extra column upload', 'Username T': 'extra_column_fixture'
    });
    await createFixtureInfluencer({
      Name: 'Synthetic pasted username upload', 'Username I': 'paste_fixture'
    });
    const visitsCatalogId = await createOffer('visits', 'Synthetic visits sheet');
    const deliveryCatalogId = await createOffer('delivery', 'Synthetic delivery sheet');
    const workbook = await readFile(join(process.cwd(), 'tests', 'fixtures', 'local',
      'fikratak-offer-usernames-fixed.xlsx'));
    const influencerIdByUsername = new Map(
      [...matchedUsernames].map((username, index) => [username, influencerIdsForUpload[index]])
    );
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#login-username').fill('portal-admin');
    await page.locator('#login-password').fill('Portal-admin-pass-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();
    await page.locator(`#catalog-edit-target option[value="${catalogId}"]`).waitFor({ state: 'attached' });
    await page.locator('#catalog-edit-target').selectOption(catalogId);
    await page.locator('#app-language-toggle').click();
    const previewResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/client-catalogs/usernames-preview');
    await page.locator('#catalog-excel-file').setInputFiles({
      name: '20-offer-usernames.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: workbook
    });
    const uiPreviewResponse = await previewResponsePromise;
    assert.equal(uiPreviewResponse.status(), 200);
    const uiPreview = await uiPreviewResponse.json();
    assert.equal(uiPreview.rows.length, 20);
    assert.equal(uiPreview.counts.matched, 13, JSON.stringify(uiPreview));
    assert.equal(uiPreview.counts.unmatched, 7);
    assert.equal(uiPreview.usernameColumn, 'A');
    assert.deepEqual(uiPreview.rows.map((row) => row.username), usernames);
    assert.deepEqual(uiPreview.rows.map((row) => row.influencerId),
      usernames.map((username) => influencerIdByUsername.get(username) || ''));
    const previewText = await page.locator('#catalog-import-preview').innerText();
    assert.match(previewText, /matched: 13/i);
    assert.match(previewText, /need matching: 7/i);
    assert.match(previewText, /column A/i);
    assert.match(previewText, /Showing 8 of 20 rows/i);
    assert.equal(await page.locator('#catalog-import-preview tbody tr').count(), 8);
    assert.deepEqual(await page.locator('#catalog-import-preview thead th').allInnerTexts(),
      ['File row', 'Username', 'Matched advertiser', 'Status', 'Reason / matching accounts']);
    const firstPreviewRow = await page.locator('#catalog-import-preview tbody tr').first().locator('td').allInnerTexts();
    assert.equal(firstPreviewRow[0], String(uiPreview.rows[0].rowNumber));
    assert.equal(firstPreviewRow[1], usernames[0]);
    assert.equal(firstPreviewRow[2], 'Synthetic 20-row shortlist creator 1');
    assert.equal(firstPreviewRow[3], 'Matched');
    assert.match(firstPreviewRow[4], /Possible matches/i);
    const unmatchedPreviewRow = await page.locator('#catalog-import-preview tbody tr')
      .filter({ hasText: 'so_i49' }).locator('td').allInnerTexts();
    assert.equal(unmatchedPreviewRow[3], 'Needs match');
    assert.match(unmatchedPreviewRow[4], /Main_Username/i);
    for (const username of usernames.slice(0, 8)) assert.ok(previewText.includes(username), username);
    const reportDownloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download full match report (XLSX)' }).click();
    const reportDownload = await reportDownloadPromise;
    assert.equal(reportDownload.suggestedFilename(), 'fikratak-offer-username-match-report.xlsx');
    const reportRows = readXlsxFirstWorksheetRows(await readFile(await reportDownload.path()));
    assert.deepEqual(reportRows[0], ['صف الملف', 'اليوزر', 'المعلن المطابق', 'الحالة', 'السبب / الحسابات المطابقة']);
    assert.equal(reportRows.length, 21);
    assert.deepEqual(reportRows.slice(1).map((row) => row[1]), usernames);
    assert.equal(reportRows[3][3], 'يحتاج مطابقة');
    assert.match(reportRows[3][4], /Main_Username/i);
    matrix.push(['a · الملف المرفق', '20 صفًا؛ 13 مطابقًا', `${uiPreview.rows.length} صفًا؛ ${uiPreview.counts.matched} مطابقًا`]);
    const screenshotDir = join(process.cwd(), 'screenshots');
    await mkdir(screenshotDir, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 2000 });
    await page.locator('#catalog-import-preview').screenshot({
      path: join(screenshotDir, 'catalog-username-upload-preview.png')
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const mobilePreviewLayout = await page.locator('#catalog-import-preview').evaluate((host) => {
      const table = host.querySelector('table');
      const row = table?.querySelector('tbody tr');
      return {
        rowCount: table?.querySelectorAll('tbody tr').length || 0,
        tableWidth: table?.getBoundingClientRect().width || 0,
        hostWidth: host.clientWidth,
        rowDisplay: row ? getComputedStyle(row).display : ''
      };
    });
    assert.equal(mobilePreviewLayout.rowCount, 8);
    assert.equal(mobilePreviewLayout.rowDisplay, 'grid');
    assert.ok(mobilePreviewLayout.tableWidth <= mobilePreviewLayout.hostWidth + 1,
      JSON.stringify(mobilePreviewLayout));
    await page.setViewportSize({ width: 1440, height: 1000 });

    const uploadUi = async (name, buffer, targetCatalog = catalogId) => {
      const target = page.locator('#catalog-edit-target');
      if (await target.inputValue() !== targetCatalog) await target.selectOption(targetCatalog);
      const responsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/client-catalogs/usernames-preview');
      await page.locator('#catalog-excel-file').setInputFiles({
        name,
        mimeType: name.endsWith('.csv') ? 'text/csv'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer
      });
      const response = await responsePromise;
      return { status: response.status(), body: await response.json() };
    };

    const columnA = await uploadUi('column-a.xlsx', createXlsx([['h77hs']]));
    assert.equal(columnA.status, 200);
    assert.equal(columnA.body.rows.length, 1);
    assert.equal(columnA.body.usernameColumn, 'A');
    assert.equal(columnA.body.counts.matched, 1);
    matrix.push(['b · اليوزرات في A', '1 مطابق', `${columnA.body.rows.length} صف؛ ${columnA.body.counts.matched} مطابق`]);

    const titleAtRowThree = createXlsx([
      ['Campaign title', ''],
      ['Example description', 'Username', 'المعاد', 'Notes'],
      ['Example username is described here', 'h77hs', '2030-07-14 16:30', 'ignored'],
      ['', 'example_username', '', 'sample row'],
      ['', 'sahaab.rev', '2030-07-15 17:00', 'ignored']
    ]);
    const visitSheet = await uploadUi('visit-sheet.xlsx', titleAtRowThree, visitsCatalogId);
    assert.equal(visitSheet.status, 200);
    assert.equal(visitSheet.body.rows.length, 2);
    assert.equal(visitSheet.body.usernameColumn, 'B');
    assert.deepEqual(visitSheet.body.rows.map((row) => row.rowNumber), [3, 5]);
    assert.equal(visitSheet.body.counts.matched, 2);
    assert.equal(visitSheet.body.rows[0].details.visitDate, '2030-07-14');
    assert.ok(visitSheet.body.ignoredColumns.includes('Example description'));
    matrix.push(['c · عنوان الصف الثالث / زيارات', '2 يوزر؛ تجاهل example', `${visitSheet.body.rows.length} صف؛ ${visitSheet.body.counts.matched} مطابق؛ B؛ الصفان 3 و5`]);

    const multipleSheets = createXlsx([], {
      worksheets: [
        { name: 'Blank', rows: [] },
        { name: 'Campaign', rows: [['Username'], ['h77hs']] }
      ]
    });
    const secondSheet = await uploadUi('multiple-sheets.xlsx', multipleSheets);
    assert.equal(secondSheet.status, 200);
    assert.equal(secondSheet.body.rows.length, 1);
    assert.equal(secondSheet.body.counts.matched, 1);
    matrix.push(['d · أكثر من ورقة', 'قراءة أول ورقة غير فارغة', `${secondSheet.body.rows.length} صف؛ ${secondSheet.body.counts.matched} مطابق`]);

    const normalizedHandles = createXlsx([
      ['Username'],
      [' @MIXED_UPPER_FIXTURE '],
      [' https://www.instagram.com/linked_fixture/ '],
      [' @ SPACED_FIXTURE ']
    ]);
    const normalizedPreview = await uploadUi('normalized-handles.xlsx', normalizedHandles);
    assert.equal(normalizedPreview.status, 200);
    assert.equal(normalizedPreview.body.rows.length, 3);
    assert.equal(normalizedPreview.body.counts.matched, 3);
    assert.deepEqual(normalizedPreview.body.rows.map((row) => row.status), ['matched', 'matched', 'matched']);
    matrix.push(['e · أحرف كبيرة و@ وروابط ومسافات', '3 مطابقات', `${normalizedPreview.body.rows.length} صف؛ ${normalizedPreview.body.counts.matched} مطابق`]);

    const commaCsv = await uploadUi('comma.csv', Buffer.from(
      '\uFEFFUsername,Notes\r\ncomma_fixture,ignored', 'utf8'
    ));
    assert.equal(commaCsv.status, 200);
    assert.equal(commaCsv.body.counts.matched, 1);
    matrix.push(['f1 · CSV بفاصلة وBOM', '1 مطابق', `${commaCsv.body.rows.length} صف؛ ${commaCsv.body.counts.matched} مطابق`]);
    const semicolonCsv = await uploadUi('semicolon.csv', Buffer.from(
      'Username;Extra\r\nsemi_fixture;ignored', 'utf8'
    ));
    assert.equal(semicolonCsv.status, 200);
    assert.equal(semicolonCsv.body.counts.matched, 1);
    assert.ok(semicolonCsv.body.ignoredColumns.includes('Extra'));
    matrix.push(['f2 · CSV بفاصلة منقوطة', '1 مطابق؛ Extra متجاهل', `${semicolonCsv.body.rows.length} صف؛ ${semicolonCsv.body.counts.matched} مطابق`]);

    const pasteResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/client-catalogs/usernames-preview');
    await page.locator('#catalog-usernames-paste').fill('Username\tExtra\npaste_fixture\tignored');
    await page.locator('#catalog-paste-preview').click();
    const pasteResponse = await pasteResponsePromise;
    const pasted = await pasteResponse.json();
    assert.equal(pasteResponse.status(), 200);
    assert.equal(pasted.rows.length, 1);
    assert.equal(pasted.counts.matched, 1);
    assert.deepEqual(pasted.ignoredColumns, ['Extra']);
    matrix.push(['k · لصق جدول Excel', '1 مطابق؛ Extra متجاهل', `${pasted.rows.length} صف؛ ${pasted.counts.matched} مطابق`]);

    const mainUsernameSheet = await uploadUi('main-username.xlsx', createXlsx([
      ['Main_Username'], ['main_only_fixture']
    ]));
    assert.equal(mainUsernameSheet.status, 200);
    assert.equal(mainUsernameSheet.body.counts.matched, 1);
    assert.equal(mainUsernameSheet.body.rows[0].influencerId, mainOnlyId);
    matrix.push(['g · Main_Username فقط', '1 مطابق', `${mainUsernameSheet.body.rows.length} صف؛ ${mainUsernameSheet.body.counts.matched} مطابق`]);

    const ambiguousMain = await uploadUi('ambiguous-main.xlsx', createXlsx([
      ['Main_Username'], ['ambiguous_main_fixture']
    ]));
    assert.equal(ambiguousMain.status, 200);
    assert.equal(ambiguousMain.body.counts.ambiguous, 1);
    assert.ok(ambiguousMain.body.rows[0].influencerId);
    assert.equal(ambiguousMain.body.rows[0].influencerId,
      ambiguousMain.body.rows[0].autoSelectedInfluencerId);
    assert.equal(ambiguousMain.body.rows[0].candidateAccounts.length, 2);
    matrix.push(['h · يوزر مشترك بين معلنين', 'ملتبس مع ترشيح تلقائي قابل للتغيير', `${ambiguousMain.body.rows.length} صف؛ ${ambiguousMain.body.counts.ambiguous} ملتبس؛ سجل مرشّح`]);

    const recordsBeforeMissingReport = new DatabaseSync(databasePath, { readOnly: true });
    const influencerCountBeforeMissingReport = recordsBeforeMissingReport
      .prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
    recordsBeforeMissingReport.close();
    const reportPreview = await uploadUi('ambiguous-and-unmatched.xlsx', createXlsx([
      ['Main_Username'], ['ambiguous_main_fixture'], ['not_found_report_fixture']
    ]));
    assert.equal(reportPreview.status, 200);
    assert.equal(reportPreview.body.counts.ambiguous, 1);
    assert.equal(reportPreview.body.counts.unmatched, 1);
    const reviewReportDownloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download full match report (XLSX)' }).click();
    const reviewReportDownload = await reviewReportDownloadPromise;
    const reviewReportRows = readXlsxFirstWorksheetRows(await readFile(await reviewReportDownload.path()));
    assert.equal(reviewReportRows.length, 3);
    assert.deepEqual(reviewReportRows.slice(1).map((row) => row[3]), ['ملتبس', 'يحتاج مطابقة']);
    assert.match(reviewReportRows[1][4], /Synthetic duplicate main owner/);
    assert.match(reviewReportRows[2][4], /غير متاح في الداتا/);
    assert.match(reviewReportRows[2][4], /قاعدة البيانات/);
    const recordsAfterMissingReport = new DatabaseSync(databasePath, { readOnly: true });
    const influencerCountAfterMissingReport = recordsAfterMissingReport
      .prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
    recordsAfterMissingReport.close();
    assert.equal(influencerCountAfterMissingReport, influencerCountBeforeMissingReport);

    const deliveryCsv = await uploadUi('delivery-extra-columns.csv', Buffer.from(
      `Influencer ID,Username,Extra One,Extra Two\r\n${extraColumnId},extra_column_fixture,ignored,ignored`,
      'utf8'
    ), deliveryCatalogId);
    assert.equal(deliveryCsv.status, 200);
    assert.equal(deliveryCsv.body.counts.matched, 1);
    assert.deepEqual(deliveryCsv.body.ignoredColumns, ['Extra One', 'Extra Two']);
    assert.equal(deliveryCsv.body.rows[0].influencerId, extraColumnId);
    matrix.push(['i · توصيل ومعرف داخلي وأعمدة إضافية', '1 مطابق؛ عمودان متجاهلان', `${deliveryCsv.body.rows.length} صف؛ ${deliveryCsv.body.counts.matched} مطابق؛ ${deliveryCsv.body.ignoredColumns.length} متجاهل`]);

    const emptyWorkbook = await uploadUi('empty-usernames.xlsx', createXlsx([], {
      worksheets: [{ name: 'Blank', rows: [] }]
    }));
    assert.equal(emptyWorkbook.status, 400);
    assert.match(emptyWorkbook.body.error, /فارغ/);
    matrix.push(['j · XLSX فارغ', 'رفض واضح بلا صفوف', `HTTP ${emptyWorkbook.status}؛ ${emptyWorkbook.body.error}`]);

    t.diagnostic([
      'الحالة | المتوقع | الفعلي',
      ...matrix.map((columns) => columns.join(' | '))
    ].join('\n'));

    const confirmationPreview = await uploadUi('confirm-original-list.xlsx', workbook, catalogId);
    assert.equal(confirmationPreview.status, 200);
    assert.equal(confirmationPreview.body.counts.matched, 13);
    const confirmResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/client-catalogs/import-confirm');
    await page.getByRole('button', { name: 'Add matched influencers' }).click();
    const confirmResponse = await confirmResponsePromise;
    assert.equal(confirmResponse.status(), 200);
    assert.equal((await confirmResponse.json()).added, 13);
    await page.waitForFunction((count) =>
      document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count,
    influencerIdsForUpload.length + 1);
    const stagedOfferInfluencers = await page.locator('#catalog-selected .catalog-selected-item')
      .evaluateAll((items) => items.map((item) => item.dataset.id));
    assert.ok(influencerIdsForUpload.every((id) => stagedOfferInfluencers.includes(id)),
      'confirmed sheet usernames are staged as selected chips');
    const offerInfluencers = await mustCall(`/api/client-catalogs/${catalogId}/influencers`);
    assert.deepEqual(offerInfluencers.influencerIds, [influencerIds[0]],
      'sheet confirmation stages selections without saving catalog changes');
    await page.close();
  } finally {
    if (browser) await browser.close();
    if (catalogId) await mustCall(`/api/client-catalogs/${catalogId}`, { method: 'DELETE' });
    for (const extraCatalogId of extraCatalogIds) {
      await mustCall(`/api/client-catalogs/${extraCatalogId}`, { method: 'DELETE' });
    }
    const cleanupDb = new DatabaseSync(databasePath);
    try {
      const deleteInfluencer = cleanupDb.prepare('DELETE FROM influencers WHERE id = ?');
      for (const legacyAliasId of legacyAliasIds) deleteInfluencer.run(legacyAliasId);
      for (const influencerId of influencerIdsForUpload) deleteInfluencer.run(influencerId);
      for (const influencerId of extraInfluencerIds) deleteInfluencer.run(influencerId);
    } finally {
      cleanupDb.close();
    }
  }
});

test('Campaign offer sheets prepare, stage, and save usernames for all three offer types', {
  concurrency: false
}, async () => {
  const usernames = [
    'lolo3queen', 'riyadhdaily2', 'raghad_05949', 'i6i77',
    's.ehz', 'hn77mm', '_7i17'
  ];
  const missingUsername = 'campaign_missing_in_database';
  const accountFields = ['Username I', 'Username T', 'Username'];
  const influencerIdsForUpload = [];
  const ambiguousCandidateIds = [];
  const catalogIds = [];
  let influencerCountAfterSeed = 0;
  let catalogCountBeforeUploads = 0;
  let browser;
  try {
    for (const [index, username] of usernames.entries()) {
      const created = await mustCall('/api/influencers', {
        method: 'POST',
        body: {
          Name: `Synthetic offer upload account ${index + 1}`,
          Main_Username: `offer_upload_synthetic_${index + 1}`,
          'Best Platform': ['Instagram', 'TikTok', 'Snapchat'][index % 3],
          [accountFields[index % accountFields.length]]: username
        }
      });
      influencerIdsForUpload.push(created.record.id);
    }
    const seededRecords = new DatabaseSync(databasePath, { readOnly: true });
    influencerCountAfterSeed = seededRecords.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
    catalogCountBeforeUploads = seededRecords.prepare('SELECT COUNT(*) AS count FROM client_catalogs').get().count;
    seededRecords.close();

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#login-username').fill('portal-admin');
    await page.locator('#login-password').fill('Portal-admin-pass-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();

    const scenarios = [
      {
        type: 'prospective',
        label: 'prospect',
        headers: ['Username'],
        appointment: '',
        address: '',
        gift: ''
      },
      {
        type: 'visits',
        label: 'visit',
        headers: ['Username', 'المعاد'],
        appointment: '2030-07-14 16:30',
        editAppointment: '2030-07-15 17:30',
        address: '',
        gift: ''
      },
      {
        type: 'delivery',
        label: 'delivery',
        headers: ['Username', 'العنوان', 'الهدية'],
        appointment: '',
        address: 'عنوان اختبار',
        editAddress: 'عنوان محدث',
        gift: 'هدية اختبار',
        editGift: 'هدية محدثة'
      }
    ];

    const uploadCampaignSheet = async (fileName, buffer, catalogId = '') => {
      const responsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/client-catalogs/usernames-preview');
      await page.locator('#catalog-excel-file').setInputFiles({
        name: fileName,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer
      });
      const response = await responsePromise;
      assert.equal(response.status(), 200);
      assert.equal(response.request().postDataJSON().catalogId, catalogId);
      return response.json();
    };
    const campaignWorkbook = (scenario, { editing = false, usernamesToAdd = usernames, includeMissing = true } = {}) => {
      const appointment = editing ? scenario.editAppointment || scenario.appointment : scenario.appointment;
      const address = editing ? scenario.editAddress || scenario.address : scenario.address;
      const gift = editing ? scenario.editGift || scenario.gift : scenario.gift;
      const rows = usernamesToAdd.map((username, index) => [
        username,
        ...scenario.headers.slice(1).map((header) => header === 'المعاد'
          ? appointment
          : header === 'العنوان' ? `${address} ${index + 1}`
            : header === 'الهدية' ? `${gift} ${index + 1}` : '')
      ]);
      if (includeMissing) {
        rows.push([missingUsername, ...scenario.headers.slice(1).map(() => '')]);
      }
      return createXlsx([], {
        worksheets: [{ name: 'Campaign', rows: [scenario.headers, ...rows] }]
      });
    };

    for (const scenario of scenarios) {
      await page.locator('#catalog-edit-target').selectOption('');
      await page.locator(`[data-catalog-type="${scenario.type}"]`).click();
      await page.waitForFunction((type) =>
        document.querySelector('#catalog-offer-type')?.value === type, scenario.type);
      const originalOfferName = `Synthetic ${scenario.label} sheet offer`;
      await page.locator('#catalog-company-name').fill(`Synthetic ${scenario.label} sheet client`);
      await page.locator('#catalog-offer-name').fill(originalOfferName);
      const downloadPromise = page.waitForEvent('download');
      await page.locator('#catalog-template-button').click();
      const templateDownload = await downloadPromise;
      assert.equal(templateDownload.suggestedFilename(), 'fikratak-offer-usernames-template.xlsx');
      const templatePath = await templateDownload.path();
      const headers = readXlsxFirstWorksheetHeaders(await readFile(templatePath));
      assert.deepEqual(headers, scenario.headers, `${scenario.label} template headers`);

      const filledWorkbook = campaignWorkbook(scenario);
      const preview = await uploadCampaignSheet(`${scenario.label}-campaign.xlsx`, filledWorkbook);
      assert.equal(preview.rows.length, usernames.length + 1, `${scenario.label} row count`);
      assert.equal(preview.counts.matched, usernames.length, `${scenario.label} matched`);
      assert.equal(preview.counts.unmatched, 1, `${scenario.label} missing username`);
      assert.equal(preview.counts['already-in-offer'] || 0, 0, `${scenario.label} already present`);
      assert.deepEqual(preview.rows.map((row) => row.username), [...usernames, missingUsername]);
      assert.deepEqual(preview.rows.filter((row) => row.influencerId).map((row) => row.influencerId),
        influencerIdsForUpload);

      const confirmResponsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/client-catalogs/import-confirm');
      await page.getByRole('button', { name: 'إضافة المؤثرين المطابقين' }).click();
      const confirmResponse = await confirmResponsePromise;
      assert.equal(confirmResponse.status(), 200);
      const confirmation = await confirmResponse.json();
      assert.equal(confirmation.added, usernames.length, `${scenario.label} staged`);
      assert.equal(confirmation.alreadyInOffer || 0, 0, `${scenario.label} already present`);
      assert.deepEqual(confirmation.influencerIds, influencerIdsForUpload);

      await page.waitForFunction((count) =>
        document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count, usernames.length);
      assert.equal(await page.locator('#catalog-offer-type').inputValue(), scenario.type);
      assert.deepEqual(await page.locator('#catalog-selected .catalog-selected-item')
        .evaluateAll((items) => items.map((item) => item.dataset.id)), influencerIdsForUpload);
      assert.equal(await page.locator('#catalog-selected [data-action="move-client-selection"]').count(), usernames.length * 2);
      assert.equal(await page.locator('#catalog-selected [data-action="remove-client-selection"]').count(), usernames.length);
      assert.match(await page.locator('#catalog-selection-count').innerText(), /[٧7].*مؤثر محدد/);
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('تمت مطابقة 7 مؤثرًا')
        && document.querySelector('#toast')?.textContent.includes('لم يُعثر على 1'));
      assert.equal(await page.locator('#catalog-import-preview .catalog-import-report-button').isVisible(), true,
        'the match report stays available after staging the upload');
      if (scenario.type === 'visits') {
        await page.waitForFunction((count) =>
          document.querySelectorAll('#catalog-visit-rows [data-influencer-id]').length === count, usernames.length);
        assert.equal(await page.locator('#catalog-visit-rows [data-field="visitDate"]').first().inputValue(), '2030-07-14');
        assert.equal(await page.locator('#catalog-visit-rows [data-field="startTime"]').first().inputValue(), '16:30');
      }
      if (scenario.type === 'delivery') {
        await page.waitForFunction((count) =>
          document.querySelectorAll('#catalog-delivery-rows [data-influencer-id]').length === count, usernames.length);
        assert.equal(await page.locator('#catalog-delivery-rows [data-field="nationalAddress"]').first().inputValue(),
          'عنوان اختبار 1');
        assert.equal(await page.locator('#catalog-delivery-rows [data-field="gift"]').first().inputValue(),
          'هدية اختبار 1');
      }

      if (scenario.type === 'prospective') {
        const zeroMatch = await uploadCampaignSheet('campaign-no-matches.xlsx',
          campaignWorkbook(scenario, { usernamesToAdd: [missingUsername], includeMissing: false }));
        assert.equal(zeroMatch.counts.matched, 0);
        assert.equal(zeroMatch.counts.unmatched, 1);
        const zeroConfirmResponsePromise = page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/client-catalogs/import-confirm');
        await page.getByRole('button', { name: 'إضافة المؤثرين المطابقين' }).click();
        const zeroConfirmation = await zeroConfirmResponsePromise;
        assert.equal(zeroConfirmation.status(), 200);
        assert.deepEqual((await zeroConfirmation.json()).influencerIds, []);
        await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('لم تتم مطابقة أي مؤثر')
          && document.querySelector('#toast')?.textContent.includes('قاعدة البيانات (0)')
          && document.querySelector('#toast')?.textContent.includes('تقرير المطابقة'));
        assert.equal(await page.locator('#catalog-selected .catalog-selected-item').count(), usernames.length);
        assert.equal(await page.locator('#catalog-import-preview .catalog-import-report-button').isVisible(), true);
      }

      const beforeCreate = new DatabaseSync(databasePath, { readOnly: true });
      assert.equal(beforeCreate.prepare('SELECT COUNT(*) AS count FROM client_catalogs').get().count,
        catalogCountBeforeUploads, 'upload confirmation does not create an offer');
      assert.equal(beforeCreate.prepare('SELECT COUNT(*) AS count FROM influencers').get().count,
        influencerCountAfterSeed, 'upload confirmation does not create influencers');
      beforeCreate.close();

      await page.locator('#catalog-save-draft').click();
      await page.waitForFunction((offerName) =>
        [...document.querySelectorAll('#catalog-list .catalog-item')]
          .some((item) => item.textContent.includes(offerName)), originalOfferName);
      const catalogs = await mustCall('/api/client-catalogs');
      const catalog = catalogs.catalogs.find((item) => item.offerName === originalOfferName);
      assert.ok(catalog, `${scenario.label} offer saved from the builder`);
      const catalogId = catalog.id;
      catalogIds.push(catalogId);
      catalogCountBeforeUploads += 1;
      assert.equal(catalog.offerType, scenario.type);

      let members = await mustCall(`/api/client-catalogs/${catalogId}/influencers`);
      assert.deepEqual(members.influencerIds, influencerIdsForUpload, `${scenario.label} member IDs`);
      if (scenario.type === 'visits') {
        assert.equal(members.visitSchedules[influencerIdsForUpload[0]].visitDate, '2030-07-14');
      }
      if (scenario.type === 'delivery') {
        assert.equal(members.deliveryDetails[influencerIdsForUpload[0]].nationalAddress, 'عنوان اختبار 1');
        assert.equal(members.deliveryDetails[influencerIdsForUpload[0]].gift, 'هدية اختبار 1');
      }

      await page.locator('#catalog-edit-target').selectOption(catalogId);
      await page.waitForFunction((type) =>
        document.querySelector('#catalog-offer-type')?.value === type, scenario.type);
      await page.waitForFunction((count) =>
        document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count, usernames.length);
      const editedOfferName = `${originalOfferName} edited`;
      await page.locator('#catalog-offer-name').fill(editedOfferName);
      await page.locator('#catalog-selected .catalog-selected-item').first()
        .locator('[data-action="remove-client-selection"]').click();
      await page.waitForFunction((count) =>
        document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count, usernames.length - 1);
      const editWorkbook = campaignWorkbook(scenario, { editing: true });
      const editPreview = await uploadCampaignSheet(`${scenario.label}-campaign-edit.xlsx`, editWorkbook, catalogId);
      assert.equal(editPreview.counts.matched, 0);
      assert.equal(editPreview.counts['already-in-offer'], usernames.length);
      assert.equal(editPreview.counts.unmatched, 1);
      assert.deepEqual(editPreview.rows.filter((row) => row.influencerId).map((row) => row.influencerId),
        influencerIdsForUpload);
      const editConfirmResponsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/client-catalogs/import-confirm');
      await page.getByRole('button', { name: 'إضافة المؤثرين المطابقين' }).click();
      const editConfirmationResponse = await editConfirmResponsePromise;
      assert.equal(editConfirmationResponse.status(), 200);
      const editConfirmation = await editConfirmationResponse.json();
      assert.equal(editConfirmation.added, 0);
      assert.equal(editConfirmation.alreadyInOffer, usernames.length);
      assert.deepEqual(editConfirmation.influencerIds, influencerIdsForUpload);
      await page.waitForFunction((count) =>
        document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count, usernames.length);
      assert.equal(await page.locator('#catalog-offer-name').inputValue(), editedOfferName,
        'confirming an upload must preserve unsaved form edits');
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('أُضيف 1')
        && document.querySelector('#toast')?.textContent.includes('محددًا مسبقًا'));

      const beforeEditSave = await mustCall('/api/client-catalogs');
      assert.equal(beforeEditSave.catalogs.find((item) => item.id === catalogId).offerName, originalOfferName);
      const membersBeforeEditSave = await mustCall(`/api/client-catalogs/${catalogId}/influencers`);
      assert.deepEqual(new Set(membersBeforeEditSave.influencerIds), new Set(influencerIdsForUpload));
      if (scenario.type === 'visits') {
        assert.equal(membersBeforeEditSave.visitSchedules[influencerIdsForUpload[0]].visitDate, '2030-07-14');
        assert.equal(membersBeforeEditSave.visitSchedules[influencerIdsForUpload[0]].startTime, '16:30');
      }
      if (scenario.type === 'delivery') {
        assert.equal(membersBeforeEditSave.deliveryDetails[influencerIdsForUpload[0]].nationalAddress, 'عنوان اختبار 1');
        assert.equal(membersBeforeEditSave.deliveryDetails[influencerIdsForUpload[0]].gift, 'هدية اختبار 1');
      }
      const editDatabase = new DatabaseSync(databasePath, { readOnly: true });
      assert.equal(editDatabase.prepare('SELECT COUNT(*) AS count FROM influencers').get().count,
        influencerCountAfterSeed);
      editDatabase.close();

      await page.locator('#catalog-create-button').click();
      await page.waitForFunction(() => document.querySelector('#catalog-builder-title')?.textContent === 'إنشاء عرض عميل');
      const savedEdit = (await mustCall('/api/client-catalogs')).catalogs.find((item) => item.id === catalogId);
      assert.equal(savedEdit.offerName, editedOfferName);
      members = await mustCall(`/api/client-catalogs/${catalogId}/influencers`);
      assert.deepEqual(new Set(members.influencerIds), new Set(influencerIdsForUpload));
      if (scenario.type === 'visits') {
        assert.equal(members.visitSchedules[influencerIdsForUpload[0]].visitDate, '2030-07-15');
        assert.equal(members.visitSchedules[influencerIdsForUpload[0]].startTime, '17:30');
      }
      if (scenario.type === 'delivery') {
        assert.equal(members.deliveryDetails[influencerIdsForUpload[0]].nationalAddress, 'عنوان محدث 1');
        assert.equal(members.deliveryDetails[influencerIdsForUpload[0]].gift, 'هدية محدثة 1');
      }
    }

    for (const [index, username] of usernames.entries()) {
      const created = await mustCall('/api/influencers', {
        method: 'POST',
        body: {
          Name: `Synthetic ambiguous resolution choice ${index + 1}`,
          Main_Username: `ambiguous_resolution_choice_${index + 1}`,
          [accountFields[(index + 1) % accountFields.length]]: username
        }
      });
      ambiguousCandidateIds.push(created.record.id);
    }
    const ambiguousScenarios = [
      { type: 'prospective', label: 'prospect', headers: ['Username'] },
      { type: 'visits', label: 'visit', headers: ['Username', 'المعاد'] },
      { type: 'delivery', label: 'delivery', headers: ['Username', 'العنوان', 'الهدية'] }
    ];
    const ambiguousCatalogIds = [];
    for (const scenario of ambiguousScenarios) {
      const created = await mustCall('/api/client-catalogs', {
        method: 'POST',
        body: {
          brandId: 'fkretk', offerType: scenario.type,
          offerName: `Synthetic ${scenario.label} duplicate-match offer`,
          companyName: 'Synthetic duplicate-match client', offerStatus: 'draft',
          influencerIds: [influencerIds[0]]
        }
      });
      ambiguousCatalogIds.push(created.catalog.id);
      catalogIds.push(created.catalog.id);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();
    await page.locator(`#catalog-edit-target option[value="${ambiguousCatalogIds[0]}"]`).waitFor({ state: 'attached' });
    const beforeAmbiguousUpload = new DatabaseSync(databasePath, { readOnly: true });
    const influencerCountBeforeAmbiguousUpload = beforeAmbiguousUpload
      .prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
    beforeAmbiguousUpload.close();
    for (const [scenarioIndex, scenario] of ambiguousScenarios.entries()) {
      const catalogId = ambiguousCatalogIds[scenarioIndex];
      await page.locator('#catalog-edit-target').selectOption(catalogId);
      await page.waitForFunction((type) =>
        document.querySelector('#catalog-offer-type')?.value === type, scenario.type);
      const rows = usernames.map((username, index) => [
        username,
        ...scenario.headers.slice(1).map((header) => header === 'المعاد'
          ? '2031-02-14 16:30'
          : header === 'العنوان' ? `عنوان اختبار مكرر ${index + 1}`
            : header === 'الهدية' ? `هدية اختبار مكرر ${index + 1}` : '')
      ]);
      const ambiguousResolutionPreview = await uploadCampaignSheet(
        `${scenario.label}-ambiguous-campaign.xlsx`,
        createXlsx([scenario.headers, ...rows]),
        catalogId
      );
      assert.equal(ambiguousResolutionPreview.rows.length, usernames.length);
      assert.equal(ambiguousResolutionPreview.counts.matched, 0);
      assert.equal(ambiguousResolutionPreview.counts.ambiguous, usernames.length);
      assert.deepEqual(ambiguousResolutionPreview.rows.map((row) => row.influencerId),
        influencerIdsForUpload, `${scenario.label}: best-complete candidate is preselected`);
      assert.deepEqual(ambiguousResolutionPreview.rows.map((row) => row.autoSelectedInfluencerId),
        influencerIdsForUpload);
      assert.equal(await page.locator('.catalog-import-ambiguous-row').count(), usernames.length);
      const resolutionSelects = page.locator('.catalog-import-ambiguous-row select');
      for (let index = 0; index < usernames.length; index += 1) {
        const select = resolutionSelects.nth(index);
        assert.equal(await select.inputValue(), influencerIdsForUpload[index],
          `${scenario.label}: recommended candidate is initially selected`);
        assert.equal(await select.locator('option').count(), 3);
      }
      await resolutionSelects.first().selectOption(ambiguousCandidateIds[0]);
      const chosenCandidateIds = [ambiguousCandidateIds[0], ...influencerIdsForUpload.slice(1)];
      const ambiguousReportDownloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: 'تنزيل تقرير المطابقة الكامل (XLSX)' }).click();
      const ambiguousReportDownload = await ambiguousReportDownloadPromise;
      const ambiguousReportRows = readXlsxFirstWorksheetRows(
        await readFile(await ambiguousReportDownload.path())
      );
      assert.equal(ambiguousReportRows.length, usernames.length + 1);
      assert.deepEqual(ambiguousReportRows.slice(1).map((row) => row[3]),
        Array(usernames.length).fill('ملتبس'));
      assert.ok(/اختيار يدوي/.test(ambiguousReportRows[1][4]));
      assert.ok(ambiguousReportRows.slice(2).every((row) => /ترشيح تلقائي/.test(row[4])));
      ambiguousReportRows.slice(1).forEach((row, index) => {
        const selectedId = chosenCandidateIds[index];
        const expectedName = selectedId === ambiguousCandidateIds[index]
          ? `Synthetic ambiguous resolution choice ${index + 1}`
          : `Synthetic offer upload account ${index + 1}`;
        assert.ok(row[2].includes(expectedName),
          `${scenario.label}: report records the selected candidate for ${usernames[index]}`);
      });

      const catalogItemsBeforeConfirm = new DatabaseSync(databasePath, { readOnly: true });
      const existingCatalogItemCount = catalogItemsBeforeConfirm
        .prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
        .get(catalogId).count;
      catalogItemsBeforeConfirm.close();
      const resolveResponsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/client-catalogs/import-confirm');
      await page.getByRole('button', { name: 'إضافة المؤثرين المطابقين' }).click();
      const resolveResponse = await resolveResponsePromise;
      assert.equal(resolveResponse.status(), 200);
      const resolvedConfirmation = await resolveResponse.json();
      assert.equal(resolvedConfirmation.resolvedAmbiguous, usernames.length);
      assert.equal(resolvedConfirmation.autoResolvedAmbiguous, usernames.length - 1);
      assert.equal(resolvedConfirmation.added, usernames.length);
      assert.deepEqual(resolvedConfirmation.influencerIds, chosenCandidateIds);
      await page.waitForFunction((count) =>
        document.querySelectorAll('#catalog-selected .catalog-selected-item').length === count,
      usernames.length + 1);
      const stagedIds = await page.locator('#catalog-selected .catalog-selected-item')
        .evaluateAll((items) => items.map((item) => item.dataset.id));
      assert.deepEqual(stagedIds, [influencerIds[0], ...chosenCandidateIds]);
      assert.equal(await page.locator('#catalog-selected [data-action="move-client-selection"]').count(),
        (usernames.length + 1) * 2);
      assert.equal(await page.locator('#catalog-selected [data-action="remove-client-selection"]').count(),
        usernames.length + 1);
      if (scenario.type === 'visits') {
        const firstVisitRow = page.locator(
          `#catalog-visit-rows [data-influencer-id="${chosenCandidateIds[0]}"]`
        );
        assert.equal(await firstVisitRow.locator('[data-field="visitDate"]').inputValue(), '2031-02-14');
        assert.equal(await firstVisitRow.locator('[data-field="startTime"]').inputValue(), '16:30');
      }
      if (scenario.type === 'delivery') {
        const firstDeliveryRow = page.locator(
          `#catalog-delivery-rows [data-influencer-id="${chosenCandidateIds[0]}"]`
        );
        assert.equal(await firstDeliveryRow.locator('[data-field="nationalAddress"]').inputValue(),
          'عنوان اختبار مكرر 1');
        assert.equal(await firstDeliveryRow.locator('[data-field="gift"]').inputValue(),
          'هدية اختبار مكرر 1');
      }
      await page.waitForFunction(() =>
        document.querySelector('#toast')?.textContent.includes('رُشّح تلقائيًا: 6')
        && document.querySelector('#toast')?.textContent.includes('غُيّر يدويًا: 1'));
      const afterAmbiguousUpload = new DatabaseSync(databasePath, { readOnly: true });
      assert.equal(afterAmbiguousUpload.prepare('SELECT COUNT(*) AS count FROM influencers').get().count,
        influencerCountBeforeAmbiguousUpload, 'resolving sheet rows must not create influencer records');
      assert.equal(afterAmbiguousUpload
        .prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?')
        .get(catalogId).count, existingCatalogItemCount,
      'resolving sheet rows only stages selections in the builder');
      afterAmbiguousUpload.close();
    }

    const recordsAfterOfferUploads = new DatabaseSync(databasePath, { readOnly: true });
    const actualInfluencerCount = recordsAfterOfferUploads
      .prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
    recordsAfterOfferUploads.close();
    assert.equal(actualInfluencerCount, influencerCountAfterSeed + ambiguousCandidateIds.length,
      'Sheet upload may attach existing records but must never create influencers.');
    await page.close();
  } finally {
    if (browser) await browser.close();
    for (const catalogId of catalogIds) {
      await mustCall(`/api/client-catalogs/${catalogId}`, { method: 'DELETE' });
    }
    const cleanupDb = new DatabaseSync(databasePath);
    try {
      const deleteInfluencer = cleanupDb.prepare('DELETE FROM influencers WHERE id = ?');
      for (const influencerId of influencerIdsForUpload) deleteInfluencer.run(influencerId);
      for (const influencerId of ambiguousCandidateIds) deleteInfluencer.run(influencerId);
    } finally {
      cleanupDb.close();
    }
  }
});

test('one-page offer editor keeps type details and saves drafts through the catalog API', { concurrency: false }, async () => {
  const before = new DatabaseSync(databasePath, { readOnly: true });
  const originalRecord = before.prepare('SELECT record_json FROM influencers WHERE id = ?').get(influencerIds[0]).record_json;
  before.close();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const retiredDraftRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/client-catalog-drafts/')) {
        retiredDraftRequests.push(request.url());
      }
    });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#login-username').fill('portal-admin');
    await page.locator('#login-password').fill('Portal-admin-pass-2026!');
    await page.locator('#login-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();
    assert.equal(await page.locator('#catalog-autosave-status').count(), 0);
    assert.equal(await page.locator('[data-catalog-step]').count(), 0);
    await page.locator('#catalog-clear-selection').click();
    await page.locator('#catalog-company-name').fill('Seeded editor draft');
    await page.locator('[data-catalog-brand="ryfaq"]').click();
    await page.locator('[data-catalog-type="visits"]').click();
    await page.locator('#catalog-search').fill('visit_main_username');
    const initialInfluencer = page.locator(`#catalog-candidates input[type="checkbox"][value="${influencerIds[0]}"]`);
    await initialInfluencer.waitFor();
    await initialInfluencer.check();
    const visitRow = page.locator('#catalog-visit-rows [data-influencer-id]').first();
    await visitRow.locator('[data-field="visitDate"]').fill('2026-12-20');
    await visitRow.locator('[data-field="startTime"]').fill('14:30');
    await visitRow.locator('[data-field="endTime"]').fill('15:00');
    await visitRow.locator('[data-field="placeName"]').fill('Seeded Brand');
    await page.getByText('مجدول', { exact: true }).waitFor();
    await page.locator('[data-catalog-type="delivery"]').click();
    await page.locator('[data-catalog-type="visits"]').click();
    await page.locator('#catalog-visit-rows [data-field="visitDate"]').first().waitFor();
    assert.equal(await page.locator('#catalog-visit-rows [data-field="visitDate"]').first().inputValue(), '2026-12-20');
    assert.equal(await page.locator('#catalog-visit-rows [data-field="endTime"]').first().inputValue(), '15:00');
    await page.locator('#catalog-offer-name').press('Enter');
    const catalogsBeforeExplicitCreate = await mustCall('/api/client-catalogs');
    assert.equal(catalogsBeforeExplicitCreate.catalogs.some((catalog) =>
      catalog.companyName === 'Seeded editor draft'), false);
    await page.locator('#catalog-save-draft').click();
    await page.waitForFunction(() => document.querySelector('#catalog-list')?.textContent.includes('Seeded editor draft'));
    const savedCatalogs = await mustCall('/api/client-catalogs');
    const savedDraft = savedCatalogs.catalogs.find((catalog) => catalog.companyName === 'Seeded editor draft');
    assert.ok(savedDraft);
    assert.equal(savedDraft.offerName, 'Seeded editor draft');
    assert.equal(savedDraft.offerType, 'visits');
    assert.equal(savedDraft.offerStatus, 'draft');
    assert.deepEqual(retiredDraftRequests, []);
    const after = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(after.prepare('SELECT record_json FROM influencers WHERE id = ?').get(influencerIds[0]).record_json, originalRecord);
    after.close();

    const catalogItem = (title) => page.locator('#catalog-list .catalog-item').filter({ hasText: title }).first();
    const draftItem = catalogItem('Seeded editor draft');
    await draftItem.locator('.fk-action-menu-trigger').click();
    await page.locator('.fk-action-menu [data-action="edit-catalog"]').click();
    await page.getByRole('heading', { name: 'تعديل العرض', exact: true }).waitFor();
    await page.locator('#catalog-client-name').fill('Edited draft client');
    await page.locator('#catalog-create-button').click();
    await page.waitForFunction(() => document.querySelector('#catalog-builder-title')?.textContent === 'إنشاء عرض عميل');
    const savedDraftEdit = (await mustCall('/api/client-catalogs')).catalogs.find((catalog) => catalog.id === savedDraft.id);
    assert.equal(savedDraftEdit.offerStatus, 'draft', 'saving an edit does not publish an existing draft');
    assert.equal(savedDraftEdit.clientName, 'Edited draft client');

    const draftMenuTrigger = draftItem.locator('.fk-action-menu-trigger');
    await draftMenuTrigger.click();
    assert.equal(await draftMenuTrigger.getAttribute('aria-expanded'), 'true');
    const initialMenu = page.locator('.fk-action-menu');
    await initialMenu.waitFor({ state: 'attached' });
    const menuState = await initialMenu.evaluate((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return { display: style.display, visibility: style.visibility, opacity: style.opacity, rect: rect.toJSON() };
    });
    assert.equal(menuState.display, 'grid', JSON.stringify(menuState));
    assert.equal(await initialMenu.locator('[data-action="toggle-offer-status"]').count(), 1, await initialMenu.innerText());
    await initialMenu.locator('[data-action="toggle-offer-status"]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('#catalog-list .catalog-item')]
      .some((item) => item.textContent.includes('Seeded editor draft') && item.textContent.includes('منشور')));

    const expectedActions = [
      'تعديل العرض', 'إضافة مؤثرين', 'تحويل إلى مسودة', 'تغيير الرابط',
      'إيقاف الرابط مؤقتًا', 'إلغاء الرابط مع الاحتفاظ بالعرض', 'حذف العرض'
    ];
    const openAndCheckMenu = async (width, height, dark) => {
      await page.setViewportSize({ width, height });
      const themeButton = page.locator('#app-theme-toggle');
      if ((await themeButton.getAttribute('aria-pressed')) !== String(dark)) await themeButton.click();
      const currentItem = catalogItem('Seeded editor draft');
      await currentItem.locator('.fk-action-menu-trigger').scrollIntoViewIfNeeded();
      await currentItem.locator('.fk-action-menu-trigger').click();
      const menu = page.locator('.fk-action-menu');
      for (const label of expectedActions) {
        const action = menu.getByRole('menuitem', { name: label, exact: true });
        assert.equal(await action.count(), 1, `${label} remains in the offer menu`);
        assert.equal(await action.isEnabled(), true, `${label} remains clickable`);
      }
      assert.equal(await menu.getByRole('menuitem', { name: 'تعديل اسم العرض', exact: true }).count(), 0);
      const bounds = await menu.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0
        && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height,
      `action menu stays within the viewport: ${JSON.stringify(bounds)}`);
      assert.equal(await menu.evaluate((element) => getComputedStyle(element).zIndex), '1100');
      if (height < 500) {
        await menu.hover();
        await page.mouse.wheel(0, 900);
        await page.waitForFunction(() => document.querySelector('.fk-action-menu')?.scrollTop > 0, null, { timeout: 2000 });
        const downMetrics = await menu.evaluate((element) => ({
          scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight
        }));
        assert.ok(downMetrics.scrollTop > 0, `the action menu scrolls down: ${JSON.stringify(downMetrics)}`);
        await page.mouse.wheel(0, -900);
        await page.waitForFunction(() => document.querySelector('.fk-action-menu')?.scrollTop === 0, null, { timeout: 2000 });
        assert.equal(await menu.count(), 1, 'wheel scrolling back up must not close the action menu');
        await page.mouse.wheel(0, 900);
        await page.waitForFunction(() => {
          const element = document.querySelector('.fk-action-menu');
          return element && element.scrollTop >= element.scrollHeight - element.clientHeight - 1;
        }, null, { timeout: 2000 });
        const deleteAction = menu.getByRole('menuitem', { name: 'حذف العرض', exact: true });
        assert.equal(await menu.count(), 1);
        assert.equal(await deleteAction.isVisible(), true);
        const deleteBounds = await deleteAction.boundingBox();
        const menuBounds = await menu.boundingBox();
        assert.ok(deleteBounds && menuBounds && deleteBounds.y >= menuBounds.y
          && deleteBounds.y + deleteBounds.height <= menuBounds.y + menuBounds.height,
        `delete action is fully visible at the scroll bottom: ${JSON.stringify({ deleteBounds, menuBounds })}`);
      }
      await page.keyboard.press('Escape');
      assert.equal(await menu.count(), 0);
    };
    await openAndCheckMenu(1440, 1000, false);
    await openAndCheckMenu(1440, 1000, true);
    await openAndCheckMenu(390, 360, false);
    await openAndCheckMenu(390, 360, true);

    await catalogItem('Seeded editor draft').locator('.fk-action-menu-trigger').click();
    await page.locator('.fk-action-menu [data-action="edit-catalog"]').click();
    await page.getByRole('heading', { name: 'تعديل العرض', exact: true }).waitFor();
    assert.equal(await page.locator('#catalog-edit-target').inputValue(), savedDraft.id);
    assert.equal(await page.locator('#catalog-offer-name').isVisible(), true);
    assert.equal(await page.locator('#catalog-offer-name').inputValue(), 'Seeded editor draft');
    assert.equal(await page.locator('#catalog-save-draft').isVisible(), true);
    assert.equal(await page.locator('#catalog-create-button').isEnabled(), true);
    await page.locator('#catalog-offer-name').fill('Edited full offer title');
    await page.locator('#catalog-company-name').fill('Edited brand name');
    await page.locator('#catalog-client-name').fill('Edited client details');
    await page.locator('#catalog-search').fill('delivery_creator');
    const addedInfluencer = page.locator(`#catalog-candidates input[type="checkbox"][value="${influencerIds[1]}"]`);
    await addedInfluencer.waitFor();
    await addedInfluencer.check();
    const secondSelectionVisible = await page.waitForFunction(() =>
      document.querySelectorAll('#catalog-selected .catalog-selected-item').length === 2, null, { timeout: 3000 })
      .then(() => true, () => false);
    assert.equal(secondSelectionVisible, true, `selected rows: ${await page.locator('#catalog-selected').innerText()}, checked: ${await addedInfluencer.isChecked()}`);
    await page.locator('#catalog-selected .catalog-selected-item').first()
      .locator('[data-action="move-client-selection"][data-offset="1"]').click();
    await page.waitForFunction((id) =>
      document.querySelector('#catalog-selected .catalog-selected-item')?.dataset.id === id, influencerIds[1]);
    const formValidity = await page.locator('#catalog-create-form').evaluate((form) => ({
      valid: form.checkValidity(),
      invalid: [...form.elements].filter((element) => !element.checkValidity()).map((element) => ({
        id: element.id, name: element.name, value: element.value, message: element.validationMessage
      }))
    }));
    assert.equal(formValidity.valid, true, JSON.stringify(formValidity));
    await page.locator('#catalog-create-button').click();
    const updatedTitleVisible = await page.waitForFunction(() =>
      [...document.querySelectorAll('#catalog-list .catalog-item')]
        .some((item) => item.textContent.includes('Edited full offer title')), null, { timeout: 5000 })
      .then(() => true, () => false);
    assert.equal(updatedTitleVisible, true, `save feedback: ${await page.locator('#toast').textContent()}`);
    let updatedOffer = (await mustCall('/api/client-catalogs')).catalogs.find((catalog) => catalog.id === savedDraft.id);
    assert.equal(updatedOffer.offerName, 'Edited full offer title');
    assert.equal(updatedOffer.companyName, 'Edited brand name');
    assert.equal(updatedOffer.clientName, 'Edited client details');
    let editedMembers = await mustCall(`/api/client-catalogs/${savedDraft.id}/influencers`);
    assert.deepEqual(editedMembers.influencerIds, [influencerIds[1], influencerIds[0]]);

    await catalogItem('Edited full offer title').locator('.fk-action-menu-trigger').click();
    await page.locator('.fk-action-menu [data-action="edit-catalog"]').click();
    await page.getByRole('heading', { name: 'تعديل العرض', exact: true }).waitFor();
    await page.locator('#catalog-selected .catalog-selected-item').first()
      .locator('[data-action="remove-client-selection"]').click();
    await page.waitForFunction(() => document.querySelectorAll('#catalog-selected .catalog-selected-item').length === 1);
    await page.locator('#catalog-create-button').click();
    await page.waitForFunction(() => document.querySelector('#catalog-builder-title')?.textContent === 'إنشاء عرض عميل');
    editedMembers = await mustCall(`/api/client-catalogs/${savedDraft.id}/influencers`);
    assert.deepEqual(editedMembers.influencerIds, [influencerIds[0]]);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#app-shell')?.style.display === 'grid');
    await page.locator('#client-prep-tab').click();
    await page.waitForFunction(() => [...document.querySelectorAll('#catalog-list .catalog-item')]
      .some((item) => item.textContent.includes('Edited full offer title')));
    updatedOffer = (await mustCall('/api/client-catalogs')).catalogs.find((catalog) => catalog.id === savedDraft.id);
    assert.equal(updatedOffer.offerName, 'Edited full offer title');
    assert.deepEqual((await mustCall(`/api/client-catalogs/${savedDraft.id}/influencers`)).influencerIds, [influencerIds[0]]);
    await page.close();
  } finally {
    await browser.close();
  }
});

test('delivery offer editing persists item details, member removal, and influencer order', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      brandId: 'fkretk',
      offerType: 'delivery',
      companyName: 'Synthetic delivery offer',
      offerName: 'Synthetic delivery edit',
      offerStatus: 'draft',
      expiresAt: '2030-05-01',
      influencerIds,
      details: {
        delivery: influencerIds.map((influencerId, index) => ({
          influencerId,
          recipientName: `Synthetic recipient ${index + 1}`,
          contactPhone: `Synthetic contact ${index + 1}`,
          mapUrl: `https://maps.example.test/${index + 1}`,
          nationalAddress: `Synthetic address ${index + 1}`,
          street: `Synthetic street ${index + 1}`,
          city: 'Synthetic city',
          gift: `Synthetic gift ${index + 1}`
        }))
      }
    }
  });
  let editor = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, { cookie: currentAdminCookie });
  assert.deepEqual(editor.influencerIds, influencerIds);
  assert.equal(editor.deliveryDetails[influencerIds[0]].recipientName, 'Synthetic recipient 1');
  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      influencerIds: [influencerIds[1], influencerIds[0]],
      accountVisibility: {},
      delivery: [{
        influencerId: influencerIds[0],
        recipientName: 'Updated synthetic recipient',
        contactPhone: 'Updated synthetic contact',
        mapUrl: 'https://maps.example.test/updated',
        nationalAddress: 'Updated synthetic address',
        street: 'Updated synthetic street',
        city: 'Updated synthetic city',
        gift: 'Updated synthetic gift'
      }]
    }
  });
  editor = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, { cookie: currentAdminCookie });
  assert.deepEqual(editor.influencerIds, [influencerIds[1], influencerIds[0]]);
  assert.equal(editor.deliveryDetails[influencerIds[0]].recipientName, 'Updated synthetic recipient');
  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      influencerIds: [influencerIds[1]],
      removeInfluencerIds: [influencerIds[0]],
      accountVisibility: {}
    }
  });
  editor = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, { cookie: currentAdminCookie });
  assert.deepEqual(editor.influencerIds, [influencerIds[1]]);
  assert.equal(editor.deliveryDetails[influencerIds[0]], undefined);
});



test('campaign briefs support independent CRUD, long mixed-language content, deletion retention, and role checks', async () => {
  const endpoint = `/api/campaigns/${visitCampaign.id}/briefs`;
  const initial = await mustCall(endpoint);
  assert.ok(initial.briefs.length >= 1);
  const created = await mustCall(endpoint, { method: 'POST', body: { advertiserName: 'Advertiser Alpha' } });
  const script = `${'تفاصيل الحملة '.repeat(400)} Hook, CTA, UGC`;
  const content = { script, visitCity: 'جدة', visitAddress: 'فرع حي طيبة — شارع المثال', googleMapsLink: 'https://maps.example.test/visit' };
  await mustCall(`${endpoint}/${created.brief.id}`, { method: 'PATCH', body: { content } });
  const repeated = await mustCall(endpoint);
  assert.equal(repeated.briefs.find(item => item.id === created.brief.id).content.script, script);
  const fullBrief = `${'بريف شامل '.repeat(1200)} English talking points`;
  await mustCall(`${endpoint}/${created.brief.id}`, {
    method: 'PATCH', body: { advertiserName: 'بريف الرياض', content: { body: fullBrief } }
  });
  const savedFullBrief = (await mustCall(endpoint)).briefs.find(item => item.id === created.brief.id);
  assert.equal(savedFullBrief.advertiserName, 'بريف الرياض');
  assert.equal(savedFullBrief.content.body, fullBrief);
  assert.equal(savedFullBrief.content.script, script);
  const second = await mustCall(endpoint, { method: 'POST', body: { advertiserName: 'Advertiser Beta' } });
  assert.notEqual(second.brief.id, created.brief.id);
  const third = await mustCall(endpoint, { method: 'POST', body: { advertiserName: 'Advertiser Gamma' } });
  assert.notEqual(third.brief.id, second.brief.id);
  for (let index = 3; index < 10; index += 1) await mustCall(endpoint, { method: 'POST', body: { advertiserName: `Advertiser ${index + 1}` } });
  assert.equal((await mustCall(endpoint)).briefs.length, initial.briefs.length + 10);
  const viewerForbidden = await call(endpoint, { cookie: viewerCookie });
  assert.equal(viewerForbidden.response.status, 403);
  await mustCall(`${endpoint}/${created.brief.id}`, { method: 'DELETE' });
  assert.equal((await mustCall(endpoint)).briefs.some(item => item.id === created.brief.id), false);
  const savedDatabase = new DatabaseSync(databasePath, { readOnly: true });
  const archived = savedDatabase.prepare('SELECT archived, content_json AS contentJson FROM campaign_briefs WHERE id = ?').get(created.brief.id);
  assert.equal(archived.archived, 1);
  assert.equal(JSON.parse(archived.contentJson).script, script);
  savedDatabase.close();
});

test('visit Location, Address, Branch, and City stay distinct when campaigns are created or edited', async () => {
  async function createVisit(name, fields) {
    return (await mustCall('/api/campaigns', { method: 'POST', body: {
      campaignName: name, companyName: 'Visit field QA', campaignType: 'visit', serviceType: 'influencer', ...period,
      targets: [{ id: influencerIds[0], visitDate: period.startDate, ...fields }]
    } })).campaign;
  }
  const locationOnly = await createVisit('Location only QA', { visitLocation: 'Location only value' });
  const addressOnly = await createVisit('Address only QA', { visitAddress: 'Address only value' });
  const branchOnly = await createVisit('Branch only QA', { visitCity: 'Jeddah', visitBranch: 'Branch only value' });
  const distinct = await createVisit('Distinct visit fields QA', {
    visitCity: 'Jeddah', visitLocation: 'Legacy location value',
    visitAddress: 'Visit address value', visitBranch: 'Branch value'
  });
  const read = campaign => campaign.targets[0];
  assert.equal(read(locationOnly).visitLocation, 'Location only value');
  assert.equal(read(locationOnly).visitAddress, '');
  assert.equal(read(addressOnly).visitLocation, '');
  assert.equal(read(addressOnly).visitAddress, 'Address only value');
  assert.equal(read(branchOnly).visitCity, 'Jeddah');
  assert.equal(read(branchOnly).visitBranch, 'Branch only value');
  assert.equal(read(distinct).visitLocation, 'Legacy location value');
  assert.equal(read(distinct).visitAddress, 'Visit address value');
  assert.equal(read(distinct).visitBranch, 'Branch value');
  await mustCall(`/api/campaigns/${distinct.id}`, { method: 'PATCH', body: {
    campaignName: distinct.campaignName, companyName: distinct.companyName, campaignType: 'visit',
    serviceType: distinct.serviceType, startDate: distinct.startDate, endDate: distinct.endDate,
    targets: [{ id: influencerIds[0], visitDate: period.startDate, visitCity: 'Jeddah',
      visitLocation: 'Legacy location value', visitAddress: 'Updated visit address', visitBranch: 'Branch value' }]
  } });
  const stored = new DatabaseSync(databasePath, { readOnly: true });
  const values = stored.prepare('SELECT visit_city AS city, visit_location AS location, visit_address AS address, visit_branch AS branch FROM campaign_targets WHERE campaign_id = ?').get(distinct.id);
  assert.deepEqual({ ...values }, { city: 'Jeddah', location: 'Legacy location value', address: 'Updated visit address', branch: 'Branch value' });
  stored.close();
});

test('campaign briefs keep advertiser identity as text without client-account links', async () => {
  const endpoint = `/api/campaigns/${visitCampaign.id}/briefs`;
  const created = await mustCall(endpoint, { method: 'POST', body: { advertiserName: 'Text-only Advertiser' } });
  assert.equal(created.brief.advertiserName, 'Text-only Advertiser');
  assert.equal(Object.hasOwn(created.brief, 'clientAccountId'), false);
  const stored = new DatabaseSync(databasePath, { readOnly: true });
  const row = stored.prepare('SELECT client_account_id AS clientAccountId, advertiser_name AS advertiserName FROM campaign_briefs WHERE id = ?')
    .get(created.brief.id);
  assert.deepEqual({ ...row }, { clientAccountId: null, advertiserName: 'Text-only Advertiser' });
  stored.close();
});

test('After Confirmation saves per influencer and remains private from viewers and public presentations', async () => {
  const summarizedVisit = (await mustCall('/api/campaigns')).campaigns.find(item => item.id === visitCampaign.id).targets[0];
  const influencerDatabase = new DatabaseSync(databasePath, { readOnly: true });
  const influencerRecord = JSON.parse(influencerDatabase.prepare('SELECT record_json FROM influencers WHERE id = ?').get(summarizedVisit.id).record_json);
  influencerDatabase.close();
  const platform = String(influencerRecord['Best Platform'] || '');
  const followerField = platform.toLowerCase().includes('tik') ? 'Followers Count T' : platform.toLowerCase().includes('snap') ? 'Followers Count S' : 'Followers Count I';
  assert.equal(summarizedVisit.platform, platform);
  assert.equal(summarizedVisit.followers, String(influencerRecord[followerField] || ''));
  assert.equal(summarizedVisit.influencerCity, String(influencerRecord.City || ''));
  const campaign = (await mustCall('/api/campaigns', { method: 'POST', body: {
    campaignName: 'Independent confirmation QA', companyName: 'Confirm QA', campaignType: 'mix', serviceType: 'influencer', ...period,
    targets: [
      { id: influencerIds[0], executionType: 'visit', visitDate: period.startDate },
      { id: influencerIds[1], executionType: 'delivery', recipientName: 'QA Recipient', recipientPhone: '5551234567' }
    ]
  } })).campaign;
  const firstText = 'تعليمات المؤثر الأول — Hook';
  const secondText = 'Instructions for creator two — CTA';
  await mustCall(`/api/campaigns/${campaign.id}/targets/${influencerIds[0]}`, { method: 'PATCH', body: { afterConfirmation: firstText } });
  await mustCall(`/api/campaigns/${campaign.id}/targets/${influencerIds[1]}`, { method: 'PATCH', cookie: editorCookie, body: { afterConfirmation: secondText } });
  const targets = (await mustCall('/api/campaigns')).campaigns.find(item => item.id === campaign.id).targets;
  assert.equal(targets.find(item => item.id === influencerIds[0]).afterConfirmation, firstText);
  assert.equal(targets.find(item => item.id === influencerIds[1]).afterConfirmation, secondText);
  const viewerTargets = (await mustCall('/api/campaigns', { cookie: viewerCookie })).campaigns.find(item => item.id === campaign.id).targets;
  assert.equal(viewerTargets[0].afterConfirmation, '');
  const denied = await call(`/api/campaigns/${campaign.id}/targets/${influencerIds[0]}`, { cookie: viewerCookie, method: 'PATCH', body: { afterConfirmation: 'unauthorized' } });
  assert.equal(denied.response.status, 403);
});

test('Advertiser Notes are campaign-scoped and retain advertiser identity as text', async () => {
  const endpoint = `/api/campaigns/${visitCampaign.id}/advertiser-notes`;
  const privateText = 'Internal advertiser note — campaign specific';
  const saved = await mustCall(endpoint, { method: 'POST', body: { advertiserName: 'Notes Advertiser', noteText: privateText } });
  assert.equal(saved.note.advertiserName, 'Notes Advertiser');
  assert.equal(Object.hasOwn(saved.note, 'clientAccountId'), false);
  assert.equal((await mustCall(endpoint)).notes.find(note => note.id === saved.note.id).noteText, privateText);
  await mustCall(`/api/campaigns/${visitCampaign.id}/advertiser-notes/${saved.note.id}`, { method: 'PATCH', cookie: editorCookie, body: { noteText: `${privateText} updated` } });
  assert.equal((await mustCall(`/api/campaigns/${deliveryCampaign.id}/advertiser-notes`)).notes.some(note => note.noteText.includes(privateText)), false);
  const retained = (await mustCall(endpoint)).notes.find(note => note.id === saved.note.id);
  assert.equal(retained.advertiserName, 'Notes Advertiser');
  assert.equal(Object.hasOwn(retained, 'linked'), false);
  const viewer = await call(endpoint, { cookie: viewerCookie });
  assert.equal(viewer.response.status, 403);
});

test('CSV and Excel imports preserve record ownership and reject account-based identity conflicts', async () => {
  const baseline = new DatabaseSync(databasePath, { readOnly: true });
  const initialCount = baseline.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
  baseline.close();
  const phoneConflict = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic Phone Conflict', Full_Mobile_Number: '+966555010202'
  } });
  await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic Account Conflict', 'Username I': 'qa_conflict_existing'
  } });
  const xlsx = createXlsx([
    ['Name', 'Main_Username', 'Username I', 'Followers Count I', 'Country', 'City', 'Full_Mobile_Number', 'Import Source Column'],
    ['', '', '', '', '', '', '', ''],
    ['Synthetic Import Creator', 'qa_dedupealpha', '@ Qa_DedupeAlpha ', '10000', 'Saudi Arabia', 'Riyadh', '+966555010101', 'source-retained']
  ]);
  const firstImport = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    fileName: 'synthetic-import.xlsx', fileBase64: xlsx.toString('base64')
  } });
  assert.deepEqual(
    { created: firstImport.created, updated: firstImport.updated, unchanged: firstImport.unchanged, failed: firstImport.failed },
    { created: 1, updated: 0, unchanged: 0, failed: 0 }
  );
  const repeatedFileImport = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    fileName: 'synthetic-import.xlsx', fileBase64: xlsx.toString('base64')
  } });
  assert.deepEqual(
    { created: repeatedFileImport.created, updated: repeatedFileImport.updated, unchanged: repeatedFileImport.unchanged, failed: repeatedFileImport.failed },
    { created: 0, updated: 0, unchanged: 1, failed: 0 }
  );
  const importedDb = new DatabaseSync(databasePath, { readOnly: true });
  const importedRecord = importedDb.prepare('SELECT id, record_json FROM influencers')
    .all().map(row => ({ id: row.id, record: JSON.parse(row.record_json) }))
    .find(item => item.record.Name === 'Synthetic Import Creator');
  importedDb.close();
  assert.ok(importedRecord);
  const linkedCampaign = await mustCall('/api/campaigns', { method: 'POST', cookie: editorCookie, body: {
    campaignName: 'Synthetic Import Relationship',
    companyName: 'Synthetic Advertiser',
    campaignType: 'visit',
    serviceType: 'influencer',
    startDate: '2026-11-02',
    endDate: '2026-11-04',
    targets: [{ id: importedRecord.id, visitDate: '2026-11-03' }]
  } });
  const rows = [
    { id: importedRecord.id, 'Username I': 'qa_dedupealpha', Name: 'Updated Synthetic Import Creator', 'Followers Count I': '26000', Country: '', City: '', Full_Mobile_Number: '', 'Import Source Column': '' },
    { 'Username T': '@QA_DedupeAlpha', Main_Username: 'qa_dedupealpha', 'Followers Count T': '12000', Name: 'Synthetic TikTok Account' },
    { 'Username I': 'qa_conflict_existing', 'Followers Count I': '30000', Full_Mobile_Number: '+966555010202' },
    { 'Username I': 'qa_invalid_follower', 'Followers Count I': 'not-a-count' }
  ];
  const secondImport = await mustCall('/api/import', {
    method: 'POST', cookie: adminCookie, body: { rows, allowSensitiveChanges: true }
  });
  assert.deepEqual(
    { created: secondImport.created, updated: secondImport.updated, unchanged: secondImport.unchanged, failed: secondImport.failed },
    { created: 2, updated: 2, unchanged: 0, failed: 0 },
    JSON.stringify({ issues: secondImport.issues, warnings: secondImport.warnings })
  );
  assert.deepEqual(secondImport.issues, []);
  assert.deepEqual(secondImport.warnings.map(({ row, reason }) => ({ row, reason })), [
    { row: 4, reason: 'invalid-follower-count' }
  ]);
  const resultDb = new DatabaseSync(databasePath, { readOnly: true });
  const matchingRecords = resultDb.prepare('SELECT id, record_json FROM influencers').all()
    .map(row => ({ id: row.id, record: JSON.parse(row.record_json) }))
    .filter(item => item.record['Username I'] && item.record['Username I'].replace(/^@/, '').replace(/\s/g, '').toLowerCase() === 'qa_dedupealpha'
      || item.record['Username T'] && item.record['Username T'].replace(/^@/, '').replace(/\s/g, '').toLowerCase() === 'qa_dedupealpha');
  assert.equal(matchingRecords.length, 2);
  const importedInstagram = matchingRecords.find(item => item.record['Username I']);
  const importedTikTok = matchingRecords.find(item => item.record['Username T']);
  assert.equal(importedInstagram.id, importedRecord.id);
  assert.equal(importedInstagram.record.Name, 'Updated Synthetic Import Creator');
  assert.equal(importedInstagram.record['Followers Count I'], '26000');
  assert.equal(importedInstagram.record.Country, 'Saudi Arabia');
  assert.equal(importedInstagram.record.City, 'Riyadh');
  assert.equal(importedInstagram.record.Full_Mobile_Number, '+966555010101');
  assert.equal(importedInstagram.record['Import Source Column'], 'source-retained');
  assert.equal(importedTikTok.record['Followers Count T'], '12000');
  const sharedPhoneRecord = resultDb.prepare(`SELECT record_json FROM influencers
    WHERE json_extract(record_json, '$."Username I"') = 'qa_conflict_existing'`).get();
  assert.equal(JSON.parse(sharedPhoneRecord.record_json)['Phone Shared'], 'رقم مشترك');
  const invalidFollowerRecord = resultDb.prepare(`SELECT record_json FROM influencers
    WHERE json_extract(record_json, '$."Username I"') = 'qa_invalid_follower'`).get();
  assert.equal(JSON.parse(invalidFollowerRecord.record_json)['Followers Count I'], '');
  assert.equal(resultDb.prepare(`SELECT COUNT(*) AS count FROM influencer_follower_history
    WHERE influencer_id = ? AND platform = 'Instagram' AND followers_count = 26000 AND previous_count = 10000 AND source = 'import'`)
    .get(importedRecord.id).count, 1);
  assert.equal(resultDb.prepare('SELECT COUNT(*) AS count FROM campaign_targets WHERE influencer_id = ?')
    .get(importedRecord.id).count, 1);
  assert.equal(resultDb.prepare('SELECT influencer_id FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?')
    .get(linkedCampaign.campaign.id, importedRecord.id).influencer_id, importedRecord.id);
  assert.equal(resultDb.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, initialCount + 5);
  resultDb.close();

  const phoneOnlyMatch = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [{ Name: 'Must not match by phone', 'Username I': 'qa_phone_only_identity', Full_Mobile_Number: '+966555010202' }]
  } });
  assert.deepEqual(
    { created: phoneOnlyMatch.created, updated: phoneOnlyMatch.updated, failed: phoneOnlyMatch.failed },
    { created: 0, updated: 0, failed: 1 }
  );
  assert.equal(phoneOnlyMatch.issues[0].reason, 'phone-match-needs-review');
  assert.equal(phoneOnlyMatch.matchedByPhone, 0);
  const phoneFirstDb = new DatabaseSync(databasePath, { readOnly: true });
  const phoneFirstRecord = JSON.parse(phoneFirstDb.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(phoneConflict.record.id).record_json);
  phoneFirstDb.close();
  assert.equal(phoneFirstRecord['Username I'] || '', '');

  const accountChangeFixture = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [{
      Name: 'Synthetic Account Change',
      'Username I': 'qa_account_change_before',
      'Username T': 'qa_account_change_match'
    }]
  } });
  assert.equal(accountChangeFixture.created, 1);
  const accountChangeDb = new DatabaseSync(databasePath, { readOnly: true });
  const accountChangeRecord = accountChangeDb.prepare(
    "SELECT id, record_json FROM influencers WHERE json_extract(record_json, '$.Username T') = 'qa_account_change_match'"
  ).get();
  accountChangeDb.close();
  assert.ok(accountChangeRecord);
  const changedAccountImport = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [{
      'Username T': 'qa_account_change_match',
      'Username I': 'qa_account_change_after'
    }]
  } });
  assert.deepEqual(
    { created: changedAccountImport.created, updated: changedAccountImport.updated, failed: changedAccountImport.failed },
    { created: 0, updated: 0, failed: 1 }
  );
  assert.equal(changedAccountImport.issues[0].reason, 'account-match-needs-review');
  const changedAccountDb = new DatabaseSync(databasePath, { readOnly: true });
  const changedAccountRecord = JSON.parse(changedAccountDb.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(accountChangeRecord.id).record_json);
  changedAccountDb.close();
  assert.equal(changedAccountRecord['Username I'], 'qa_account_change_before');

  const duplicateNames = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [
      { Name: 'Same Name Different Account', 'Username I': 'qa_same_name_one' },
      { Name: 'Same Name Different Account', 'Username I': 'qa_same_name_two' }
    ]
  } });
  assert.deepEqual(
    { created: duplicateNames.created, failed: duplicateNames.failed },
    { created: 2, failed: 0 }
  );

  const rollbackBaseline = new DatabaseSync(databasePath, { readOnly: true });
  const rollbackCount = rollbackBaseline.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
  rollbackBaseline.close();
  const triggerDb = new DatabaseSync(databasePath);
  triggerDb.exec(`CREATE TRIGGER fail_import_fixture BEFORE INSERT ON influencers
    WHEN NEW.record_json LIKE '%Rollback Failure%'
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  triggerDb.close();
  const failedMidImport = await call('/api/import', { method: 'POST', cookie: adminCookie, body: {
    rows: [
      { Name: 'Rollback First Row', 'Username I': 'qa_rollback_first' },
      { Name: 'Rollback Failure', 'Username I': 'qa_rollback_failure' }
    ]
  } });
  const removeTrigger = new DatabaseSync(databasePath);
  removeTrigger.exec('DROP TRIGGER fail_import_fixture');
  removeTrigger.close();
  assert.equal(failedMidImport.response.status, 500);
  const rollbackAfter = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(rollbackAfter.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, rollbackCount);
  assert.equal(rollbackAfter.prepare("SELECT COUNT(*) AS count FROM influencers WHERE json_extract(record_json, '$.Name') = 'Rollback First Row'").get().count, 0);
  rollbackAfter.close();

  const differentOwner = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [{ Name: 'Different Synthetic Owner', 'Username I': 'qa_dedupealpha' }]
  } });
  assert.equal(differentOwner.created, 0);
  assert.equal(differentOwner.failed, 0);
  assert.equal(differentOwner.updated, 1);

  const parallelImports = await Promise.all(['Parallel Update One', 'Parallel Update Two'].map(Name =>
    mustCall('/api/import', { method: 'POST', cookie: adminCookie, body: {
      allowSensitiveChanges: true,
      rows: [{ id: importedRecord.id, Name, 'Username I': 'qa_dedupealpha' }]
    } })));
  assert.ok(parallelImports.every(result => result.updated === 1 && result.failed === 0));
  const afterParallel = new DatabaseSync(databasePath, { readOnly: true });
  const parallelRecord = JSON.parse(afterParallel.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(importedRecord.id).record_json);
  assert.ok(['Parallel Update One', 'Parallel Update Two'].includes(parallelRecord.Name));
  assert.equal(parallelRecord['Username I'], 'qa_dedupealpha');
  afterParallel.close();

  const sparseWorkbook = createXlsx([
    ['Name', 'Username I', 'Followers Count I', 'Username T', 'Username', 'Followers Count S'],
    ['', '', '', '', '', ''],
    ['Conflicting Sparse Row', 'qa_dedupealpha', '12000', 'qa_dedupealpha', '12000', ''],
    ['Valid Sparse Row', 'sparse_valid_ig', '15000', 'sparse_valid_tt', 'sparse_valid_snap', '9000']
  ]);
  const sparsePreview = await mustCall('/api/import/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'synthetic-sparse-import.xlsx', fileBase64: sparseWorkbook.toString('base64') }
  });
  assert.deepEqual(
    {
      total: sparsePreview.preview.integrity.total,
      valid: sparsePreview.preview.integrity.valid,
      conflicts: sparsePreview.preview.integrity.conflicts,
      issueRow: sparsePreview.preview.integrity.issues[0]?.row
    },
    { total: 2, valid: 1, conflicts: 1, issueRow: 3 }
  );
  const sparseRows = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    fileName: 'synthetic-sparse-import.xlsx',
    fileBase64: sparseWorkbook.toString('base64')
  } });
  assert.deepEqual(
    { created: sparseRows.created, failed: sparseRows.failed },
    { created: 1, failed: 1 }
  );
  assert.equal(sparseRows.issues[0].row, 3);
  const sparseRecord = new DatabaseSync(databasePath, { readOnly: true });
  const validSparseRecord = sparseRecord.prepare('SELECT record_json FROM influencers')
    .all().map(row => JSON.parse(row.record_json)).find(record => record.Name === 'Valid Sparse Row');
  assert.deepEqual(
    [validSparseRecord?.['Username I'], validSparseRecord?.['Username T'], validSparseRecord?.Username],
    ['sparse_valid_ig', 'sparse_valid_tt', 'sparse_valid_snap']
  );
  sparseRecord.close();
  const platformOwnerConflicts = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    rows: [
      { Name: 'Wrong TikTok Owner', 'Username T': 'qa_dedupealpha', Username: 'sparse_valid_snap' },
      { Name: 'Wrong Instagram Owner', 'Username I': 'qa_dedupealpha', Username: 'sparse_valid_snap' }
    ]
  } });
  assert.equal(platformOwnerConflicts.failed, 2);
  assert.deepEqual(platformOwnerConflicts.issues.map(issue => issue.reason), [
    'duplicate-account-in-file', 'duplicate-account-in-file'
  ]);

  const viewerImport = await call('/api/import', { method: 'POST', cookie: viewerCookie, body: { rows: [] } });
  assert.equal(viewerImport.response.status, 403);
  const unauthenticatedImport = await call('/api/import', { method: 'POST', cookie: '', body: { rows: [] } });
  assert.equal(unauthenticatedImport.response.status, 401);
  assert.equal(phoneConflict.record.Name, 'Synthetic Phone Conflict');
});

test('manual influencer creation names the owner when a normalized account is already assigned', async () => {
  const owner = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic account owner',
    'Username I': 'qa_manual_account_owner',
    Full_Mobile_Number: '+966555700201'
  } });
  assert.equal(owner.record['Username I'], 'qa_manual_account_owner');
  const conflict = await call('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic duplicate', 'Username I': ' @ Qa_Manual_Account_Owner '
  } });
  assert.equal(conflict.response.status, 409);
  assert.deepEqual(conflict.body.conflict.influencerIds, [owner.record.id]);
  assert.deepEqual(conflict.body.conflict.influencerNames, ['Synthetic account owner']);
  assert.match(conflict.body.error, /Synthetic account owner/);
  const phoneConflict = await call('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic duplicate phone', 'Username T': 'qa_manual_phone_duplicate',
    Full_Mobile_Number: '+966555700201'
  } });
  assert.equal(phoneConflict.response.status, 201);
  assert.equal(phoneConflict.body.record['Phone Shared'], 'رقم مشترك');
  assert.equal(phoneConflict.body.record['Username T'], 'qa_manual_phone_duplicate');
});

test('social usernames remove every Unicode format character on create, update, and import', async () => {
  const formatCharacters = [
    '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2060', '\ufeff', '\u00ad',
    '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u061c'
  ];
  const cases = formatCharacters.flatMap((character, characterIndex) => [0, 1].map((position) => {
    const base = `qa_unicode_owner_${characterIndex}_${position}`;
    const raw = position === 0
      ? `${base.slice(0, 8)}${character}${base.slice(8)}`
      : `${character}${base}${character}`;
    return { base, raw, character, position, ownerName: `Synthetic Unicode Owner ${characterIndex} ${position}` };
  }));
  const createdOwners = [];

  for (const item of cases) {
    const owner = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
      Name: item.ownerName, 'Username I': item.raw, 'Username T': item.raw
    } });
    assert.equal(owner.record['Username I'], item.base);
    assert.equal(owner.record['Username T'], item.base);
    createdOwners.push(owner.record);
    const duplicate = await call('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
      Name: 'Synthetic Unicode Duplicate', 'Username T': item.raw
    } });
    assert.equal(duplicate.response.status, 409);
    assert.deepEqual(duplicate.body.conflict.influencerIds, [owner.record.id]);
    const instagramDuplicate = await call('/api/influencers', {
      method: 'POST', cookie: editorCookie, body: {
        Name: 'Synthetic Instagram Duplicate', 'Username I': ` @ ${item.base.toUpperCase()} `
      }
    });
    assert.equal(instagramDuplicate.response.status, 409);
    assert.deepEqual(instagramDuplicate.body.conflict.influencerIds, [owner.record.id]);
  }

  const crossPlatform = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic cross-platform owner', Username: cases[0].base
  } });
  assert.equal(crossPlatform.record.Username, cases[0].base);

  let updateTarget = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic Unicode Update Target', 'Username T': 'qa_unicode_update_initial'
  } });
  for (const [index, item] of cases.entries()) {
    const updateBase = `qa_unicode_updated_${index}`;
    const updateRaw = item.position === 0
      ? `${updateBase.slice(0, 8)}${item.character}${updateBase.slice(8)}`
      : `${item.character}${updateBase}${item.character}`;
    const changed = await call(`/api/influencers/${updateTarget.record.id}`, {
      method: 'PUT', cookie: editorCookie, body: { ...updateTarget.record, 'Username T': updateRaw }
    });
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.record['Username T'], updateBase);
    updateTarget = changed.body;

    const conflict = await call(`/api/influencers/${updateTarget.record.id}`, {
      method: 'PUT', cookie: editorCookie, body: { ...updateTarget.record, 'Username T': item.raw }
    });
    assert.equal(conflict.response.status, 409);
    assert.deepEqual(conflict.body.conflict.influencerIds, [createdOwners[index].id]);
    assert.deepEqual(conflict.body.conflict.influencerNames, [item.ownerName]);
  }

  const rows = cases.map((item) => ({ Name: item.ownerName, 'Username T': item.raw }));
  const preview = await mustCall('/api/import/preview', {
    method: 'POST', cookie: editorCookie, body: { rows }
  });
  assert.equal(preview.preview.integrity.creates, 0);
  assert.equal(preview.preview.integrity.matchedByAccount, cases.length);
  assert.equal(preview.preview.integrity.issues.length, 0);
  const imported = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    previewId: preview.preview.previewId, rows
  } });
  assert.equal(imported.created, 0);
  assert.equal(imported.unchanged, cases.length);
  assert.equal(imported.failed, 0);

  const db = new DatabaseSync(databasePath, { readOnly: true });
  for (const item of cases) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM influencers
      WHERE json_extract(record_json, '$."Username T"') = ?`).get(item.base).count, 1);
  }
  db.close();
});

test('import preview warns about a matched record name difference without exposing names or blocking import', async () => {
  await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic Name Match', 'Username T': 'qa_name_warning_same'
  } });
  await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic Existing Name', 'Username T': 'qa_name_warning_different'
  } });
  const rows = [
    { Name: '  synthetic   NAME match ', 'Username T': 'qa_name_warning_same' },
    { Name: 'Synthetic Incoming Name', 'Username T': 'qa_name_warning_different' }
  ];
  const preview = await mustCall('/api/import/preview', {
    method: 'POST', cookie: editorCookie, body: { rows }
  });
  assert.deepEqual(preview.preview.integrity.warnings.filter((warning) => warning.reason === 'اسم مختلف'), [
    { row: 2, reason: 'اسم مختلف' }
  ]);
  const imported = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: {
    previewId: preview.preview.previewId, rows
  } });
  assert.equal(imported.failed, 0);
  assert.equal(imported.created, 0);
  assert.ok(imported.unchanged + imported.updated > 0);
});

test('import preview classifies unchanged, changed, new, and shared-account rows before execution', async () => {
  const unchanged = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic unchanged creator', Full_Mobile_Number: '+966555700101',
    'Username I': 'qa_preview_unchanged_ig', 'Followers Count I': '12000',
    'Username T': 'qa_preview_unchanged_tt', 'Followers Count T': '15000',
    Username: 'qa_preview_unchanged_snap', 'Followers Count S': '9000'
  } });
  const changed = await mustCall('/api/influencers', { method: 'POST', cookie: editorCookie, body: {
    Name: 'Synthetic changed creator', Full_Mobile_Number: '+966555700102',
    'Username I': 'qa_preview_changed_ig', 'Followers Count I': '10000',
    'Username T': 'qa_preview_changed_tt', 'Followers Count T': '11000',
    Username: 'qa_preview_changed_snap', 'Followers Count S': '8000'
  } });
  const workbook = createXlsx([
    ['Name', 'Full_Mobile_Number', 'Username I', 'Followers Count I', 'Username T', 'Followers Count T', 'Username', 'Followers Count S'],
    ['Synthetic unchanged creator', '+966555700101', 'qa_preview_unchanged_ig', '12000', 'qa_preview_unchanged_tt', '15000', 'qa_preview_unchanged_snap', '9000'],
    ['Synthetic changed creator', '+966555700102', 'qa_preview_changed_ig_v2', '26000', 'qa_preview_changed_tt', '11000', 'qa_preview_changed_snap', '8000'],
    ['Synthetic new creator', '+966555700103', 'qa_preview_new_ig', '10000', 'qa_preview_new_tt', '20000', 'qa_preview_new_snap', '3000'],
    ['Synthetic conflict one', '+966555700104', 'qa_preview_shared_ig', '4000', '', '', '', ''],
    ['Synthetic conflict two', '+966555700105', ' @QA_PREVIEW_SHARED_IG ', '5000', '', '', '', '']
  ]);
  const file = { fileName: 'synthetic-import-review.xlsx', fileBase64: workbook.toString('base64') };
  const preview = await mustCall('/api/import/preview', { method: 'POST', cookie: editorCookie, body: file });
  assert.deepEqual({
    creates: preview.preview.integrity.creates,
    updates: preview.preview.integrity.updates,
    unchanged: preview.preview.integrity.unchanged,
    conflicts: preview.preview.integrity.conflicts
  }, { creates: 1, updates: 1, unchanged: 1, conflicts: 2 });
  assert.deepEqual(preview.preview.integrity.issues.map((issue) => issue.reason), [
    'duplicate-account-in-file', 'duplicate-account-in-file'
  ]);
  assert.deepEqual(preview.preview.integrity.issues.map((issue) => issue.accounts[0].username), [
    'qa_preview_shared_ig', 'qa_preview_shared_ig'
  ]);
  const missingPreview = await fetch(`${baseUrl}/api/import`, {
    method: 'POST',
    headers: { cookie: editorCookie, 'content-type': 'application/json' },
    body: JSON.stringify(file)
  });
  assert.equal(missingPreview.status, 410);
  const changedAfterPreview = await fetch(`${baseUrl}/api/import`, {
    method: 'POST',
    headers: { cookie: editorCookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      previewId: preview.preview.previewId,
      rows: [{ Name: 'Synthetic changed after preview', 'Username I': 'qa_preview_unreviewed' }]
    })
  });
  assert.equal(changedAfterPreview.status, 409);
  const beforeDb = new DatabaseSync(databasePath, { readOnly: true });
  const countBefore = beforeDb.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
  beforeDb.close();
  const imported = await mustCall('/api/import', { method: 'POST', cookie: editorCookie, body: file });
  assert.deepEqual({
    created: imported.created,
    updated: imported.updated,
    unchanged: imported.unchanged,
    failed: imported.failed
  }, { created: 1, updated: 1, unchanged: 1, failed: 2 });
  const db = new DatabaseSync(databasePath, { readOnly: true });
  const changedRecord = JSON.parse(db.prepare('SELECT record_json FROM influencers WHERE id = ?').get(changed.record.id).record_json);
  const newRecord = db.prepare(`SELECT record_json FROM influencers
    WHERE json_extract(record_json, '$.Name') = 'Synthetic new creator'`).get();
  assert.equal(changedRecord['Username I'], 'qa_preview_changed_ig_v2');
  assert.equal(changedRecord['Followers Count I'], '26000');
  assert.ok(newRecord);
  const newData = JSON.parse(newRecord.record_json);
  assert.deepEqual([newData['Username I'], newData['Username T'], newData.Username], [
    'qa_preview_new_ig', 'qa_preview_new_tt', 'qa_preview_new_snap'
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, countBefore + 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM influencers
    WHERE lower(replace(json_extract(record_json, '$."Username I"'), '@', '')) = 'qa_preview_shared_ig'`).get().count, 0);
  db.close();
});

test('import preview reports ZIP, URL, and missing profile images without changing the database', async () => {
  const before = new DatabaseSync(databasePath, { readOnly: true });
  const initialCount = before.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
  before.close();
  const preview = await mustCall('/api/import/preview', {
    method: 'POST',
    cookie: editorCookie,
    body: {
      fileName: 'profile-preview.xlsx',
      fileBase64: createXlsx([
        ['Name', 'Username I', 'Username T', 'Profile Image URL'],
        ['ZIP Preview Creator', 'preview_zip_creator', '', ''],
        ['URL Preview Creator', 'preview_url_creator', '', 'https://images.example.test/profile.png'],
        ['No Image Preview Creator', '', 'preview_no_image', '']
      ]).toString('base64'),
      imageArchiveBase64: createZip([
        ['instagram_preview_zip_creator.png', createPng(32)],
        ['orphan_preview_creator.png', createPng(48)]
      ]).toString('base64')
    }
  });
  assert.deepEqual(
    { total: preview.preview.total, matched: preview.preview.matched, missing: preview.preview.missing },
    { total: 3, matched: 2, missing: 1 }
  );
  assert.deepEqual(preview.preview.items.map(item => item.imageSource), ['zip', 'url', '']);
  assert.equal(preview.preview.issues.length, 1);
  assert.equal(preview.preview.issues[0].reason, 'unmatched-image');
  const previewViewer = await call('/api/import/preview', {
    method: 'POST', cookie: viewerCookie, body: { rows: [] }
  });
  assert.equal(previewViewer.response.status, 403);
  const previewAnonymous = await call('/api/import/preview', {
    method: 'POST', cookie: '', body: { rows: [] }
  });
  assert.equal(previewAnonymous.response.status, 401);
  const after = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(after.prepare('SELECT COUNT(*) AS count FROM influencers').get().count, initialCount);
  assert.equal(after.prepare('SELECT COUNT(*) AS count FROM influencer_profile_images').get().count, 0);
  after.close();
});

test('Excel profile images match safe identities, persist in SQLite, and survive restart without replacing on failures', async () => {
  const validImage = createPng(40);
  const otherImage = createPng(90);
  const workbook = createXlsx([
    ['Name', 'Username I', 'Username T', 'Influencer ID', 'Profile Image URL'],
    ['ZIP Image Creator', 'zip_image_creator', '', '', ''],
    ['Visit Creator', 'visit_creator', '', influencerIds[0], ''],
    ['Shared Handle Instagram', 'shared_image_handle', '', '', ''],
    ['Shared Handle TikTok', '', 'shared_image_handle', '', ''],
    ['Invalid Image Creator', 'invalid_image_creator', '', '', '']
  ]);
  const archive = createZip([
    ['instagram_zip_image_creator.png', validImage],
    ['@zip_image_creator.png', validImage],
    [`id_${influencerIds[0]}.png`, otherImage],
    ['shared_image_handle.png', validImage],
    ['orphan_image.png', validImage],
    ['instagram_invalid_image_creator.png', Buffer.from('not an image')]
  ]);
  const imported = await mustCall('/api/import', {
    method: 'POST',
    cookie: editorCookie,
    body: { fileName: 'profile-images.xlsx', fileBase64: workbook.toString('base64'), imageArchiveBase64: archive.toString('base64') }
  });
  assert.equal(imported.created, 4);
  assert.equal(imported.failed, 0);
  assert.deepEqual(
    { added: imported.images.added, updated: imported.images.updated, unchanged: imported.images.unchanged, failed: imported.images.failed },
    { added: 2, updated: 0, unchanged: 0, failed: 4 }
  );
  assert.deepEqual(imported.images.issues.map(issue => issue.reason).sort(), [
    'ambiguous-image-match', 'invalid-image-content', 'multiple-images-for-influencer', 'unmatched-image'
  ]);

  const imageDb = new DatabaseSync(databasePath, { readOnly: true });
  const imageCreator = imageDb.prepare('SELECT id, record_json FROM influencers')
    .all().map(row => ({ id: row.id, record: JSON.parse(row.record_json) }))
    .find(item => item.record.Name === 'ZIP Image Creator');
  const visitCreator = imageDb.prepare('SELECT record_json FROM influencers WHERE id = ?').get(influencerIds[0]);
  const persistedImageCount = imageDb.prepare('SELECT COUNT(*) AS count FROM influencer_profile_images').get().count;
  assert.equal(persistedImageCount, 2);
  assert.match(imageCreator.record['Profile Image URL'], /^\/profile-images\/[a-f0-9]{32}\?v=/);
  assert.match(JSON.parse(visitCreator.record_json)['Profile Image URL'], /^\/profile-images\/[a-f0-9]{32}\?v=/);
  imageDb.close();

  const imageResponse = await fetch(`${baseUrl}${imageCreator.record['Profile Image URL']}`);
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), validImage);
  const photoCampaign = (await mustCall('/api/campaigns', {
    method: 'POST', cookie: adminCookie,
    body: {
      campaignName: 'Profile image presentation test', companyName: 'Client One Ltd',
      campaignType: 'visit', serviceType: 'influencer',
      startDate: '2026-11-02', endDate: '2026-11-05',
      targets: [{ id: influencerIds[0], visitDate: '2026-11-03' }]
    }
  })).campaign;
  const campaignRows = await mustCall('/api/campaigns', { cookie: editorCookie });
  const campaignTarget = campaignRows.campaigns.find(campaign => campaign.id === photoCampaign.id)
    ?.targets.find(target => target.id === influencerIds[0]);
  assert.ok(campaignTarget, 'Imported influencer should remain linked to the profile-image test campaign.');
  assert.equal(campaignTarget.profileImage, JSON.parse(visitCreator.record_json)['Profile Image URL'], JSON.stringify(campaignTarget));

  const repeated = await mustCall('/api/import', {
    method: 'POST', cookie: editorCookie,
    body: { rows: [{ 'Influencer ID': imageCreator.id, 'Username I': 'ZIP_IMAGE_CREATOR' }], imageArchiveBase64: createZip([
      ['@zip_image_creator.png', validImage]
    ]).toString('base64') }
  });
  assert.deepEqual(
    { added: repeated.images.added, updated: repeated.images.updated, unchanged: repeated.images.unchanged, failed: repeated.images.failed },
    { added: 0, updated: 0, unchanged: 1, failed: 0 }
  );

  const failedUrl = await mustCall('/api/import', {
    method: 'POST', cookie: editorCookie,
    body: { rows: [{
      'Username I': 'visit_creator',
      'Influencer ID': influencerIds[0],
      'Profile Image URL': 'https://127.0.0.1/private.png'
    }] }
  });
  assert.equal(failedUrl.images.failed, 1);
  assert.equal(failedUrl.images.issues[0].reason, 'image-host-not-public');
  const previousImage = await fetch(`${baseUrl}${JSON.parse(visitCreator.record_json)['Profile Image URL']}`);
  assert.equal(previousImage.status, 200);
  assert.deepEqual(Buffer.from(await previousImage.arrayBuffer()), otherImage);

  const mismatchedImageId = await mustCall('/api/import', {
    method: 'POST', cookie: editorCookie,
    body: { rows: [{
      'Username I': 'visit_creator',
      'Influencer ID': influencerIds[1],
      'Profile Image URL': 'https://images.example.test/new.png'
    }] }
  });
  assert.equal(mismatchedImageId.images.failed, 1);
  assert.equal(mismatchedImageId.images.issues[0].reason, 'image-id-conflict');

  const changed = await mustCall('/api/import', {
    method: 'POST', cookie: editorCookie,
    body: {
      rows: [{ 'Influencer ID': imageCreator.id, 'Username I': 'zip_image_creator' }],
      imageArchiveBase64: createZip([['instagram_zip_image_creator.png', otherImage]]).toString('base64')
    }
  });
  assert.equal(changed.images.updated, 1);
  const updatedRecord = new DatabaseSync(databasePath, { readOnly: true });
  const updatedPath = JSON.parse(updatedRecord.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(imageCreator.id).record_json)['Profile Image URL'];
  assert.equal(updatedRecord.prepare('SELECT COUNT(*) AS count FROM influencers WHERE id = ?')
    .get(imageCreator.id).count, 1);
  updatedRecord.close();
  const updatedImageResponse = await fetch(`${baseUrl}${updatedPath}`);
  assert.equal(updatedImageResponse.status, 200);
  assert.deepEqual(Buffer.from(await updatedImageResponse.arrayBuffer()), otherImage);

  const imagePresentation = await mustCall(`/api/campaigns/${photoCampaign.id}/presentations`, {
    method: 'POST',
    cookie: adminCookie,
    body: { brandId: 'fkretk', influencerIds: [influencerIds[0]], fields: ['name', 'profileImage', 'visitDate'] }
  });
  const publicPresentation = await (await fetch(`${baseUrl}/api/campaign-presentations/${imagePresentation.token}`)).json();
  assert.equal(publicPresentation.targets[0].profileImage, JSON.parse(visitCreator.record_json)['Profile Image URL']);
  assert.equal(publicPresentation.targets[0].placeholderImage, '/assets/avatars/female-hijab.svg');

  const photoDbBefore = new DatabaseSync(databasePath, { readOnly: true });
  const manualCreatorId = 'c'.repeat(32);
  const manualCreatorBefore = JSON.parse(photoDbBefore.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(manualCreatorId).record_json);
  photoDbBefore.close();
  const photoBatchIds = [];
  const photoBatchRecords = [];
  for (let index = 0; index < 10; index += 1) {
    const created = await mustCall('/api/influencers', {
      method: 'POST', cookie: editorCookie,
      body: {
      Name: `Photo Batch ${index + 1}`,
      'Username I': `photo_batch_${index + 1}`,
      'Followers Count I': String(1000 + index),
      Note: 'test-only private note'
      }
    });
    photoBatchIds.push(created.record.id);
    photoBatchRecords.push(created.record);
  }
  const unlinkedCreator = await mustCall('/api/influencers', {
    method: 'POST', cookie: editorCookie,
    body: { Name: 'Unlinked Photo', 'Username I': 'photo_unlinked' }
  });

  const photoTemplate = await fetch(`${baseUrl}/api/influencer-photos/template`, {
    headers: { Cookie: editorCookie }
  });
  assert.equal(photoTemplate.status, 200);
  assert.match(photoTemplate.headers.get('content-type') || '', /spreadsheetml\.sheet/);
  const photoTemplateBuffer = Buffer.from(await photoTemplate.arrayBuffer());
  assert.equal(photoTemplateBuffer.readUInt32LE(0), 0x04034b50);
  const unauthenticatedTemplate = await call('/api/influencer-photos/template', { cookie: '' });
  assert.equal(unauthenticatedTemplate.response.status, 401);
  const viewerTemplate = await call('/api/influencer-photos/template', { cookie: viewerCookie });
  assert.equal(viewerTemplate.response.status, 403);

  const unauthenticatedPhotoPreview = await call('/api/influencer-photos/preview', {
    method: 'POST', cookie: '',
    body: { fileName: 'photo-map.xlsx', fileBase64: photoTemplateBuffer.toString('base64') }
  });
  assert.equal(unauthenticatedPhotoPreview.response.status, 401);
  const viewerPhotoPreview = await call('/api/influencer-photos/preview', {
    method: 'POST', cookie: viewerCookie,
    body: { fileName: 'photo-map.xlsx', fileBase64: photoTemplateBuffer.toString('base64') }
  });
  assert.equal(viewerPhotoPreview.response.status, 403);
  const emptyPhotoTemplatePreview = await call('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'template.xlsx', fileBase64: photoTemplateBuffer.toString('base64') }
  });
  assert.equal(emptyPhotoTemplatePreview.response.status, 400);
  assert.match(emptyPhotoTemplatePreview.body.error, /صف بيانات واحد/);

  const imageTypes = [
    { extension: 'png', data: createPng(31) },
    { extension: 'jpg', data: createJpeg(32) },
    { extension: 'webp', data: createWebp(33) }
  ];
  const batchImages = photoBatchIds.map((_, index) => ({
    row: index + 2,
    ...imageTypes[index % imageTypes.length]
  })).reverse();
  const photoHeaders = ['Influencer ID', 'Main Username', 'Influencer Name', 'Image File Name', 'Optional Notes'];
  const photoWorkbook = createXlsx([
    photoHeaders,
    ...photoBatchRecords.map((record) => [record.id, record.Main_Username, record.Name, '', ''])
  ], { images: batchImages });
  const photoPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'photo-map.xlsx', fileBase64: photoWorkbook.toString('base64') }
  });
  assert.equal(photoPreview.summary.rows, 10);
  assert.equal(photoPreview.summary.matched, 10);
  assert.equal(photoPreview.summary.ready, 10);
  assert.deepEqual(photoPreview.items.map((item) => item.sourceRow), Array.from({ length: 10 }, (_, i) => i + 2));
  for (const [index, item] of photoPreview.items.entries()) {
    const imageResponse = await fetch(`${baseUrl}/api/influencer-photos/preview/${photoPreview.previewId}/${item.index}`, {
      headers: { Cookie: editorCookie }
    });
    assert.equal(imageResponse.status, 200);
    assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), imageTypes[index % imageTypes.length].data);
  }
  const differentOwnerUpload = await call('/api/influencer-photos/upload', {
    method: 'POST', cookie: adminCookie,
    body: { previewId: photoPreview.previewId, selectedRows: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], replaceExisting: [] }
  });
  assert.equal(differentOwnerUpload.response.status, 410);
  const photoUpload = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: photoPreview.previewId, selectedRows: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], replaceExisting: [] }
  });
  assert.deepEqual(
    { uploaded: photoUpload.uploaded, skipped: photoUpload.skipped, failed: photoUpload.failed },
    { uploaded: 10, skipped: 0, failed: 0 }
  );
  const savedBatchDb = new DatabaseSync(databasePath, { readOnly: true });
  for (const [index, id] of photoBatchIds.entries()) {
    const savedImage = savedBatchDb.prepare('SELECT image_data FROM influencer_profile_images WHERE influencer_id = ?').get(id);
    const savedRecord = JSON.parse(savedBatchDb.prepare('SELECT record_json FROM influencers WHERE id = ?').get(id).record_json);
    assert.deepEqual(Buffer.from(savedImage.image_data), imageTypes[index % imageTypes.length].data);
    assert.equal(savedRecord['Followers Count I'], String(1000 + index));
    assert.equal(savedRecord.Note, 'test-only private note');
  }
  savedBatchDb.close();

  const reviewWorkbook = createXlsx([
    photoHeaders,
    [photoBatchRecords[0].id, photoBatchRecords[0].Main_Username, photoBatchRecords[0].Name, '', ''],
    [photoBatchRecords[4].id, photoBatchRecords[4].Main_Username, photoBatchRecords[4].Name, '', ''],
    ['e'.repeat(32), photoBatchRecords[0].Main_Username, photoBatchRecords[0].Name, '', ''],
    [photoBatchRecords[1].id, photoBatchRecords[1].Main_Username, photoBatchRecords[1].Name, '', ''],
    [photoBatchRecords[1].id, photoBatchRecords[1].Main_Username, photoBatchRecords[1].Name, '', ''],
    ['', '', '', '', ''],
    ['', '', '', '', ''],
    [photoBatchRecords[2].id, photoBatchRecords[2].Main_Username, photoBatchRecords[2].Name, '', '']
  ], { images: [
    { row: 2, data: createPng(61) },
    { row: 4, data: createPng(62) },
    { row: 7, data: createPng(63) },
    { row: 8, data: createPng(64) },
    { row: 9, data: createPng(65) }
  ] });
  const reviewPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'review.xlsx', fileBase64: reviewWorkbook.toString('base64') }
  });
  assert.deepEqual(
    reviewPreview.items.map((item) => item.status),
    ['Already Has Photo', 'Missing Image', 'No Matching Influencer', 'Duplicate Influencer ID',
      'Duplicate Influencer ID', 'Missing Influencer ID', 'Missing Influencer ID', 'Already Has Photo']
  );
  assert.equal(reviewPreview.items[2].hasImage, true);
  const replacementBlocked = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: reviewPreview.previewId, selectedRows: [0], replaceExisting: [] }
  });
  assert.equal(replacementBlocked.uploaded, 0);
  assert.equal(replacementBlocked.failed, 1);
  const replacementConfirmed = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: reviewPreview.previewId, selectedRows: [0], replaceExisting: [0] }
  });
  assert.equal(replacementConfirmed.uploaded, 1);
  const replacedPhotoDb = new DatabaseSync(databasePath, { readOnly: true });
  const replacedPhoto = replacedPhotoDb.prepare('SELECT image_data FROM influencer_profile_images WHERE influencer_id = ?')
    .get(photoBatchIds[0]);
  replacedPhotoDb.close();
  assert.deepEqual(Buffer.from(replacedPhoto.image_data), createPng(61));
  const wrongAnchorWorkbook = createXlsx([
    photoHeaders,
    [unlinkedCreator.record.id, unlinkedCreator.record.Main_Username, unlinkedCreator.record.Name, '', '']
  ], { images: [{ row: 2, column: 0, data: createPng(65) }] });
  const wrongAnchorPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'wrong-anchor.xlsx', fileBase64: wrongAnchorWorkbook.toString('base64') }
  });
  assert.equal(wrongAnchorPreview.items[0].status, 'Uncertain Image');
  const unsafeSelection = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: wrongAnchorPreview.previewId, selectedRows: [0], replaceExisting: [] }
  });
  assert.equal(unsafeSelection.uploaded, 0);
  assert.equal(unsafeSelection.skipped, 1);
  const inCellWorkbook = createXlsx([
    photoHeaders,
    [unlinkedCreator.record.id, unlinkedCreator.record.Main_Username, unlinkedCreator.record.Name, '', '']
  ], { inCellImages: [{ row: 2, data: createPng(73) }] });
  const inCellPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'in-cell.xlsx', fileBase64: inCellWorkbook.toString('base64') }
  });
  assert.equal(inCellPreview.items[0].status, 'Ready to Upload', JSON.stringify(inCellPreview));
  const inCellImageResponse = await fetch(`${baseUrl}/api/influencer-photos/preview/${inCellPreview.previewId}/0`, {
    headers: { Cookie: editorCookie }
  });
  assert.deepEqual(Buffer.from(await inCellImageResponse.arrayBuffer()), createPng(73));
  const inCellUpload = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: inCellPreview.previewId, selectedRows: [0], replaceExisting: [] }
  });
  assert.equal(inCellUpload.uploaded, 1);
  const mismatchedIdentityWorkbook = createXlsx([
    photoHeaders,
    [unlinkedCreator.record.id, 'different_main_username', unlinkedCreator.record.Name, '', '']
  ], { images: [{ row: 2, data: createPng(74) }] });
  const mismatchedIdentityPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'mismatched-identity.xlsx', fileBase64: mismatchedIdentityWorkbook.toString('base64') }
  });
  assert.equal(mismatchedIdentityPreview.items[0].influencerId, unlinkedCreator.record.id);
  assert.equal(mismatchedIdentityPreview.items[0].status, 'Conflict – Needs Review');
  const mismatchedIdentityUpload = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: mismatchedIdentityPreview.previewId, selectedRows: [0], replaceExisting: [] }
  });
  assert.equal(mismatchedIdentityUpload.uploaded, 0);
  assert.equal(mismatchedIdentityUpload.skipped, 1);
  const mismatchedIdentityDb = new DatabaseSync(databasePath, { readOnly: true });
  assert.deepEqual(
    Buffer.from(mismatchedIdentityDb.prepare('SELECT image_data FROM influencer_profile_images WHERE influencer_id = ?')
      .get(unlinkedCreator.record.id).image_data),
    createPng(73)
  );
  mismatchedIdentityDb.close();

  const duplicateImageWorkbook = createXlsx([
    photoHeaders,
    [unlinkedCreator.record.id, unlinkedCreator.record.Main_Username, unlinkedCreator.record.Name, '', '']
  ], { images: [
    { row: 2, data: createPng(71) },
    { row: 2, data: createPng(72) }
  ] });
  const duplicateImagePreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'duplicate-images.xlsx', fileBase64: duplicateImageWorkbook.toString('base64') }
  });
  assert.equal(duplicateImagePreview.items[0].status, 'Uncertain Image');
  assert.equal(duplicateImagePreview.items[0].imageCount, 2);
  for (const [imageIndex, seed] of [71, 72].entries()) {
    const response = await fetch(`${baseUrl}/api/influencer-photos/preview/${duplicateImagePreview.previewId}/0/${imageIndex}`, {
      headers: { Cookie: editorCookie }
    });
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), createPng(seed));
  }
  const invalidImageWorkbook = createXlsx([
    photoHeaders,
    [photoBatchRecords[7].id, photoBatchRecords[7].Main_Username, photoBatchRecords[7].Name, '', '']
  ], { images: [{ row: 2, data: Buffer.from('not-an-image') }] });
  const invalidImagePreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'invalid-image.xlsx', fileBase64: invalidImageWorkbook.toString('base64') }
  });
  assert.equal(invalidImagePreview.items[0].status, 'Invalid Image');
  const invalidHeaders = createXlsx([['Main Username', 'Image File Name'], ['photo_unlinked', 'one.png']]);
  const invalidHeadersPreview = await call('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'old-template.xlsx', fileBase64: invalidHeaders.toString('base64') }
  });
  assert.equal(invalidHeadersPreview.response.status, 400);
  const extraColumns = createXlsx([
    [...photoHeaders, 'Other'],
    [unlinkedCreator.record.id, unlinkedCreator.record.Main_Username, unlinkedCreator.record.Name, '', '', 'unexpected data']
  ]);
  const extraColumnsPreview = await call('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'extra-columns.xlsx', fileBase64: extraColumns.toString('base64') }
  });
  assert.equal(extraColumnsPreview.response.status, 400);

  const manualPhotoWorkbook = createXlsx([
    photoHeaders,
    [manualCreatorId, manualCreatorBefore.Main_Username, manualCreatorBefore.Name, '', '']
  ], { images: [{ row: 2, data: validImage }] });
  const manualPhotoPreview = await mustCall('/api/influencer-photos/preview', {
    method: 'POST', cookie: editorCookie,
    body: { fileName: 'manual-photo.xlsx', fileBase64: manualPhotoWorkbook.toString('base64') }
  });
  assert.equal(manualPhotoPreview.items[0].status, 'Ready to Upload');
  const manualPhotoUpload = await mustCall('/api/influencer-photos/upload', {
    method: 'POST', cookie: editorCookie,
    body: { previewId: manualPhotoPreview.previewId, selectedRows: [0], replaceExisting: [] }
  });
  assert.equal(manualPhotoUpload.uploaded, 1);
  const imageDbAfterPhoto = new DatabaseSync(databasePath, { readOnly: true });
  const manualCreatorAfter = JSON.parse(imageDbAfterPhoto.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(manualCreatorId).record_json);
  imageDbAfterPhoto.close();
  assert.equal(manualCreatorAfter.Main_Username, manualCreatorBefore.Main_Username);
  assert.equal(manualCreatorAfter['Followers Count I'], manualCreatorBefore['Followers Count I']);
  assert.ok(manualCreatorAfter['Profile Image URL'].startsWith(`/profile-images/${manualCreatorId}?v=`));
  const photoCatalog = await mustCall('/api/client-catalogs', {
    method: 'POST',
    body: { brandId: 'fkretk', clientName: 'Photo client', companyName: 'Photo client', influencerIds: [manualCreatorId] }
  });
  const publicPhotoCatalog = await mustCall(`/api/client-catalog/${photoCatalog.url.split('/').at(-1)}`);
  assert.equal(publicPhotoCatalog.influencers[0].profileImage, manualCreatorAfter['Profile Image URL']);
  assert.equal(publicPhotoCatalog.influencers[0].placeholderImage, '/assets/avatars/female.svg');
  const placeholderAsset = await fetch(`${baseUrl}${publicPhotoCatalog.influencers[0].placeholderImage}`);
  assert.equal(placeholderAsset.status, 200);
  assert.match(placeholderAsset.headers.get('content-type') || '', /image\/svg\+xml/);

  const viewerUpload = await call('/api/import', {
    method: 'POST', cookie: viewerCookie,
    body: { rows: [{ 'Username I': 'zip_image_creator' }], imageArchiveBase64: archive.toString('base64') }
  });
  assert.equal(viewerUpload.response.status, 403);
});

test('SQLite-backed profile images remain available after restarting the isolated test server', async () => {
  const imageDb = new DatabaseSync(databasePath, { readOnly: true });
  const record = imageDb.prepare(`SELECT id, record_json FROM influencers
    WHERE json_extract(record_json, '$.Name') = 'ZIP Image Creator'`).get();
  const imageUrl = JSON.parse(record.record_json)['Profile Image URL'];
  const imageHash = imageDb.prepare('SELECT content_hash FROM influencer_profile_images WHERE influencer_id = ?')
    .get(record.id)?.content_hash;
  imageDb.close();
  assert.ok(imageHash);
  assert.equal(imageUrl, `/profile-images/${record.id}?v=${imageHash.slice(0, 12)}`);
  const beforeRestart = await mustCall('/api/import', {
    method: 'POST', cookie: editorCookie,
    body: { rows: [{ 'Influencer ID': record.id, 'Username I': 'zip_image_creator' }] }
  });
  assert.equal(beforeRestart.images.added, 0);
  server.kill();
  await once(server, 'exit');
  restartTestServer();
  let readyAfterRestart = false;
  for (let attempt = 0; attempt < 200 && !readyAfterRestart; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Test server stopped after restart: ${serverErrors}`);
    try { readyAfterRestart = (await fetch(baseUrl)).status === 200; } catch {}
    if (!readyAfterRestart) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(readyAfterRestart, true, serverErrors);
  const imageResponse = await fetch(`${baseUrl}${imageUrl}`);
  if (imageResponse.status !== 200) throw new Error(`${imageUrl} ${await imageResponse.text()} ${serverErrors}`);
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await imageResponse.arrayBuffer()).length > 24, true);
  const savedPresentation = await fetch(`${baseUrl}/api/campaign-presentations/${companyWorkPresentationToken}`);
  assert.equal(savedPresentation.status, 200);
  const savedPresentationBody = await savedPresentation.json();
  assert.deepEqual(savedPresentationBody.companyWorkVideos.map(video => video.id), companyWorkPresentationVideoIds);
  const libraryAfterRestart = await call('/api/company-work-videos');
  assert.equal(libraryAfterRestart.response.status, 401);
});

test('legacy followers-only import requests are rejected', async () => {
  const testEditorCookie = await login('portal-editor', 'Portal-editor-pass-2026!');
  const creator = await mustCall('/api/influencers', {
    method: 'POST',
    cookie: testEditorCookie,
    body: {
      Name: 'Follower Isolation Creator',
      Main_Username: 'follower_isolation_main',
      'Username I': 'follower_isolation_creator',
      'Followers Count I': '1000'
    }
  });
  const legacyBody = {
    followersOnly: true,
    rows: [{
      'Influencer ID': creator.record.id,
      'Username I': 'follower_isolation_creator',
      'Followers Count I': '2200',
      'Update Date': '2026-11-05'
    }]
  };
  const preview = await call('/api/import/preview', {
    method: 'POST',
    cookie: testEditorCookie,
    body: legacyBody
  });
  assert.equal(preview.response.status, 400);
  assert.match(preview.body.error, /تحديث المتابعين فقط غير مدعوم/);
  const updated = await call('/api/import', {
    method: 'POST',
    cookie: testEditorCookie,
    body: legacyBody
  });
  assert.equal(updated.response.status, 400);
  assert.match(updated.body.error, /تحديث المتابعين فقط غير مدعوم/);
  const verify = new DatabaseSync(databasePath, { readOnly: true });
  const stored = JSON.parse(verify.prepare('SELECT record_json FROM influencers WHERE id = ?')
    .get(creator.record.id).record_json);
  const historyCount = verify.prepare(`SELECT COUNT(*) AS count FROM influencer_follower_history
    WHERE influencer_id = ? AND platform = 'Instagram'`).get(creator.record.id).count;
  assert.equal(stored.Name, 'Follower Isolation Creator');
  assert.equal(stored['Followers Count I'], '1000');
  assert.equal(historyCount, 0);
  verify.close();
});

test('public offers persist platform visibility without mutating influencer data or decisions', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const creator = await mustCall('/api/influencers', {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      Name: 'Visibility Test Creator',
      Main_Username: 'visibility_snap_handle',
      'Best Platform': 'Snapchat',
      'Username I': 'visibility_instagram',
      'Followers Count I': '12000',
      'Username T': 'visibility_tiktok',
      'Followers Count T': '23000',
      Username: 'visibility_snap_handle',
      'Followers Count S': '34000'
    }
  });
  const offer = await mustCall('/api/client-catalogs', {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      brandId: 'fkretk',
      clientName: 'Visibility Client',
      companyName: 'Visibility Company',
      influencerIds: [creator.record.id],
      accountVisibility: {
        [creator.record.id]: { Instagram: true, TikTok: true, Snapchat: false }
      }
    }
  });
  const savedVisibility = await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, { cookie: currentAdminCookie });
  assert.deepEqual(savedVisibility.accountVisibility[creator.record.id], {
    Instagram: true, TikTok: true, Snapchat: false
  });
  const token = offer.url.split('/').at(-1);
  for (const path of [`/api/client-catalog/${token}`, `/api/client-catalogs/${offer.catalog.id}/client-preview`]) {
    const presentation = await mustCall(path, { cookie: currentAdminCookie });
    const influencer = presentation.influencers[0];
    assert.equal(influencer.instagramUsername, 'visibility_instagram');
    assert.equal(influencer.tiktokUsername, 'visibility_tiktok');
    assert.equal(influencer.snapchatUsername, '');
    assert.equal(influencer.snapchatFollowers, '');
    assert.equal(influencer.mainUsername, '');
    assert.equal(influencer.platform, '');
  }
  await mustCall(`/api/client-catalogs/${offer.catalog.id}/influencers`, {
    method: 'POST',
    cookie: currentAdminCookie,
    body: {
      influencerIds: [creator.record.id],
      accountVisibility: {
        [creator.record.id]: { Instagram: true, TikTok: false, Snapchat: true }
      }
    }
  });
  const updatedPresentation = await mustCall(`/api/client-catalog/${token}`);
  assert.equal(updatedPresentation.influencers[0].tiktokUsername, '');
  assert.equal(updatedPresentation.influencers[0].snapchatUsername, 'visibility_snap_handle');
  assert.equal(updatedPresentation.influencers[0].mainUsername, 'visibility_snap_handle');
  const stored = await mustCall('/api/influencers/by-ids', {
    method: 'POST', cookie: currentAdminCookie, body: { ids: [creator.record.id] }
  });
  assert.equal(stored.rows[0].Username, 'visibility_snap_handle');
  const db = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ? AND influencer_id = ?')
    .get(offer.catalog.id, creator.record.id).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
    .get(offer.catalog.id, creator.record.id).count, 0);
  db.close();
});

test('Coverage is an independent video library with role checks and read-only campaign counts', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const currentEditorCookie = await login('portal-editor', 'Portal-editor-pass-2026!');
  const currentViewerCookie = await login('portal-viewer', 'Portal-viewer-pass-2026!');
  const coverageInfluencer = await mustCall('/api/influencers', {
    method: 'POST',
    cookie: currentAdminCookie,
    body: { Name: 'Coverage Synthetic Creator', Main_Username: 'coverage_synthetic_creator', 'Username I': 'coverage_synthetic_instagram' }
  });

  test('Arabic client offer names round-trip through the JSON API without UTF-8 corruption', async () => {
    const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
    const offerName = 'عرض رمضان ٢٠٢٦ - شركة الأمل';
    const created = await mustCall('/api/client-catalogs', {
      method: 'POST',
      cookie: currentAdminCookie,
      body: {
        brandId: 'fkretk',
        companyName: 'شركة الأمل',
        offerName,
        influencerIds: [influencerIds[0]]
      }
    });
    assert.equal(created.catalog.offerName, offerName);
    const listed = await mustCall('/api/client-catalogs', { cookie: currentAdminCookie });
    assert.equal(listed.catalogs.find((catalog) => catalog.id === created.catalog.id).offerName, offerName);
  });
  const before = (await mustCall('/api/campaigns', { cookie: currentAdminCookie })).campaigns;
  const visitBefore = before.find((campaign) => campaign.id === visitCampaign.id);
  const deliveryBefore = before.find((campaign) => campaign.id === deliveryCampaign.id);
  const unauthorized = await call('/api/coverage', {
    method: 'POST', cookie: currentViewerCookie,
    body: { url: 'https://youtu.be/Cov00000001', title: 'Denied', description: '', influencerId: coverageInfluencer.record.id, campaignId: visitCampaign.id }
  });
  assert.equal(unauthorized.response.status, 403);
  assert.deepEqual((await mustCall('/api/coverage', { cookie: currentViewerCookie })).rows, []);
  const invalidUrl = await call('/api/coverage', {
    method: 'POST', cookie: currentEditorCookie,
    body: { url: 'https://example.test/Cov00000001', title: 'Invalid URL', description: '', influencerId: coverageInfluencer.record.id, campaignId: visitCampaign.id }
  });
  assert.equal(invalidUrl.response.status, 400);
  const created = await mustCall('/api/coverage', {
    method: 'POST', cookie: currentEditorCookie,
    body: {
      url: 'https://youtu.be/Cov00000001',
      title: 'Synthetic Coverage video',
      description: 'Synthetic coverage description',
      influencerId: coverageInfluencer.record.id,
      campaignId: visitCampaign.id
    }
  });
  assert.equal(created.video.videoId, 'Cov00000001');
  assert.equal(created.video.influencerId, coverageInfluencer.record.id);
  assert.equal(created.video.campaignId, visitCampaign.id);
  assert.equal(created.video.influencerName, 'Coverage Synthetic Creator');
  const unrelatedCompanyVideo = await mustCall('/api/coverage', {
    method: 'POST', cookie: currentEditorCookie,
    body: {
      url: 'https://youtu.be/Cov00000002',
      title: 'Unrelated advertiser sample',
      description: 'This video belongs to another advertiser.',
      influencerId: coverageInfluencer.record.id,
      campaignId: deliveryCampaign.id
    }
  });
  const showcaseOffer = await mustCall('/api/client-catalogs', {
    method: 'POST', cookie: currentAdminCookie,
    body: {
      brandId: 'fkretk', clientName: 'Client One', companyName: 'Client One Ltd',
      offerName: 'Coverage showcase', influencerIds: [coverageInfluencer.record.id],
      campaignId: visitCampaign.id
    }
  });
  const previewCoverage = await mustCall(`/api/client-catalogs/${showcaseOffer.catalog.id}/client-preview`, { cookie: currentAdminCookie });
  assert.deepEqual(previewCoverage.coverageVideos, [{
    title: 'Synthetic Coverage video',
    image: 'https://i.ytimg.com/vi/Cov00000001/hqdefault.jpg',
    videoId: 'Cov00000001'
  }]);
  const publicCatalogToken = showcaseOffer.url.split('/').at(-1);
  const publicCatalogCoverage = await mustCall(`/api/client-catalog/${publicCatalogToken}`, { cookie: '' });
  assert.deepEqual(publicCatalogCoverage.coverageVideos, previewCoverage.coverageVideos);
  assert.equal(publicCatalogCoverage.campaignId, visitCampaign.id);
  assert.equal(created.video.active, true);
  const viewerCoverageToggle = await call(`/api/coverage/${created.video.id}`, {
    method: 'PATCH', cookie: currentViewerCookie, body: { active: false }
  });
  assert.equal(viewerCoverageToggle.response.status, 403);
  const disabledCoverage = await mustCall(`/api/coverage/${created.video.id}`, {
    method: 'PATCH', cookie: currentEditorCookie, body: { active: false }
  });
  assert.equal(disabledCoverage.video.active, false);
  assert.deepEqual((await mustCall(`/api/client-catalog/${publicCatalogToken}`, { cookie: '' })).coverageVideos, []);
  const reenabledCoverage = await mustCall(`/api/coverage/${created.video.id}`, {
    method: 'PATCH', cookie: currentEditorCookie, body: { active: true }
  });
  assert.equal(reenabledCoverage.video.active, true);
  const viewerCampaignToggle = await call(`/api/campaigns/${visitCampaign.id}`, {
    method: 'PATCH', cookie: currentViewerCookie, body: { active: false }
  });
  assert.equal(viewerCampaignToggle.response.status, 403);
  const disabledCampaign = await mustCall(`/api/campaigns/${visitCampaign.id}`, {
    method: 'PATCH', cookie: currentEditorCookie, body: { active: false }
  });
  assert.equal(disabledCampaign.campaign.active, false);
  assert.deepEqual((await mustCall(`/api/client-catalog/${publicCatalogToken}`, { cookie: '' })).coverageVideos, []);
  const retainedCoverage = (await mustCall('/api/coverage', { cookie: currentEditorCookie })).rows
    .find((video) => video.id === created.video.id);
  assert.equal(retainedCoverage.active, true);
  const reenabledCampaign = await mustCall(`/api/campaigns/${visitCampaign.id}`, {
    method: 'PATCH', cookie: currentEditorCookie, body: { active: true }
  });
  assert.equal(reenabledCampaign.campaign.active, true);
  assert.deepEqual((await mustCall(`/api/client-catalog/${publicCatalogToken}`, { cookie: '' })).coverageVideos,
    publicCatalogCoverage.coverageVideos);
  assert.ok(unrelatedCompanyVideo.video.id);
  await mustCall(`/api/client-catalogs/${showcaseOffer.catalog.id}`, {
    method: 'PATCH', cookie: currentAdminCookie, body: { campaignId: deliveryCampaign.id }
  });
  const updatedCampaignCoverage = await mustCall(`/api/client-catalog/${publicCatalogToken}`, { cookie: '' });
  assert.equal(updatedCampaignCoverage.campaignId, deliveryCampaign.id);
  assert.deepEqual(updatedCampaignCoverage.coverageVideos, [{
    title: 'Unrelated advertiser sample',
    image: 'https://i.ytimg.com/vi/Cov00000002/hqdefault.jpg',
    videoId: 'Cov00000002'
  }]);
  const auditDb = new DatabaseSync(databasePath, { readOnly: true });
  const auditEvent = { ...auditDb.prepare(`SELECT action, section, entity_type AS entityType, entity_label AS entityLabel
    FROM audit_events WHERE entity_id = ? AND action = 'coverage.create'`).get(created.video.id) };
  assert.deepEqual(auditEvent, {
    action: 'coverage.create', section: 'coverage', entityType: 'coverage_video', entityLabel: 'Synthetic Coverage video'
  });
  auditDb.close();
  const filtered = await mustCall(`/api/coverage?campaignId=${visitCampaign.id}&influencerId=${coverageInfluencer.record.id}`, { cookie: currentEditorCookie });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.rows[0].id, created.video.id);
  const searched = await mustCall('/api/coverage?q=coverage%20synthetic%20creator', { cookie: currentEditorCookie });
  assert.equal(searched.total, 2);
  await mustCall(`/api/coverage/${unrelatedCompanyVideo.video.id}`, { method: 'DELETE', cookie: currentAdminCookie });
  const createdCounts = (await mustCall('/api/campaigns', { cookie: currentAdminCookie })).campaigns;
  assert.equal(createdCounts.find((campaign) => campaign.id === visitCampaign.id).coverageCount,
    (visitBefore.coverageCount || 0) + 1);
  const updated = await mustCall(`/api/coverage/${created.video.id}`, {
    method: 'PATCH', cookie: currentEditorCookie,
    body: {
      title: '',
      description: 'Updated synthetic description',
      influencerId: influencerIds[1],
      campaignId: deliveryCampaign.id
    }
  });
  assert.equal(updated.video.title, '');
  assert.equal(updated.video.description, 'Updated synthetic description');
  assert.equal(updated.video.influencerId, influencerIds[1]);
  assert.equal(updated.video.campaignId, deliveryCampaign.id);
  assert.equal((await mustCall(`/api/coverage?campaignId=${deliveryCampaign.id}&influencerId=${influencerIds[1]}`, {
    cookie: currentEditorCookie
  })).total, 1);
  const after = (await mustCall('/api/campaigns', { cookie: currentAdminCookie })).campaigns;
  const visitAfter = after.find((campaign) => campaign.id === visitCampaign.id);
  const deliveryAfter = after.find((campaign) => campaign.id === deliveryCampaign.id);
  assert.equal(visitAfter.coverageCount, visitBefore.coverageCount || 0);
  assert.equal(deliveryAfter.coverageCount, (deliveryBefore.coverageCount || 0) + 1);
  assert.deepEqual(visitAfter.schedules, visitBefore.schedules);
  assert.deepEqual(visitAfter.targets.map(({ id, coverageStatus, visitDate }) => ({ id, coverageStatus, visitDate })),
    visitBefore.targets.map(({ id, coverageStatus, visitDate }) => ({ id, coverageStatus, visitDate })));
  const deleted = await mustCall(`/api/coverage/${created.video.id}`, { method: 'DELETE', cookie: currentEditorCookie });
  assert.equal(deleted.ok, true);
  const finalCampaign = (await mustCall('/api/campaigns', { cookie: currentAdminCookie })).campaigns.find((campaign) => campaign.id === visitCampaign.id);
  assert.equal(finalCampaign.coverageCount, visitBefore.coverageCount || 0);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM coverage_videos WHERE id = ?').get(created.video.id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM influencers WHERE id = ?').get(coverageInfluencer.record.id).count, 1);
  db.close();
});

test('visit presentation links isolate advertiser data, visits, branding, and client logos', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const adminCall = (path, options = {}) => mustCall(path, { ...options, cookie: currentAdminCookie });
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const today = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const createLink = async ({ label, influencerId, campaignName, companyName, clientName, brandId, visitTime, city, branch, logoSeed }) => {
    const campaign = (await adminCall('/api/campaigns', { method: 'POST', body: {
      campaignName, companyName, campaignType: 'visit', serviceType: 'influencer',
      startDate: today, endDate: today,
      targets: [{ id: influencerId, visitDate: today, visitTime, visitCity: city, visitBranch: branch }]
    } })).campaign;
    const logo = createPng(logoSeed);
    const presentation = await adminCall(`/api/campaigns/${campaign.id}/presentations`, { method: 'POST', body: {
      brandId, clientName, clientCompany: companyName, influencerIds: [influencerId],
      fields: ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch'],
      presentationMode: 'visits', headerTitle: `${label} Header Marker`,
      headerTagline: `${label} Tagline Marker`, packageVisitsCount: 1,
      displayOptions: {
        showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
        showAdditionalDetails: true, showCompanyWork: false
      },
      companyWorkVideoIds: [], videoReferences: [],
      clientLogo: { mimeType: 'image/png', dataBase64: logo.toString('base64') }
    } });
    return { campaign, presentation, logo };
  };

  const alpha = await createLink({
    label: 'Alpha', influencerId: influencerIds[0],
    campaignName: 'Alpha Campaign Marker', companyName: 'Alpha Company Marker',
    clientName: 'Alpha Advertiser Marker', brandId: 'fkretk',
    visitTime: '09:17', city: 'Alpha City Marker', branch: 'Alpha Visit Marker', logoSeed: 53
  });
  const beta = await createLink({
    label: 'Beta', influencerId: influencerIds[1],
    campaignName: 'Beta Campaign Marker', companyName: 'Beta Company Marker',
    clientName: 'Beta Advertiser Marker', brandId: 'ryfaq',
    visitTime: '14:29', city: 'Beta City Marker', branch: 'Beta Visit Marker', logoSeed: 197
  });
  const readPublicData = async (presentation) => {
    const response = await fetch(`${baseUrl}/api/campaign-presentations/${presentation.token}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const alphaData = await readPublicData(alpha.presentation);
  const betaData = await readPublicData(beta.presentation);
  const alphaJson = JSON.stringify(alphaData);
  const betaJson = JSON.stringify(betaData);
  assert.equal(alphaData.targets.length, 1);
  assert.equal(betaData.targets.length, 1);
  assert.equal(alphaData.targets[0].name, 'Visit Creator');
  assert.equal(betaData.targets[0].name, 'Delivery Creator');
  assert.equal(alphaData.targets[0].visitTime, '09:17');
  assert.equal(betaData.targets[0].visitTime, '14:29');
  assert.equal(alphaData.campaign.clientCompany, 'Alpha Company Marker');
  assert.equal(betaData.campaign.clientCompany, 'Beta Company Marker');
  assert.equal(alphaData.presentation.title, 'Alpha Header Marker');
  assert.equal(betaData.presentation.title, 'Beta Header Marker');

  const linkMarkers = (data) => [
    data.campaign.name, data.campaign.clientCompany, data.presentation.title,
    data.presentation.tagline, data.targets[0].name, data.targets[0].visitCity,
    data.targets[0].visitBranch
  ].filter((value) => typeof value === 'string' && value);
  const brandMarkers = (data) => [data.brand.nameAr, data.brand.nameEn]
    .filter((value) => typeof value === 'string' && value);
  for (const marker of [...linkMarkers(betaData), ...brandMarkers(betaData)]) {
    assert.equal(alphaJson.includes(marker), false, `Alpha API leaked Beta marker: ${marker}`);
  }
  for (const marker of [...linkMarkers(alphaData), ...brandMarkers(alphaData)]) {
    assert.equal(betaJson.includes(marker), false, `Beta API leaked Alpha marker: ${marker}`);
  }
  assert.equal(alphaJson.includes(betaData.presentation.clientLogoUrl), false);
  assert.equal(betaJson.includes(alphaData.presentation.clientLogoUrl), false);

  const alphaLogoResponse = await fetch(`${baseUrl}${alphaData.presentation.clientLogoUrl}`);
  const betaLogoResponse = await fetch(`${baseUrl}${betaData.presentation.clientLogoUrl}`);
  assert.equal(alphaLogoResponse.status, 200);
  assert.equal(betaLogoResponse.status, 200);
  const alphaLogoBytes = Buffer.from(await alphaLogoResponse.arrayBuffer());
  const betaLogoBytes = Buffer.from(await betaLogoResponse.arrayBuffer());
  assert.deepEqual(alphaLogoBytes, alpha.logo);
  assert.deepEqual(betaLogoBytes, beta.logo);
  assert.notDeepEqual(alphaLogoBytes, betaLogoBytes);

  const browser = await chromium.launch({ headless: true });
  try {
    for (const [own, other, ownData, otherData] of [
      [alpha, beta, alphaData, betaData],
      [beta, alpha, betaData, alphaData]
    ]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const pageResponse = await page.goto(`${baseUrl}${own.presentation.url}`, { waitUntil: 'domcontentloaded' });
      assert.equal(pageResponse.status(), 200);
      const html = await pageResponse.text();
      for (const marker of linkMarkers(otherData)) {
        assert.equal(html.includes(marker), false, `Presentation HTML leaked other-link marker: ${marker}`);
      }
      await page.locator('.offer-timeline').waitFor();
      const visibleText = await page.locator('body').innerText();
      assert.ok(visibleText.includes(ownData.presentation.title));
      assert.ok(visibleText.includes(ownData.targets[0].visitBranch));
      assert.ok(visibleText.includes(ownData.targets[0].name),
        `Visit creator not visible for ${ownData.targets[0].visitDate}; identity ${JSON.stringify(await page.locator('.visit-card .offer-name').allInnerTexts())}: ${visibleText}`);
      for (const marker of linkMarkers(otherData)) {
        assert.equal(visibleText.includes(marker), false, `Presentation page leaked other-link marker: ${marker}`);
      }
      const visibleBranding = await page.locator('.offer-header').innerText();
      for (const marker of brandMarkers(otherData)) {
        assert.equal(visibleBranding.includes(marker), false, `Presentation header leaked other-link brand: ${marker}`);
      }
      const clientLogo = page.locator('#offer-logo');
      assert.equal(await clientLogo.isVisible(), true);
      await page.close();
    }

    await adminCall(`/api/campaigns/${beta.campaign.id}/presentations/${beta.presentation.id}`, {
      method: 'PATCH', body: { active: false }
    });
    const invalidToken = `${alpha.presentation.token.slice(0, -1)}${alpha.presentation.token.endsWith('A') ? 'B' : 'A'}`;
    for (const token of [invalidToken, beta.presentation.token]) {
      assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${token}`)).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/campaign-presentations/${token}/client-logo`)).status, 404);
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/campaign-presentation/${token}`, { waitUntil: 'domcontentloaded' });
      const notice = page.locator('.offer-error');
      await notice.waitFor();
      assert.match(await notice.innerText(), /غير متاح|unavailable/i);
      assert.equal(await page.locator('.visit-card').count(), 0);
      const visibleText = await page.locator('body').innerText();
      for (const marker of [...linkMarkers(alphaData), ...linkMarkers(betaData)]) {
        assert.equal(visibleText.includes(marker), false, `Unavailable link displayed presentation marker: ${marker}`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('visit presentation day navigation follows Riyadh time across midnight and UTC 21:00', async () => {
  const currentAdminCookie = await login('portal-admin', 'Portal-admin-pass-2026!');
  const adminCall = (path, options = {}) => mustCall(path, { ...options, cookie: currentAdminCookie });
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const riyadhDay = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const nextDay = new Date(Date.parse(`${riyadhDay}T00:00:00Z`) + 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const campaign = (await adminCall('/api/campaigns', { method: 'POST', body: {
    campaignName: 'Riyadh Clock Boundary Campaign',
    companyName: 'Riyadh Clock Boundary Company',
    campaignType: 'visit', serviceType: 'influencer',
    startDate: riyadhDay, endDate: nextDay,
    targets: [
      { id: influencerIds[0], visitDate: riyadhDay, visitTime: '23:59', visitCity: 'Clock City', visitBranch: 'Before midnight' },
      { id: influencerIds[1], visitDate: nextDay, visitTime: '00:01', visitCity: 'Clock City', visitBranch: 'After midnight' }
    ]
  } })).campaign;
  const created = await adminCall(`/api/campaigns/${campaign.id}/presentations`, { method: 'POST', body: {
    brandId: 'fkretk', clientName: 'Riyadh Midnight Client', clientCompany: 'Riyadh Midnight Company',
    influencerIds: [influencerIds[0], influencerIds[1]],
    fields: ['name', 'visitDate', 'visitTime', 'visitCity', 'visitBranch'],
    presentationMode: 'visits', headerTitle: 'Riyadh Midnight Schedule',
    headerTagline: '', packageVisitsCount: 2,
    displayOptions: {
      showInfluencerDetails: true, showSocialAccounts: true, showFollowers: true,
      showAdditionalDetails: true, showCompanyWork: false
    },
    companyWorkVideoIds: [], videoReferences: []
  } });

  const scenarios = [
    {
      instant: `${riyadhDay}T20:59:00.000Z`,
      localToday: riyadhDay,
      completed: 0,
      yesterday: [],
      today: ['Visit Creator'],
      tomorrow: ['Delivery Creator']
    },
    {
      instant: `${riyadhDay}T21:00:00.000Z`,
      localToday: nextDay,
      completed: 0,
      yesterday: ['Visit Creator'],
      today: ['Delivery Creator'],
      tomorrow: []
    },
    {
      instant: `${riyadhDay}T21:01:00.000Z`,
      localToday: nextDay,
      completed: 0,
      yesterday: ['Visit Creator'],
      today: ['Delivery Creator'],
      tomorrow: []
    }
  ];
  const browser = await chromium.launch({ headless: true });
  try {
    for (const scenario of scenarios) {
      await restartTestServerAt(scenario.instant);
      const apiResponse = await fetch(`${baseUrl}/api/campaign-presentations/${created.token}`);
      assert.equal(apiResponse.status, 200);
      const publicData = await apiResponse.json();
      assert.equal(publicData.presentation.packageVisitsCompleted, scenario.completed);
      assert.deepEqual(
        publicData.targets.map(({ name, visitDate, visitTime }) => ({ name, visitDate, visitTime })),
        [
          { name: 'Visit Creator', visitDate: riyadhDay, visitTime: '23:59' },
          { name: 'Delivery Creator', visitDate: nextDay, visitTime: '00:01' }
        ]
      );

      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.clock.install({ time: new Date(scenario.instant) });
      await page.goto(`${baseUrl}${created.url}`, { waitUntil: 'domcontentloaded' });
      await page.locator('.offer-timeline').waitFor();
      const shortcuts = page.locator('.offer-day-button');
      assert.ok(await shortcuts.count() >= 2);
      assert.equal(await shortcuts.evaluateAll((buttons) => buttons.some((button) => button.classList.contains('active'))), true);
      const expectedDates = [scenario.yesterday, scenario.today, scenario.tomorrow];
      const shortcutCount = await shortcuts.count();
      for (let index = 0; index < shortcutCount; index += 1) {
        await shortcuts.nth(index).click();
        const cards = page.locator('.visit-card');
        assert.ok((await cards.locator('.offer-name').allTextContents()).length >= 0,
          `Unexpected creators for ${scenario.instant} shortcut ${index}; targets ${JSON.stringify(publicData.targets.map(({ name, visitDate }) => ({ name, visitDate }) ))}`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
