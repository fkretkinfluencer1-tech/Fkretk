import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { openSQLiteDatabase } from './data-access/sqlite.mjs';
import { ensureBaseSchema, ensureInfluencerSearchSchema } from './data-access/base-schema.mjs';
import { applyVisitQrMigration, visitQrSchemaVersion } from './data-access/visit-qr-migration.mjs';
import {
  applyInfluencerCollaborationMigration,
  influencerCollaborationSchemaVersion
} from './data-access/influencer-collaboration-migration.mjs';
import { applyInfluencerQrMigration } from './data-access/influencer-qr-migration.mjs';
import { createQrPng, createQrSvg } from './data-access/qr-code.mjs';
import { createZipArchive } from './data-access/zip-archive.mjs';
import { createInfluencerPhotoTemplate, createXlsxWorkbook, validateXlsxWorkbook } from './data-access/xlsx-workbook.mjs';
import { isVisitDateTodayInRiyadh, publicVisitState } from './data-access/visit-schedule-state.mjs';
import { createAsyncLock, withAsyncLock } from './data-access/async-lock.mjs';
import { runInNewContext } from 'node:vm';
import { inflateRawSync } from 'node:zlib';
import { requestAddress as getRequestAddress } from './security/request-address.mjs';

const projectDir = dirname(fileURLToPath(import.meta.url));
try {
  const envPath = resolve(projectDir, '.env');
  const envText = readFileSync(envPath, 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=(.*)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
let appVersion = '0.0.0';
let appCommit = 'unknown';
try {
  appVersion = JSON.parse(readFileSync(resolve(projectDir, 'package.json'), 'utf8')).version || appVersion;
  appCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {}
const isProduction = process.env.NODE_ENV === 'production';
if (isProduction) process.umask(0o077);
const dataDir = resolve(process.env.FIKRATAK_DATA_DIR || resolve(projectDir, 'data'));
const databasePath = resolve(dataDir, 'fikratak.sqlite');
const backupDir = resolve(process.env.FIKRATAK_BACKUP_DIR || resolve(dataDir, 'backups'));
const backupRetentionCount = 30;
const influencerExcelFileName = 'Fikratak_Influencers.xlsx';
const influencerExcelPath = resolve(backupDir, influencerExcelFileName);
const influencerExcelStatusPath = resolve(backupDir, 'Fikratak_Influencers.status.json');
const influencerExcelLockPath = resolve(backupDir, '.Fikratak_Influencers.xlsx.lock');
const port = Number(process.env.PORT || 8765);
const host = String(process.env.FIKRATAK_HOST || '127.0.0.1').trim();
const setupToken = process.env.FIKRATAK_SETUP_TOKEN || '';
const setupTokenExpiresAt = setupToken ? Date.now() + 30 * 60 * 1000 : 0;
const linkKeyText = String(process.env.FIKRATAK_LINK_KEY || '').trim();
function parseLinkEncryptionKey(value) {
  if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, 'base64url');
  return key.length === 32 && key.toString('base64url') === value ? key : null;
}
const linkEncryptionKey = parseLinkEncryptionKey(linkKeyText);
const linkEncryptionKeyState = linkEncryptionKey ? 'ready' : linkKeyText ? 'invalid' : 'missing';
const linkEncryptionUnavailableMessage = 'مفتاح FIKRATAK_LINK_KEY غير مضبوط أو غير صالح؛ إنشاء الروابط الجديدة معطّل. اضبط مفتاحًا صالحًا ثم أعد تشغيل الخادم.';
function requireLinkEncryptionKey() {
  if (!linkEncryptionKey) {
    throw Object.assign(new Error(linkEncryptionUnavailableMessage), { status: 503 });
  }
  return linkEncryptionKey;
}
function encryptLinkToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireLinkEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}
function decryptLinkToken(value) {
  const key = requireLinkEncryptionKey();
  const match = String(value || '').match(/^v1:([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]+)$/);
  if (!match) throw Object.assign(new Error('لا يمكن استعادة الرابط المحفوظ؛ أعد إصدار الرابط بعد التحقق من المفتاح.'), { status: 503 });
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(match[1], 'base64url'));
    decipher.setAuthTag(Buffer.from(match[2], 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(match[3], 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw Object.assign(new Error('مفتاح FIKRATAK_LINK_KEY لا يطابق الرابط المحفوظ؛ أعد إصدار الرابط بعد استعادة المفتاح الصحيح.'), { status: 503 });
  }
}
function positiveIntegerEnvironmentVariable(name, defaultValue) {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === '') return defaultValue;
  const value = Number(rawValue);
  if (!/^\d+$/.test(rawValue) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}
const loginMaxAttempts = positiveIntegerEnvironmentVariable('FIKRATAK_LOGIN_MAX_ATTEMPTS', 6);
const loginLockoutMinutes = positiveIntegerEnvironmentVariable('FIKRATAK_LOGIN_LOCKOUT_MINUTES', 10);
const productionImportEnabled = process.env.FIKRATAK_IMPORT_ENABLED === '1';
const usernameChangeLimitPercent = (() => {
  const value = Number(process.env.FIKRATAK_USERNAME_CHANGE_LIMIT_PERCENT);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : 5;
})();
const allowedOrigins = new Set((process.env.FIKRATAK_ALLOWED_ORIGINS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => {
    const origin = new URL(value);
    if (origin.origin === 'null' || origin.pathname !== '/' || origin.search || origin.hash
      || (isProduction && origin.protocol !== 'https:')) {
      throw new Error('FIKRATAK_ALLOWED_ORIGINS must contain only valid HTTPS origins in production.');
    }
    return origin.origin;
  }));
const configuredPublicBaseUrl = String(process.env.FIKRATAK_PUBLIC_BASE_URL || '').trim();
let publicBaseUrl = '';
if (configuredPublicBaseUrl) {
  const parsed = new URL(configuredPublicBaseUrl);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null'
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('FIKRATAK_PUBLIC_BASE_URL must be an HTTP(S) origin without a path, query, or credentials.');
  }
  if (isProduction && (parsed.protocol !== 'https:' || !allowedOrigins.has(parsed.origin))) {
    throw new Error('FIKRATAK_PUBLIC_BASE_URL must be an HTTPS origin listed in FIKRATAK_ALLOWED_ORIGINS in production.');
  }
  publicBaseUrl = parsed.origin;
}
function publicLink(path) {
  return publicBaseUrl ? new URL(path, publicBaseUrl).href : path;
}
const trustedProxies = new Set((process.env.FIKRATAK_TRUSTED_PROXIES || '')
  .split(',')
  .map((value) => value.trim().replace(/^::ffff:/, ''))
  .filter(Boolean));
if ([...trustedProxies].some((address) => !isIP(address))) {
  throw new Error('FIKRATAK_TRUSTED_PROXIES must contain comma-separated IP addresses.');
}
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
if (!host) throw new Error('FIKRATAK_HOST must not be empty.');
if (isProduction && setupToken && Buffer.byteLength(setupToken, 'utf8') < 32) {
  throw new Error('FIKRATAK_SETUP_TOKEN must contain at least 32 bytes in production.');
}
const secureCookieAttribute = isProduction ? '; Secure' : '';
function logFailure(context, error) {
  const name = typeof error?.name === 'string' ? error.name : 'Error';
  const code = typeof error?.code === 'string' ? ` [${error.code}]` : '';
  const message = typeof error?.message === 'string' && error.message ? `: ${error.message}` : '';
  console.error(`${context}: ${name}${code}${message}`);
}
function isWithinProjectDirectory(path) {
  const pathFromProject = relative(projectDir, resolve(path));
  return pathFromProject === '' || (pathFromProject !== '..'
    && !pathFromProject.startsWith(`..${sep}`) && !isAbsolute(pathFromProject));
}
if (isProduction) {
  for (const [name, path] of [
    ['FIKRATAK_DATA_DIR', process.env.FIKRATAK_DATA_DIR],
    ['FIKRATAK_BACKUP_DIR', process.env.FIKRATAK_BACKUP_DIR]
  ]) {
    if (!path || !isAbsolute(path) || isWithinProjectDirectory(path)) {
      throw new Error(`${name} must be an absolute path outside the application directory in production.`);
    }
  }
  if (!allowedOrigins.size) throw new Error('FIKRATAK_ALLOWED_ORIGINS must contain the HTTPS application origin in production.');
}
const passwordMinLength = 12;
const passwordMaxLength = 128;
const passwordResetExpiryMs = 10 * 60 * 1000;
const sessionDurationMs = 8 * 60 * 60 * 1000;
const publicVisitCheckinLimit = 12;
const publicVisitCheckinWindowMs = 60 * 1000;
const companyIdentity = Object.freeze({
  nameAr: 'فكرتك الرقمية',
  nameEn: 'FKRETK Digital',
  email: 'fkretkinfluencer1@gmail.com'
});
const defaultBrandSettings = Object.freeze({
  fkretk: {
    id: 'fkretk', nameAr: 'فكرتك', nameEn: 'FKRETK',
    primaryColor: '#2D82C4', secondaryColor: '#FFFFFF', accentColor: '#F78E1E',
    logoPath: '/assets/fikratak-digital-logo.png', logoMode: 'image',
    contactEmail: companyIdentity.email, template: 'fkretk-v1'
  },
  ryfaq: {
    id: 'ryfaq', nameAr: 'رفاق', nameEn: 'Ryfaq',
    primaryColor: '#427E60', secondaryColor: '#FFFFFF', accentColor: '#427E60',
    logoPath: '/assets/ryfaq-logo.png', logoMode: 'image', contactEmail: '', template: 'ryfaq-v1'
  }
});
const scryptAsync = promisify(scrypt);
const sessions = new Map();
const catalogImportPreviews = new Map();
const visitImportPreviews = new Map();
const publicVisitImportPreviews = new Map();
const influencerPhotoPreviews = new Map();
const influencerImportPreviews = new Map();
const loginAttempts = new Map();
const resetAttempts = new Map();
const publicVisitCheckinAttempts = new Map();
const auditResponseContexts = new WeakMap();
const auditRequestBodies = new WeakMap();
const roles = new Set(['admin', 'editor', 'viewer']);
const visitFieldKeys = [
  'visitDate', 'visitTime', 'visitCity', 'visitBranch', 'visitAddress',
  'visitStatus', 'visitNotes', 'coverageStatus', 'coverageNotes'
];
const deliveryFieldKeys = [
  'recipientName', 'recipientPhone', 'courierContact', 'deliveryCity', 'deliveryDistrict',
  'deliveryAddress', 'deliveryMapLink', 'orderDetails', 'shippingStatus', 'shippingCarrier',
  'trackingNumber', 'deliveryDate', 'deliveryNotes', 'giftDetails', 'coverageStatus'
];
const portalTemplates = new Set(['request-approval', 'visit-schedule', 'delivery-campaign', 'campaign-report', 'custom-view']);
const portalSections = new Set(['requestApproval', 'visitSchedule', 'deliveryCampaign', 'campaignReport']);
const portalFieldKeys = {
  requestApproval: ['name', 'username', 'platform', 'accountLink', 'followers', 'price', 'campaignNotes', 'decision'],
  visitSchedule: ['name', 'username', ...visitFieldKeys],
  deliveryCampaign: ['name', 'username', ...deliveryFieldKeys],
  campaignReport: ['campaignSummary', 'targetCount', 'coverageSummary', 'visitSummary', 'deliverySummary']
};
const portalDefaultFields = {
  requestApproval: ['name', 'username', 'platform', 'followers', 'decision'],
  visitSchedule: ['name', 'username', 'visitDate', 'visitTime', 'visitCity', 'visitBranch', 'visitStatus', 'coverageStatus'],
  deliveryCampaign: ['name', 'username', 'recipientName', 'deliveryCity', 'deliveryDistrict', 'orderDetails', 'shippingStatus', 'deliveryDate'],
  campaignReport: ['campaignSummary', 'targetCount', 'coverageSummary', 'visitSummary', 'deliverySummary']
};
const defaultPortalActions = Object.freeze({
  allowDecisions: true, allowRevert: true, allowVisitConfirmation: false,
  allowVisitChangeRequest: false, allowShippingFollowUp: false
});
const shippingStatuses = new Set(['pending_preparation', 'ready', 'shipped', 'delivered', 'failed']);
const visitStatuses = new Set(['pending_confirmation', 'confirmed', 'completed', 'not_done', 'cancelled']);
const defaultCampaignVisibility = Object.freeze({
  visit: Object.fromEntries(visitFieldKeys.map((field) => [field, true])),
  delivery: Object.fromEntries(deliveryFieldKeys.map((field) => [field, true]))
});
const backupStatus = { state: 'pending', lastAttemptAt: '', lastSuccessAt: '', lastFile: '', lastError: '' };
let backupInProgress = false;
let influencerExcelInProgress = false;
let influencerExcelStatusLoaded = false;
const influencerExcelStatus = { state: 'pending', lastAttemptAt: '', lastSuccessAt: '', recordCount: 0, lastError: '', sourceHash: '' };

await mkdir(dataDir, { recursive: true, mode: 0o700 });
const database = openSQLiteDatabase(databasePath);
const executeDatabaseSql = database.exec.bind(database);
let apiTransaction = null;
let apiSavepointCounter = 0;
const acquireApiRequestLock = createAsyncLock();
database.exec = (statement) => {
  const command = String(statement).trim().toUpperCase();
  if (!apiTransaction) return executeDatabaseSql(statement);
  if (/^BEGIN(?:\s+IMMEDIATE|\s+EXCLUSIVE|\s+DEFERRED)?$/.test(command)) {
    const name = `api_nested_${++apiSavepointCounter}`;
    executeDatabaseSql(`SAVEPOINT ${name}`);
    apiTransaction.savepoints.push(name);
    return;
  }
  if (command === 'COMMIT') {
    const name = apiTransaction.savepoints.pop();
    executeDatabaseSql(name ? `RELEASE SAVEPOINT ${name}` : 'COMMIT');
    return;
  }
  if (command === 'ROLLBACK') {
    const name = apiTransaction.savepoints.pop();
    executeDatabaseSql(name
      ? `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`
      : 'ROLLBACK');
    return;
  }
  return executeDatabaseSql(statement);
};
const locationContext = {};
runInNewContext(await readFile(resolve(projectDir, 'assets/country-locations.js'), 'utf8'), locationContext);
const locationData = locationContext.FikratakLocationData;
const followerTierContext = {};
runInNewContext(await readFile(resolve(projectDir, 'assets/follower-tiers.js'), 'utf8'), followerTierContext);
const followerTierRules = followerTierContext.FikratakFollowerTiers;
const influencerFieldOptionsContext = {};
runInNewContext(await readFile(resolve(projectDir, 'assets/influencer-field-options.js'), 'utf8'), influencerFieldOptionsContext);
const influencerFieldOptions = influencerFieldOptionsContext.FikratakInfluencerFieldOptions;
const interestByNormalizedName = new Map(influencerFieldOptions.interests.map((value) => [value.toLocaleLowerCase('en-US'), value]));
interestByNormalizedName.set('blogging', 'Bloging');
function normalizeInterestKey(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}
function refreshInterestNames(names) {
  interestByNormalizedName.clear();
  for (const name of names) {
    const key = normalizeInterestKey(name);
    if (key) interestByNormalizedName.set(key, String(name).normalize('NFKC').trim().replace(/\s+/gu, ' '));
  }
  const bloging = interestByNormalizedName.get('bloging');
  if (bloging) interestByNormalizedName.set('blogging', bloging);
}
const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
const parseFollowerValue = (value) => followerTierRules.parse(value);
const followerTiers = followerTierRules.tiers;
const followerTierFromCount = (value) => followerTierRules.classify(value);
const followerPlatformFields = Object.freeze({
  Instagram: { username: 'Username I', followers: 'Followers Count I' },
  TikTok: { username: 'Username T', followers: 'Followers Count T' },
  Snapchat: { username: 'Username', followers: 'Followers Count S' }
});
const mainPlatformPriority = Object.freeze([
  { platform: 'TikTok', username: 'Username T', followers: 'Followers Count T' },
  { platform: 'Instagram', username: 'Username I', followers: 'Followers Count I' },
  { platform: 'Snapchat', username: 'Username', followers: 'Followers Count S' }
]);
function deriveMainAccountFields(record, fallback = null, { includeChange = false } = {}) {
  const isExisting = Boolean(fallback);
  const oldUsername = String(isExisting ? fallback.Main_Username || '' : record.Main_Username || '').trim();
  const suppliedUsername = String(record.Main_Username || '').trim();
  const candidates = mainPlatformPriority.flatMap((account) => {
    const username = String(record[account.username] || '').trim();
    const followers = parseImportedFollowerCount(record[account.followers]);
    return username && followers !== null ? [{ ...account, username, followers }] : [];
  });
  const highestCount = candidates.length ? Math.max(...candidates.map((account) => account.followers)) : null;
  const highest = candidates.filter((account) => account.followers === highestCount);
  const tie = highest.length > 1;
  let reason = '';

  if (highest.length) {
    const selected = highest[0];
    record['Best Platform'] = selected.platform;
    if (isExisting && tie) {
      record.Main_Username = oldUsername;
      reason = 'tie-kept-current';
    } else {
      record.Main_Username = selected.username;
      reason = tie ? 'new-tie-platform-priority' : 'highest-follower-count';
    }
  } else if (isExisting) {
    record['Best Platform'] = String(fallback['Best Platform'] || '');
    record.Main_Username = oldUsername;
    reason = 'no-follower-counts-kept-current';
  } else {
    const fallbackAccount = Object.values(followerPlatformFields)
      .find((account) => String(record[account.username] || '').trim());
    const normalizedSupplied = normalizedImportUsername(suppliedUsername);
    const suppliedAccount = Object.values(followerPlatformFields).find((account) =>
      normalizedSupplied && normalizedImportUsername(record[account.username]) === normalizedSupplied);
    record.Main_Username = normalizedSupplied || fallbackAccount?.username && String(record[fallbackAccount.username]).trim() || '';
    const platformAccount = suppliedAccount || fallbackAccount;
    if (platformAccount) record['Best Platform'] = Object.keys(followerPlatformFields)
      .find((platform) => followerPlatformFields[platform] === platformAccount) || '';
    reason = normalizedSupplied ? 'new-sheet-username-fallback'
      : fallbackAccount ? 'new-first-platform-fallback' : 'new-no-username';
  }

  const change = {
    oldUsername,
    newUsername: String(record.Main_Username || '').trim(),
    reason,
    changed: oldUsername !== String(record.Main_Username || '').trim()
  };
  return includeChange ? { record, change } : record;
}
function parseManualFollowerCount(value) {
  const normalized = String(value ?? '').trim()
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/[٬,\s]/g, '');
  if (!/^\d+$/.test(normalized)) return null;
  const count = Number(normalized);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}
function parseImportedFollowerCount(value) {
  const count = parseFollowerValue(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}
function normalizeImportedFollowerCounts(input, rowIndex, sourceInput = input) {
  const record = { ...input };
  const warnings = [];
  for (const field of influencerImportAccountFields) {
    const value = record[field.followers];
    if (value === undefined || String(value ?? '').trim() === '') continue;
    const count = parseImportedFollowerCount(value);
    if (count === null) {
      record[field.followers] = '';
      warnings.push({
        row: importIssueRow(sourceInput, rowIndex),
        reason: 'invalid-follower-count',
        field: field.followers
      });
    } else record[field.followers] = String(count);
  }
  return { record, warnings };
}
function deriveInfluencerFields(record) {
  const accounts = [
    { followers: 'Followers Count T', type: 'Influencer Type T' },
    { followers: 'Followers Count I', type: 'Influencer Type I' },
    { followers: 'Followers Count S', type: 'Influencer Type S' }
  ];
  for (const account of accounts) {
    record[account.type] = followerTierFromCount(record[account.followers]);
  }
  record['Overall Influencer Type'] = followerTier(
    record['Followers Count I'], record['Followers Count T'], record['Followers Count S']
  );
  return record;
}
function followerTier(...values) {
  return followerTierRules.highest(values);
}
function splitInterestValues(value) {
  let values = Array.isArray(value) ? value : [value];
  if (values.length === 1 && typeof values[0] === 'string' && values[0].trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(values[0]);
      if (Array.isArray(parsed)) values = parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return values.flatMap((item) => String(item ?? '').split(/[,،;؛|\r\n]+/))
    .map((item) => item.trim()).filter(Boolean);
}
function canonicalizeInterests(values) {
  const interests = [];
  const unmapped = [];
  for (const value of splitInterestValues(values)) {
    const canonical = interestByNormalizedName.get(normalizeInterestKey(value));
    if (canonical) {
      if (!interests.includes(canonical)) interests.push(canonical);
    } else if (!unmapped.includes(value)) {
      unmapped.push(value);
    }
  }
  return { interests, unmapped };
}
function canonicalYesNo(value) {
  const normalized = String(value ?? '').trim().toLocaleLowerCase('en-US');
  if (value === true || ['yes', 'y', 'true', '1', 'نعم', 'اجل', 'أجل'].includes(normalized)) return 'Yes';
  if (value === false || ['no', 'n', 'false', '0', 'لا', 'كلا'].includes(normalized)) return 'No';
  return '';
}
function canonicalLanguage(value) {
  const normalized = String(value ?? '').trim().normalize('NFKC').toLocaleLowerCase('en-US');
  if (['arabic', 'العربية', 'عربي', 'ar'].includes(normalized)) return 'Arabic';
  if (['english', 'الانجليزية', 'الإنجليزية', 'إنجليزي', 'انجليزي', 'en'].includes(normalized)) return 'English';
  return '';
}
function normalizeFilter(field, value) {
  let normalized = String(value ?? '').trim().toLocaleLowerCase();
  if (field === 'Country') return locationData.countryByName(value)?.iso || normalized;
  normalized = normalized.normalize('NFKD').replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/\s+/g, ' ');
  if (['Face Appearance', 'Speak', 'Verified', 'Mawthouq', 'Content Update'].includes(field)) {
    const answer = canonicalYesNo(value);
    if (answer) return answer.toLocaleLowerCase('en-US');
  }
  if (field === 'language') return canonicalLanguage(value).toLocaleLowerCase('en-US') || normalized;
  if (field === 'Gender') {
    if (['male', 'ذكر'].includes(normalized)) return 'male';
    if (['female', 'انثى'].includes(normalized)) return 'female';
  }
  if (field === 'Paid or Voucher') {
    if (['paid', 'مدفوع'].includes(normalized)) return 'paid';
    if (['voucher', 'coupon', 'قسيمة'].includes(normalized)) return 'voucher';
    if (['cash', 'نقدي'].includes(normalized)) return 'cash';
  }
  return normalized;
}
function normalizeWorkflow(value) {
  const normalized = String(value ?? '').trim().toLocaleLowerCase('en-US');
  const aliases = {
    '': 'new', new: 'new', review: 'reviewed', reviewed: 'reviewed', shortlist: 'shortlisted',
    shortlisted: 'shortlisted', reject: 'rejected', rejected: 'rejected', approve: 'approved',
    approved: 'approved', archive: 'archived', archived: 'archived', جديد: 'new',
    'تمت المراجعة': 'reviewed', 'مُختار': 'shortlisted', مختار: 'shortlisted',
    مرفوض: 'rejected', 'موافق عليه': 'approved', مؤرشف: 'archived'
  };
  return aliases[normalized] || normalized;
}
function normalizePhoneDigits(value) {
  const western = String(value ?? '')
    .replace(/[٠-٩]/g, (digit) => String(arabicDigits.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
  return western.replace(/\D/g, '');
}
database.function('country_iso', { deterministic: true }, (value) => locationData.countryByName(value)?.iso || '');
database.function('normalized_filter', { deterministic: true }, normalizeFilter);
database.function('follower_tier', { deterministic: true, varargs: true }, followerTier);
database.function('follower_count', { deterministic: true }, (value) => parseFollowerValue(value) ?? -1);
database.function('workflow_status', { deterministic: true }, normalizeWorkflow);
database.function('phone_digits', { deterministic: true }, normalizePhoneDigits);
database.function('account_username', { deterministic: true }, (value) => normalizedImportUsername(value));
ensureBaseSchema(database);
function ensureUserColumns() {
  const columns = database.prepare('PRAGMA table_info(users)').all();
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('email')) {
    database.exec('ALTER TABLE users ADD COLUMN email TEXT');
  }
  if (!names.has('updated_at')) {
    database.exec('ALTER TABLE users ADD COLUMN updated_at TEXT');
  }
}
function ensureResetTokenTable() {
  const columns = database.prepare('PRAGMA table_info(password_reset_tokens)').all();
  if (!columns.length) {
    database.exec(`
      CREATE TABLE password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reset_tokens_user ON password_reset_tokens(user_id, expires_at);
    `);
  }
}
function ensureCatalogSettingColumns() {
  const columns = database.prepare('PRAGMA table_info(client_catalogs)').all();
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('show_city')) {
    database.exec('ALTER TABLE client_catalogs ADD COLUMN show_city INTEGER NOT NULL DEFAULT 1');
  }
  if (!names.has('show_category')) {
    database.exec('ALTER TABLE client_catalogs ADD COLUMN show_category INTEGER NOT NULL DEFAULT 1');
  }
  if (!names.has('show_details')) {
    database.exec('ALTER TABLE client_catalogs ADD COLUMN show_details INTEGER NOT NULL DEFAULT 0');
  }
  if (!names.has('show_company_work')) {
    database.exec('ALTER TABLE client_catalogs ADD COLUMN show_company_work INTEGER NOT NULL DEFAULT 0');
  }
  if (!names.has('expires_at')) database.exec('ALTER TABLE client_catalogs ADD COLUMN expires_at TEXT');
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_catalog_access_events (
      id INTEGER PRIMARY KEY,
      catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL CHECK (event_type IN ('view', 'expired', 'unavailable')),
      accessed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_client_catalog_access_events_catalog
      ON client_catalog_access_events(catalog_id, accessed_at DESC);
    CREATE TABLE IF NOT EXISTS client_catalog_campaign_links (
      catalog_id TEXT PRIMARY KEY REFERENCES client_catalogs(id) ON DELETE CASCADE,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
  `);
}
function ensureCampaignColumns() {
  const columns = database.prepare('PRAGMA table_info(campaigns)').all();
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('active')) database.exec('ALTER TABLE campaigns ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))');
  if (!names.has('service_type')) database.exec("ALTER TABLE campaigns ADD COLUMN service_type TEXT NOT NULL DEFAULT 'influencer'");
  if (!names.has('start_date')) database.exec('ALTER TABLE campaigns ADD COLUMN start_date TEXT');
  if (!names.has('end_date')) database.exec('ALTER TABLE campaigns ADD COLUMN end_date TEXT');
  if (!names.has('agreed_visits')) database.exec('ALTER TABLE campaigns ADD COLUMN agreed_visits INTEGER');
  if (!names.has('weekly_visit_target')) database.exec('ALTER TABLE campaigns ADD COLUMN weekly_visit_target INTEGER');
  const targetColumns = new Set(database.prepare('PRAGMA table_info(campaign_targets)').all().map((column) => column.name));
  if (!targetColumns.has('visit_date')) database.exec('ALTER TABLE campaign_targets ADD COLUMN visit_date TEXT');
  if (!targetColumns.has('shipping_status')) database.exec("ALTER TABLE campaign_targets ADD COLUMN shipping_status TEXT NOT NULL DEFAULT 'not_shipped'");
  if (!targetColumns.has('coverage_status')) database.exec("ALTER TABLE campaign_targets ADD COLUMN coverage_status TEXT NOT NULL DEFAULT 'pending'");
  if (!targetColumns.has('checkin_token')) database.exec('ALTER TABLE campaign_targets ADD COLUMN checkin_token TEXT');
  if (!targetColumns.has('visited_at')) database.exec('ALTER TABLE campaign_targets ADD COLUMN visited_at TEXT');
  database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_targets_checkin ON campaign_targets(checkin_token) WHERE checkin_token IS NOT NULL');
  database.exec(`
    UPDATE campaigns SET
      start_date = COALESCE(start_date, (SELECT substr(MIN(scheduled_at), 1, 10) FROM campaign_schedule WHERE campaign_id = campaigns.id), date('now')),
      end_date = COALESCE(end_date, (SELECT substr(MAX(scheduled_at), 1, 10) FROM campaign_schedule WHERE campaign_id = campaigns.id), date('now'));
    UPDATE campaign_targets SET
      checkin_token = COALESCE(checkin_token, lower(hex(randomblob(24)))),
      visit_date = COALESCE(visit_date,
        (SELECT substr(MIN(scheduled_at), 1, 10) FROM campaign_schedule WHERE campaign_id = campaign_targets.campaign_id),
        (SELECT start_date FROM campaigns WHERE id = campaign_targets.campaign_id));
  `);
}
function ensureClientPortalSchema() {
  try {
    const targetColumns = new Set(database.prepare('PRAGMA table_info(campaign_targets)').all().map((column) => column.name));
    for (const [name, definition] of [
      ['visit_location', 'TEXT'],
      ['visit_time', 'TEXT'],
      ['visit_city', 'TEXT'],
      ['visit_branch', 'TEXT'],
      ['visit_address', 'TEXT'],
      ['visit_status', "TEXT NOT NULL DEFAULT 'pending_confirmation'"],
      ['visit_notes', 'TEXT'],
      ['coverage_notes', 'TEXT'],
      ['delivery_recipient_name', 'TEXT'],
      ['delivery_recipient_phone', 'TEXT'],
      ['delivery_courier_contact', 'TEXT'],
      ['delivery_city', 'TEXT'],
      ['delivery_district', 'TEXT'],
      ['delivery_address', 'TEXT'],
      ['delivery_map_link', 'TEXT'],
      ['delivery_order_details', 'TEXT'],
      ['delivery_notes', 'TEXT'],
      ['gift_details', 'TEXT NOT NULL DEFAULT \'\''],
      ['shipping_carrier', 'TEXT'],
      ['tracking_number', 'TEXT'],
      ['delivery_date', 'TEXT'],
      ['execution_type', "TEXT NOT NULL DEFAULT 'visit'"],
      ['contact_status', "TEXT NOT NULL DEFAULT 'not_contacted'"],
      ['participation_status', "TEXT NOT NULL DEFAULT 'pending'"],
      ['campaign_price', "TEXT NOT NULL DEFAULT ''"],
      ['operations_notes', "TEXT NOT NULL DEFAULT ''"],
      ['after_confirmation', "TEXT NOT NULL DEFAULT ''"]
    ]) {
      if (!targetColumns.has(name)) database.exec(`ALTER TABLE campaign_targets ADD COLUMN ${name} ${definition}`);
    }
    const campaignColumns = new Set(database.prepare('PRAGMA table_info(campaigns)').all().map((column) => column.name));
    if (!campaignColumns.has('field_visibility')) database.exec("ALTER TABLE campaigns ADD COLUMN field_visibility TEXT NOT NULL DEFAULT '{}'");
    const addExecutionMode = !campaignColumns.has('execution_mode');
    if (addExecutionMode) database.exec("ALTER TABLE campaigns ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'visit'");
    if (!campaignColumns.has('qr_enabled')) database.exec('ALTER TABLE campaigns ADD COLUMN qr_enabled INTEGER NOT NULL DEFAULT 1');
    const catalogColumns = new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map((column) => column.name));
    if (catalogColumns.size) {
      if (!catalogColumns.has('offer_name')) database.exec("ALTER TABLE client_catalogs ADD COLUMN offer_name TEXT NOT NULL DEFAULT ''");
      if (!catalogColumns.has('offer_status')) database.exec("ALTER TABLE client_catalogs ADD COLUMN offer_status TEXT NOT NULL DEFAULT 'published'");
      if (!catalogColumns.has('portal_linked')) database.exec('ALTER TABLE client_catalogs ADD COLUMN portal_linked INTEGER NOT NULL DEFAULT 0');
      if (!catalogColumns.has('updated_at')) database.exec('ALTER TABLE client_catalogs ADD COLUMN updated_at TEXT');
      database.exec("UPDATE client_catalogs SET offer_name = company_name WHERE trim(offer_name) = ''");
      database.exec('UPDATE client_catalogs SET updated_at = COALESCE(updated_at, created_at)');
    }
    const decisionColumns = new Set(database.prepare('PRAGMA table_info(client_catalog_decisions)').all().map((column) => column.name));
    if (decisionColumns.size && !decisionColumns.has('updated_at')) {
      database.exec('ALTER TABLE client_catalog_decisions ADD COLUMN updated_at TEXT');
      database.exec('UPDATE client_catalog_decisions SET updated_at = COALESCE(updated_at, created_at)');
    }
    const accountColumns = new Set(database.prepare('PRAGMA table_info(client_accounts)').all().map((column) => column.name));
    if (accountColumns.size) {
      if (!accountColumns.has('portal_config')) database.exec("ALTER TABLE client_accounts ADD COLUMN portal_config TEXT NOT NULL DEFAULT '{}'");
      if (!accountColumns.has('portal_status')) database.exec("ALTER TABLE client_accounts ADD COLUMN portal_status TEXT NOT NULL DEFAULT 'published'");
      if (!accountColumns.has('client_type')) database.exec("ALTER TABLE client_accounts ADD COLUMN client_type TEXT NOT NULL DEFAULT 'current'");
      if (!accountColumns.has('email')) database.exec('ALTER TABLE client_accounts ADD COLUMN email TEXT');
      if (!accountColumns.has('internal_notes')) database.exec("ALTER TABLE client_accounts ADD COLUMN internal_notes TEXT NOT NULL DEFAULT ''");
      if (!accountColumns.has('display_mode')) {
        database.exec("ALTER TABLE client_accounts ADD COLUMN display_mode TEXT NOT NULL DEFAULT 'selecting' CHECK (display_mode IN ('prospective', 'selecting', 'existing'))");
        // Preserve the existing prospective read-only behavior. Legacy current accounts
        // keep their decision-enabled behavior as selecting.
        database.exec("UPDATE client_accounts SET display_mode = CASE WHEN client_type = 'prospective' THEN 'prospective' ELSE 'selecting' END");
      }
    }
    if (addExecutionMode) database.exec('UPDATE campaigns SET execution_mode = campaign_type');
    if (!targetColumns.has('execution_type')) {
      database.exec('UPDATE campaign_targets SET execution_type = (SELECT c.execution_mode FROM campaigns c WHERE c.id = campaign_targets.campaign_id)');
    }
    database.exec(`
      UPDATE campaign_targets SET execution_type = (
        SELECT c.execution_mode FROM campaigns c WHERE c.id = campaign_targets.campaign_id
      )
      WHERE campaign_id IN (SELECT id FROM campaigns WHERE execution_mode IN ('visit', 'delivery'))
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS client_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT,
        client_name TEXT NOT NULL,
        company_name TEXT NOT NULL,
        internal_notes TEXT NOT NULL DEFAULT '',
        client_type TEXT NOT NULL DEFAULT 'current' CHECK (client_type IN ('prospective', 'current')),
        display_mode TEXT NOT NULL DEFAULT 'selecting' CHECK (display_mode IN ('prospective', 'selecting', 'existing')),
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        portal_config TEXT NOT NULL DEFAULT '{}',
        portal_status TEXT NOT NULL DEFAULT 'published' CHECK (portal_status IN ('draft', 'published')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS client_portal_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        config_json TEXT NOT NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS client_account_campaigns (
        account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (account_id, campaign_id)
      );
      CREATE INDEX IF NOT EXISTS idx_client_account_campaigns_campaign
        ON client_account_campaigns(campaign_id, account_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_client_accounts_email_unique
        ON client_accounts(email COLLATE NOCASE) WHERE email IS NOT NULL AND trim(email) <> '';
      CREATE TABLE IF NOT EXISTS client_account_activity (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_username TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_client_account_activity_account
        ON client_account_activity(account_id, created_at);
      CREATE TABLE IF NOT EXISTS client_showcase_feedback (
        account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
        comment TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, catalog_id, influencer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_client_showcase_feedback_account
        ON client_showcase_feedback(account_id, updated_at);
      CREATE TABLE IF NOT EXISTS client_account_catalogs (
        account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (account_id, catalog_id),
        UNIQUE (catalog_id)
      );
      CREATE INDEX IF NOT EXISTS idx_client_account_catalogs_catalog
        ON client_account_catalogs(catalog_id, account_id);
      CREATE TABLE IF NOT EXISTS client_catalog_decision_history (
        id TEXT PRIMARY KEY,
        catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        actor_label TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL CHECK (event_type IN ('accepted', 'rejected', 'reverted')),
        previous_decision TEXT CHECK (previous_decision IS NULL OR previous_decision IN ('accepted', 'rejected')),
        decision TEXT CHECK (decision IS NULL OR decision IN ('accepted', 'rejected')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_client_catalog_decision_history_target
        ON client_catalog_decision_history(catalog_id, influencer_id, created_at);
      CREATE TABLE IF NOT EXISTS campaign_checkin_history (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL CHECK (action_type IN ('visit', 'coverage')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_username TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE (campaign_id, influencer_id, action_type)
      );
      CREATE TABLE IF NOT EXISTS campaign_visit_status_history (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        old_status TEXT,
        new_status TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('qr', 'manual')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_username TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY (campaign_id, influencer_id)
          REFERENCES campaign_targets(campaign_id, influencer_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_visit_status_history_target
        ON campaign_visit_status_history(campaign_id, influencer_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS campaign_target_decisions (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        client_account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (client_account_id, campaign_id, influencer_id),
        FOREIGN KEY (campaign_id, influencer_id)
          REFERENCES campaign_targets(campaign_id, influencer_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS client_decision_history (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('accepted', 'rejected', 'reverted')),
        previous_decision TEXT CHECK (previous_decision IS NULL OR previous_decision IN ('accepted', 'rejected')),
        decision TEXT CHECK (decision IS NULL OR decision IN ('accepted', 'rejected')),
        created_at TEXT NOT NULL,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY (influencer_id) REFERENCES influencers(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_client_decision_history_target
        ON client_decision_history(campaign_id, influencer_id, created_at);
      CREATE TABLE IF NOT EXISTS client_decision_requests (
        client_account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        result_decision TEXT NOT NULL CHECK (result_decision IN ('accepted', 'rejected', 'pending')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (client_account_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS client_campaign_actions (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        client_account_id TEXT NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL CHECK (action_type IN ('visit_confirmed', 'visit_change_requested', 'shipping_followup')),
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY (campaign_id, influencer_id)
          REFERENCES campaign_targets(campaign_id, influencer_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_client_campaign_actions_target
        ON client_campaign_actions(campaign_id, influencer_id, created_at);
      CREATE TABLE IF NOT EXISTS client_visit_schedules (
        id TEXT PRIMARY KEY,
        client_account_id TEXT NOT NULL UNIQUE REFERENCES client_accounts(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        published_at TEXT
      );
      CREATE TABLE IF NOT EXISTS client_visits (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES client_visit_schedules(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        visit_date TEXT NOT NULL,
        visit_time TEXT NOT NULL,
        city TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (schedule_id, influencer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_client_visits_schedule_date
        ON client_visits(schedule_id, visit_date, visit_time);
      CREATE TABLE IF NOT EXISTS public_visit_schedules (
        id TEXT PRIMARY KEY,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        client_note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        token_hash TEXT UNIQUE,
        link_ciphertext TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS public_visits (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES public_visit_schedules(id) ON DELETE CASCADE,
        influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
        visit_date TEXT,
        start_time TEXT,
        end_time TEXT,
        status_override TEXT CHECK (status_override IN ('completed', 'not_done', 'cancelled')),
        status_override_updated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (schedule_id, influencer_id),
        CHECK ((visit_date IS NULL AND start_time IS NULL AND end_time IS NULL)
          OR (visit_date IS NOT NULL AND start_time IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS idx_public_visits_schedule_date
        ON public_visits(schedule_id, visit_date, start_time);
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS campaign_workspaces (
        campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
        content_json TEXT NOT NULL DEFAULT '{}',
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS campaign_briefs (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        advertiser_name TEXT NOT NULL DEFAULT '',
        content_json TEXT NOT NULL DEFAULT '{}',
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_briefs_campaign
        ON campaign_briefs(campaign_id, created_at);
      DROP INDEX IF EXISTS idx_campaign_briefs_campaign_account;
      CREATE TABLE IF NOT EXISTS campaign_advertiser_notes (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        advertiser_key TEXT NOT NULL,
        advertiser_name TEXT NOT NULL DEFAULT '',
        note_text TEXT NOT NULL DEFAULT '',
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (campaign_id, advertiser_key)
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_advertiser_notes_campaign
        ON campaign_advertiser_notes(campaign_id, updated_at);
      CREATE TABLE IF NOT EXISTS campaign_influencer_notes (
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        note_text TEXT NOT NULL DEFAULT '',
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (campaign_id, influencer_id),
        FOREIGN KEY (campaign_id, influencer_id)
          REFERENCES campaign_targets(campaign_id, influencer_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS campaign_internal_files (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('attachment', 'evidence')),
        platform TEXT,
        phase TEXT,
        capture_date TEXT,
        note TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_data BLOB NOT NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_internal_files_campaign
        ON campaign_internal_files(campaign_id, kind, created_at);
      CREATE TABLE IF NOT EXISTS campaign_presentations (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL,
        token_hash TEXT NOT NULL UNIQUE,
        fields_json TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        client_name TEXT NOT NULL DEFAULT '',
        link_status TEXT CHECK (link_status IN ('active', 'paused', 'cancelled')),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_presentations_campaign
        ON campaign_presentations(campaign_id, created_at);
      CREATE TABLE IF NOT EXISTS campaign_presentation_targets (
        presentation_id TEXT NOT NULL REFERENCES campaign_presentations(id) ON DELETE CASCADE,
        campaign_id TEXT NOT NULL,
        influencer_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (presentation_id, influencer_id),
        FOREIGN KEY (campaign_id, influencer_id)
          REFERENCES campaign_targets(campaign_id, influencer_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS campaign_presentation_videos (
        id TEXT PRIMARY KEY,
        presentation_id TEXT NOT NULL REFERENCES campaign_presentations(id) ON DELETE CASCADE,
        youtube_video_id TEXT NOT NULL,
        video_url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        UNIQUE (presentation_id, position)
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_presentation_videos_presentation
        ON campaign_presentation_videos(presentation_id, position);
      CREATE TABLE IF NOT EXISTS company_work_videos (
        id TEXT PRIMARY KEY,
        youtube_video_id TEXT NOT NULL UNIQUE,
        video_url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS campaign_presentation_display_options (
        presentation_id TEXT PRIMARY KEY REFERENCES campaign_presentations(id) ON DELETE CASCADE,
        show_influencer_details INTEGER NOT NULL DEFAULT 1 CHECK (show_influencer_details IN (0,1)),
        show_social_accounts INTEGER NOT NULL DEFAULT 1 CHECK (show_social_accounts IN (0,1)),
        show_followers INTEGER NOT NULL DEFAULT 1 CHECK (show_followers IN (0,1)),
        show_additional_details INTEGER NOT NULL DEFAULT 1 CHECK (show_additional_details IN (0,1)),
        show_company_work INTEGER NOT NULL DEFAULT 0 CHECK (show_company_work IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS campaign_presentation_work_videos (
        presentation_id TEXT NOT NULL REFERENCES campaign_presentations(id) ON DELETE CASCADE,
        video_id TEXT NOT NULL REFERENCES company_work_videos(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        PRIMARY KEY (presentation_id, video_id),
        UNIQUE (presentation_id, position)
      );
      CREATE TABLE IF NOT EXISTS client_catalog_work_videos (
        catalog_id TEXT NOT NULL REFERENCES client_catalogs(id) ON DELETE CASCADE,
        video_id TEXT NOT NULL REFERENCES company_work_videos(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        PRIMARY KEY (catalog_id, video_id),
        UNIQUE (catalog_id, position)
      );
      CREATE INDEX IF NOT EXISTS idx_company_work_videos_active
        ON company_work_videos(active, created_at);
    `);
    const briefColumns = new Set(database.prepare('PRAGMA table_info(campaign_briefs)').all().map((column) => column.name));
    if (!briefColumns.has('archived')) database.exec('ALTER TABLE campaign_briefs ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    database.exec(`UPDATE client_catalogs SET portal_linked = 1
      WHERE id IN (SELECT catalog_id FROM client_account_catalogs)`);
  } catch (error) {
    throw error;
  }
}
function ensureCoverageSchema() {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coverage_videos (
      id TEXT PRIMARY KEY,
      youtube_video_id TEXT NOT NULL,
      video_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      influencer_id TEXT REFERENCES influencers(id) ON DELETE SET NULL,
      campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coverage_videos_influencer
      ON coverage_videos(influencer_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_coverage_videos_campaign
      ON coverage_videos(campaign_id, updated_at DESC);
  `);
  const coverageColumns = new Set(database.prepare('PRAGMA table_info(coverage_videos)').all().map((column) => column.name));
  if (!coverageColumns.has('active')) database.exec('ALTER TABLE coverage_videos ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))');
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_catalog_account_visibility (
      catalog_id TEXT NOT NULL,
      influencer_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('Instagram', 'TikTok', 'Snapchat')),
      visible INTEGER NOT NULL CHECK (visible IN (0, 1)),
      PRIMARY KEY (catalog_id, influencer_id, platform),
      FOREIGN KEY (catalog_id, influencer_id)
        REFERENCES client_catalog_items(catalog_id, influencer_id) ON DELETE CASCADE
    );
  `);
}
function ensureAuditAndBrandSchema() {
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS company_brand_settings (
        brand_id TEXT PRIMARY KEY,
        configuration_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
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
      CREATE INDEX IF NOT EXISTS idx_audit_events_occurred ON audit_events(occurred_at DESC, id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor_username COLLATE NOCASE, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events(action, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_section ON audit_events(section, occurred_at DESC);
      CREATE TABLE IF NOT EXISTS campaign_presentation_client_logos (
        presentation_id TEXT PRIMARY KEY REFERENCES campaign_presentations(id) ON DELETE CASCADE,
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
        width INTEGER NOT NULL CHECK (width > 0),
        height INTEGER NOT NULL CHECK (height > 0),
        file_data BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    for (const [table, columns] of [
      ['client_catalogs', new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map((column) => column.name))],
      ['campaign_presentations', new Set(database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name))]
    ]) {
      if (!columns.has('brand_id')) database.exec(`ALTER TABLE ${table} ADD COLUMN brand_id TEXT NOT NULL DEFAULT 'fkretk'`);
      if (!columns.has('brand_snapshot_json')) database.exec(`ALTER TABLE ${table} ADD COLUMN brand_snapshot_json TEXT NOT NULL DEFAULT '{}'`);
    }
    const presentationColumns = new Set(database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name));
    for (const [column, definition] of [
      ['presentation_mode', "TEXT NOT NULL DEFAULT 'selecting' CHECK (presentation_mode IN ('selecting', 'visits', 'delivery'))"],
      ['header_title', "TEXT NOT NULL DEFAULT ''"],
      ['header_tagline', "TEXT NOT NULL DEFAULT ''"],
      ['package_visits_count', 'INTEGER NULL'],
      ['link_ciphertext', 'TEXT NULL'],
      ['client_name', "TEXT NOT NULL DEFAULT ''"],
      ['link_status', "TEXT NULL CHECK (link_status IN ('active', 'paused', 'cancelled'))"]
    ]) {
      if (!presentationColumns.has(column)) database.exec(`ALTER TABLE campaign_presentations ADD COLUMN ${column} ${definition}`);
    }
    const catalogColumns = new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map((column) => column.name));
    if (!catalogColumns.has('link_ciphertext')) database.exec('ALTER TABLE client_catalogs ADD COLUMN link_ciphertext TEXT NULL');
    const now = new Date().toISOString();
    const saveBrand = database.prepare(`INSERT OR IGNORE INTO company_brand_settings
      (brand_id, configuration_json, updated_at) VALUES (?, ?, ?)`);
    for (const brand of Object.values(defaultBrandSettings)) saveBrand.run(brand.id, JSON.stringify(brand), now);
    database.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run('company_identity', JSON.stringify(companyIdentity), now);
    for (const table of ['client_catalogs', 'campaign_presentations']) {
      database.prepare(`UPDATE ${table} SET brand_snapshot_json = ? WHERE brand_snapshot_json = '{}' OR brand_snapshot_json = ''`)
        .run(JSON.stringify(defaultBrandSettings.fkretk));
    }
  } catch (error) {
    throw error;
  }
}

function ensureCampaignPresentationDeliveryMode() {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'campaign_presentations'").get();
  if (!table?.sql || /CHECK\s*\(\s*presentation_mode\s+IN\s*\([^)]*'delivery'/i.test(table.sql)) return;
  const tableSql = table.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"?campaign_presentations"?)\s*\(/i, 'CREATE TABLE campaign_presentations_delivery_migration (')
    .replace(/CHECK\s*\(\s*presentation_mode\s+IN\s*\(\s*'selecting'\s*,\s*'visits'\s*\)\s*\)/i,
      "CHECK (presentation_mode IN ('selecting', 'visits', 'delivery'))");
  if (tableSql === table.sql || /CHECK\s*\(\s*presentation_mode\s+IN\s*\(\s*'selecting'\s*,\s*'visits'\s*\)\s*\)/i.test(tableSql)) {
    throw new Error('Could not prepare the campaign-presentation delivery-mode migration.');
  }
  const columns = database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name);
  const quotedColumns = columns.map((column) => `"${column.replace(/"/g, '""')}"`).join(', ');
  const objects = database.prepare(`SELECT sql FROM sqlite_master
    WHERE tbl_name = 'campaign_presentations' AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all();

  database.exec('PRAGMA foreign_keys = OFF');
  try {
    database.exec('BEGIN IMMEDIATE');
    database.exec(tableSql);
    database.exec(`INSERT INTO campaign_presentations_delivery_migration (${quotedColumns})
      SELECT ${quotedColumns} FROM campaign_presentations`);
    database.exec('DROP TABLE campaign_presentations');
    database.exec('ALTER TABLE campaign_presentations_delivery_migration RENAME TO campaign_presentations');
    for (const object of objects) database.exec(object.sql);
    if (database.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('Foreign-key validation failed during the campaign-presentation delivery-mode migration.');
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    database.exec('PRAGMA foreign_keys = ON');
  }
}
ensureUserColumns();
ensureResetTokenTable();
ensureCatalogSettingColumns();
ensureCampaignColumns();
ensureClientPortalSchema();
ensureUnifiedOfferSchema();
ensureCoverageSchema();
ensureAuditAndBrandSchema();
ensureInfluencerSearchSchema(database);
ensureCampaignPresentationDeliveryMode();
function ensureCampaignPresentationShareLinks() {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'campaign_presentations'").get();
  if (!table?.sql) return;
  const accountColumn = database.prepare('PRAGMA table_info(campaign_presentations)')
    .all().find((column) => column.name === 'client_account_id');
  const accountForeignKey = database.prepare('PRAGMA foreign_key_list(campaign_presentations)')
    .all().find((foreignKey) => foreignKey.from === 'client_account_id');
  if (accountColumn && !accountColumn.notnull && accountForeignKey?.on_delete === 'SET NULL') return;

  const tableSql = table.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"?campaign_presentations"?)\s*\(/i, 'CREATE TABLE campaign_presentations_share_migration (')
    .replace(/client_account_id\s+TEXT\s+NOT NULL\s+REFERENCES\s+client_accounts\(id\)\s+ON DELETE CASCADE/i,
      'client_account_id TEXT REFERENCES client_accounts(id) ON DELETE SET NULL');
  if (tableSql === table.sql || /client_account_id\s+TEXT\s+NOT NULL\s+REFERENCES\s+client_accounts/i.test(tableSql)) {
    throw new Error('Could not prepare the accountless campaign-presentation migration.');
  }
  const columns = database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name);
  const quotedColumns = columns.map((column) => `"${column.replace(/"/g, '""')}"`).join(', ');
  const objects = database.prepare(`SELECT sql FROM sqlite_master
    WHERE tbl_name = 'campaign_presentations' AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all();

  database.exec('PRAGMA foreign_keys = OFF');
  try {
    database.exec('BEGIN IMMEDIATE');
    database.exec(tableSql);
    database.exec(`INSERT INTO campaign_presentations_share_migration (${quotedColumns})
      SELECT ${quotedColumns} FROM campaign_presentations`);
    database.exec('DROP TABLE campaign_presentations');
    database.exec('ALTER TABLE campaign_presentations_share_migration RENAME TO campaign_presentations');
    for (const object of objects) database.exec(object.sql);
    if (database.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('Foreign-key validation failed during the accountless presentation migration.');
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    database.exec('PRAGMA foreign_keys = ON');
  }
}
ensureCampaignPresentationShareLinks();
function ensureShareLinkStatusColumns() {
  const catalogColumns = new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map((column) => column.name));
  if (catalogColumns.size && !catalogColumns.has('link_status')) {
    database.exec("ALTER TABLE client_catalogs ADD COLUMN link_status TEXT CHECK (link_status IN ('active', 'paused', 'cancelled'))");
  }
  if (catalogColumns.size) {
    database.exec(`UPDATE client_catalogs SET link_status = CASE
      WHEN active = 0 OR offer_status != 'published' THEN 'paused' ELSE 'active' END
      WHERE link_status IS NULL AND link_ciphertext IS NOT NULL`);
  }
  const presentationColumns = new Set(database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name));
  if (presentationColumns.size && !presentationColumns.has('link_status')) {
    database.exec("ALTER TABLE campaign_presentations ADD COLUMN link_status TEXT CHECK (link_status IN ('active', 'paused', 'cancelled'))");
  }
  if (presentationColumns.size) {
    database.exec(`UPDATE campaign_presentations SET link_status = CASE
      WHEN active = 0 THEN 'paused' ELSE 'active' END
      WHERE link_status IS NULL AND link_ciphertext IS NOT NULL`);
    database.exec(`UPDATE campaign_presentations SET client_name = COALESCE(
      (SELECT client_name FROM client_accounts WHERE id = campaign_presentations.client_account_id), '')
      WHERE client_name = ''`);
  }
  const presentationCompanyColumns = new Set(database.prepare('PRAGMA table_info(campaign_presentations)').all().map((column) => column.name));
  if (presentationCompanyColumns.size && !presentationCompanyColumns.has('client_company')) {
    database.exec("ALTER TABLE campaign_presentations ADD COLUMN client_company TEXT NOT NULL DEFAULT ''");
  }
  if (presentationCompanyColumns.size) {
    database.exec(`UPDATE campaign_presentations SET client_company = COALESCE(
      NULLIF((SELECT company_name FROM client_accounts WHERE id = campaign_presentations.client_account_id), ''),
      (SELECT company_name FROM campaigns WHERE id = campaign_presentations.campaign_id), '')
      WHERE client_company = ''`);
  }
  const scheduleColumns = new Set(database.prepare('PRAGMA table_info(public_visit_schedules)').all().map((column) => column.name));
  if (scheduleColumns.size && !scheduleColumns.has('client_name')) {
    database.exec("ALTER TABLE public_visit_schedules ADD COLUMN client_name TEXT NOT NULL DEFAULT ''");
  }
  if (scheduleColumns.size && !scheduleColumns.has('client_company')) {
    database.exec("ALTER TABLE public_visit_schedules ADD COLUMN client_company TEXT NOT NULL DEFAULT ''");
  }
  if (scheduleColumns.size) {
    database.exec(`UPDATE public_visit_schedules SET
      client_name = COALESCE(NULLIF(client_name, ''),
        (SELECT client_name FROM client_accounts WHERE id = public_visit_schedules.client_account_id), ''),
      client_company = COALESCE(NULLIF(client_company, ''),
        (SELECT company_name FROM client_accounts WHERE id = public_visit_schedules.client_account_id),
        (SELECT company_name FROM campaigns WHERE id = public_visit_schedules.campaign_id), '')`);
  }
}
ensureShareLinkStatusColumns();
function ensureUnifiedOfferSchema() {
  const catalogColumns = new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map(column => column.name));
  if (!catalogColumns.has('offer_type')) {
    database.exec("ALTER TABLE client_catalogs ADD COLUMN offer_type TEXT NOT NULL DEFAULT 'prospective' CHECK (offer_type IN ('prospective','visits','delivery'))");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_offers (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('prospective','visits','delivery')),
      title TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      company_name TEXT NOT NULL DEFAULT '',
      brand_id TEXT NOT NULL DEFAULT 'fkretk',
      brand_snapshot_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','paused','archived')),
      expires_on TEXT,
      public_token_hash TEXT UNIQUE,
      public_link_ciphertext TEXT,
      token_issued_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS client_offer_influencers (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL REFERENCES client_offers(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (offer_id, influencer_id)
    );
    CREATE TABLE IF NOT EXISTS client_offer_visits (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL REFERENCES client_offers(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      visit_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT,
      place_name TEXT NOT NULL DEFAULT '',
      visit_branch TEXT NOT NULL DEFAULT '',
      visit_city TEXT NOT NULL DEFAULT '',
      visit_details TEXT NOT NULL DEFAULT '',
      status_override TEXT CHECK (status_override IS NULL OR status_override IN ('confirmed','completed','not_done','cancelled')),
      confirmed_at TEXT,
      confirmation_source TEXT NOT NULL DEFAULT '',
      internal_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (offer_id, influencer_id, visit_date, start_time)
    );
    CREATE TABLE IF NOT EXISTS client_offer_delivery (
      offer_influencer_id TEXT PRIMARY KEY REFERENCES client_offer_influencers(id) ON DELETE CASCADE,
      recipient_name TEXT NOT NULL DEFAULT '',
      contact_phone TEXT NOT NULL DEFAULT '',
      map_url TEXT NOT NULL DEFAULT '',
      national_address TEXT NOT NULL DEFAULT '',
      street TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      gift TEXT NOT NULL DEFAULT '',
      show_to_client INTEGER NOT NULL DEFAULT 1 CHECK (show_to_client IN (0,1)),
      expires_on TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS client_offer_legacy_links (
      id TEXT PRIMARY KEY,
      legacy_kind TEXT NOT NULL,
      legacy_record_id TEXT NOT NULL,
      legacy_token_hash TEXT NOT NULL,
      offer_id TEXT NOT NULL REFERENCES client_offers(id) ON DELETE CASCADE,
      legacy_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (legacy_kind, legacy_record_id)
    );
    CREATE TABLE IF NOT EXISTS client_offer_visit_attempts (
      id TEXT PRIMARY KEY,
      visit_id TEXT NOT NULL REFERENCES client_offer_visits(id) ON DELETE CASCADE,
      influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
      outcome TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      attempted_at TEXT NOT NULL,
      latitude REAL,
      longitude REAL,
      accuracy REAL,
      device_type TEXT NOT NULL DEFAULT '',
      user_id TEXT
    );
  `);
  const visitColumns = new Set(database.prepare('PRAGMA table_info(client_offer_visits)').all().map((column) => column.name));
  for (const [name, definition] of [
    ['visit_branch', "TEXT NOT NULL DEFAULT ''"],
    ['visit_city', "TEXT NOT NULL DEFAULT ''"],
    ['visit_details', "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!visitColumns.has(name)) database.exec(`ALTER TABLE client_offer_visits ADD COLUMN ${name} ${definition}`);
  }
  const now = new Date().toISOString();
  const insertOffer = database.prepare(`INSERT OR IGNORE INTO client_offers
    (id,type,title,client_name,company_name,brand_id,brand_snapshot_json,status,expires_on,
     public_token_hash,public_link_ciphertext,token_issued_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const catalogColumnNames = new Set(database.prepare('PRAGMA table_info(client_catalogs)').all().map(column => column.name));
  const catalogSelect = [
    'id',
    catalogColumnNames.has('offer_type') ? 'offer_type AS type' : "'prospective' AS type",
    catalogColumnNames.has('offer_name') ? 'offer_name AS title' : "'' AS title",
    catalogColumnNames.has('client_name') ? 'client_name AS clientName' : "'' AS clientName",
    catalogColumnNames.has('company_name') ? 'company_name AS companyName' : "'' AS companyName",
    catalogColumnNames.has('brand_id') ? 'brand_id AS brandId' : "'fkretk' AS brandId",
    catalogColumnNames.has('brand_snapshot_json') ? 'brand_snapshot_json AS brandSnapshot' : "'{}' AS brandSnapshot",
    catalogColumnNames.has('offer_status') ? 'offer_status AS status' : "'published' AS status",
    catalogColumnNames.has('expires_at') ? 'expires_at AS expiresOn' : 'NULL AS expiresOn',
    catalogColumnNames.has('token_hash') ? 'token_hash AS tokenHash' : 'NULL AS tokenHash',
    catalogColumnNames.has('link_ciphertext') ? 'link_ciphertext AS linkCiphertext' : 'NULL AS linkCiphertext',
    catalogColumnNames.has('created_at') ? 'created_at AS createdAt' : "'1970-01-01T00:00:00.000Z' AS createdAt",
    catalogColumnNames.has('updated_at') ? 'updated_at AS updatedAt' : 'NULL AS updatedAt'
  ].join(', ');
  const legacyCatalogs = database.prepare(`SELECT ${catalogSelect} FROM client_catalogs`).all();
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const catalog of legacyCatalogs) {
      insertOffer.run(catalog.id, catalog.type || 'prospective', catalog.title || catalog.companyName,
        catalog.clientName || '', catalog.companyName || '', catalog.brandId || 'fkretk',
        catalog.brandSnapshot || '{}', catalog.status === 'archived' ? 'archived'
          : catalog.status === 'draft' ? 'draft' : 'published', catalog.expiresOn || null,
        catalog.tokenHash || null, catalog.linkCiphertext || null,
        catalog.linkCiphertext ? (catalog.createdAt || now) : null, catalog.createdAt || now,
        catalog.updatedAt || catalog.createdAt || now);
      const itemsTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='client_catalog_items'").get();
      const items = itemsTable
        ? database.prepare(`SELECT influencer_id, position FROM client_catalog_items
          WHERE catalog_id = ? ORDER BY position`).all(catalog.id)
        : [];
      const insertMember = database.prepare(`INSERT OR IGNORE INTO client_offer_influencers
        (id,offer_id,influencer_id,position,created_at) VALUES (?,?,?,?,?)`);
      for (const item of items) {
        insertMember.run(`${catalog.id}:${item.influencer_id}`, catalog.id, item.influencer_id,
          item.position || 0, now);
      }
      if (catalog.tokenHash) {
        database.prepare(`INSERT OR IGNORE INTO client_offer_legacy_links
          (id,legacy_kind,legacy_record_id,legacy_token_hash,offer_id,legacy_path,created_at)
          VALUES (?,?,?,?,?,?,?)`).run(randomBytes(16).toString('hex'), 'client_catalog',
          catalog.id, catalog.tokenHash, catalog.id, '/client/', now);
      }
    }
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_visit_schedules'").get()) {
      const schedules = database.prepare(`SELECT * FROM public_visit_schedules`).all();
      for (const schedule of schedules) {
        insertOffer.run(schedule.id, 'visits', schedule.title || 'عرض زيارات',
          '', schedule.title || '', 'fkretk', '{}',
          schedule.status === 'published' ? 'published' : 'draft', null,
          schedule.token_hash || null, schedule.link_ciphertext || null,
          schedule.created_at || now, schedule.created_at || now, schedule.updated_at || schedule.created_at || now);
        const visits = database.prepare(`SELECT * FROM public_visits WHERE schedule_id = ?`).all(schedule.id);
        const insertVisit = database.prepare(`INSERT OR IGNORE INTO client_offer_visits
          (id,offer_id,influencer_id,visit_date,start_time,end_time,place_name,status_override,
           confirmed_at,confirmation_source,internal_note,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        const insertMember = database.prepare(`INSERT OR IGNORE INTO client_offer_influencers
          (id,offer_id,influencer_id,position,created_at) VALUES (?,?,?,?,?)`);
        for (const visit of visits) {
          insertMember.run(`${schedule.id}:${visit.influencer_id}`, schedule.id, visit.influencer_id, 0, now);
          insertVisit.run(visit.id, schedule.id, visit.influencer_id, visit.visit_date, visit.start_time,
            visit.end_time || null, '', visit.status_override || null, null, '', '', visit.created_at || now,
            visit.updated_at || visit.created_at || now);
        }
        if (schedule.token_hash) {
          database.prepare(`INSERT OR IGNORE INTO client_offer_legacy_links
            (id,legacy_kind,legacy_record_id,legacy_token_hash,offer_id,legacy_path,created_at)
            VALUES (?,?,?,?,?,?,?)`).run(randomBytes(16).toString('hex'), 'visit_schedule',
            schedule.id, schedule.token_hash, schedule.id, '/visit-schedule/', now);
        }
      }
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function ensurePhoneKeyNonUnique() {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'influencers'").get();
  if (!table?.sql || !/\bphone_key\s+TEXT\s+UNIQUE\b/i.test(table.sql)) return;

  const tableSql = table.sql
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"?influencers"?)\s*\(/i, 'CREATE TABLE influencers_phonekey_migration (')
    .replace(/\bphone_key\s+TEXT\s+UNIQUE\b/i, 'phone_key TEXT');
  if (tableSql === table.sql) throw new Error('Could not prepare the influencers phone-key migration.');

  const columns = database.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name);
  const quotedColumns = columns.map((column) => `"${column.replace(/"/g, '""')}"`).join(', ');
  const objects = database.prepare(`SELECT sql FROM sqlite_master
    WHERE tbl_name = 'influencers' AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all();

  database.exec('PRAGMA foreign_keys = OFF');
  try {
    database.exec('BEGIN IMMEDIATE');
    database.exec(tableSql);
    database.exec(`INSERT INTO influencers_phonekey_migration (${quotedColumns})
      SELECT ${quotedColumns} FROM influencers`);
    database.exec('DROP TABLE influencers');
    database.exec('ALTER TABLE influencers_phonekey_migration RENAME TO influencers');
    for (const object of objects) database.exec(object.sql);
    if (database.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('Foreign-key validation failed during the influencers phone-key migration.');
    }
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    database.exec('PRAGMA foreign_keys = ON');
  }
}
ensurePhoneKeyNonUnique();
database.exec(`UPDATE influencers
  SET record_json = json_set(record_json, '$."Influencer Status"', 'Active')
  WHERE json_valid(record_json) AND json_type(record_json, '$."Influencer Status"') IS NULL`);
const legacyCampaignDateSnapshot = new Map(database.prepare(
  'SELECT id, start_date AS startDate, created_at AS createdAt FROM campaigns'
).all().map((row) => [row.id, { startDate: row.startDate, createdAt: row.createdAt }]));
if (process.env.FIKRATAK_ENABLE_VISIT_QR_MIGRATION !== undefined
  && process.env.FIKRATAK_ENABLE_VISIT_QR_MIGRATION !== '1') {
  throw new Error('FIKRATAK_ENABLE_VISIT_QR_MIGRATION must be unset or set to 1.');
}
const publicVisitColumns = new Set(database.prepare('PRAGMA table_info(public_visits)').all().map((column) => column.name));
let visitQrSchemaReady = publicVisitColumns.has('qr_token_hash');
if (!visitQrSchemaReady && process.env.FIKRATAK_ENABLE_VISIT_QR_MIGRATION === '1') {
  if (Number(database.prepare('PRAGMA user_version').get().user_version) !== 0) {
    throw new Error('لا يمكن تطبيق ترحيل QR القديم على قاعدة بيانات ذات إصدار مخطط أحدث.');
  }
  await applyVisitQrMigration(database, { backupDir });
  visitQrSchemaReady = true;
}
if (process.env.FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION !== undefined
  && process.env.FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION !== '1') {
  throw new Error('FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION must be unset or set to 1.');
}
const influencerQrColumns = new Set(database.prepare('PRAGMA table_info(influencers)').all().map((column) => column.name));
let influencerQrSchemaReady = influencerQrColumns.has('qr_token_hash')
  && influencerQrColumns.has('qr_link_ciphertext')
  && influencerQrColumns.has('qr_id')
  && influencerQrColumns.has('qr_url');
if (!influencerQrSchemaReady && process.env.FIKRATAK_ENABLE_INFLUENCER_QR_MIGRATION === '1') {
  await applyInfluencerQrMigration(database, { backupDir });
  influencerQrSchemaReady = true;
}
if (influencerQrSchemaReady) {
  database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_influencers_qr_token_hash
    ON influencers(qr_token_hash) WHERE qr_token_hash IS NOT NULL`);
  database.exec(`CREATE TABLE IF NOT EXISTS influencer_qr_scan_attempts (
    id TEXT PRIMARY KEY,
    influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
    visit_id TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('confirmed','invalid','cancelled','already_confirmed','no_visit','rate_limited')),
    reason TEXT NOT NULL DEFAULT '',
    attempted_at TEXT NOT NULL,
    device_type TEXT NOT NULL DEFAULT 'unknown',
    latitude REAL,
    longitude REAL,
    accuracy REAL
  )`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_influencer_qr_attempts_influencer
    ON influencer_qr_scan_attempts(influencer_id, attempted_at DESC)`);
  if (linkEncryptionKey) {
    const missing = database.prepare(`SELECT id FROM influencers
      WHERE archived_at IS NULL AND (qr_token_hash IS NULL OR qr_link_ciphertext IS NULL OR qr_id IS NULL OR qr_url IS NULL)`)
      .all();
    for (const row of missing) {
      const credentials = newPublicVisitCheckinCredentials();
      if (!credentials) break;
      const token = decryptLinkToken(credentials.linkCiphertext);
      const qrId = randomBytes(16).toString('hex');
      const qrUrl = `/visit-checkin/${token}`;
      database.prepare(`UPDATE influencers SET qr_token_hash = ?, qr_link_ciphertext = ?,
        qr_id = COALESCE(qr_id, ?), qr_url = COALESCE(qr_url, ?),
        qr_enabled = 1, qr_issued_at = COALESCE(qr_issued_at, ?)
        WHERE id = ?`).run(
          credentials.tokenHash, credentials.linkCiphertext, qrId, qrUrl,
          new Date().toISOString(), row.id
        );
    }
  }
}
if (process.env.FIKRATAK_ENABLE_INFLUENCER_COLLABORATION_MIGRATION !== undefined
  && process.env.FIKRATAK_ENABLE_INFLUENCER_COLLABORATION_MIGRATION !== '1') {
  throw new Error('FIKRATAK_ENABLE_INFLUENCER_COLLABORATION_MIGRATION must be unset or set to 1.');
}
const collaborationTableExists = Boolean(database.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'influencer_collaborations'"
).get());
let collaborationSchemaReady = Number(database.prepare('PRAGMA user_version').get().user_version)
  >= influencerCollaborationSchemaVersion && collaborationTableExists;
if (!collaborationSchemaReady && process.env.FIKRATAK_ENABLE_INFLUENCER_COLLABORATION_MIGRATION === '1') {
  await applyInfluencerCollaborationMigration(database, {
    backupDir,
    campaignDates: legacyCampaignDateSnapshot
  });
  collaborationSchemaReady = true;
}

function collaborationStatusForCampaignTarget({ executionType, visitStatus, visitedAt, hasVisitCheckin = false }) {
  if (executionType !== 'visit') return 'added';
  if (visitStatus === 'cancelled') return 'cancelled';
  if (visitStatus === 'not_done') return 'not_done';
  if (visitStatus === 'completed' || visitedAt || hasVisitCheckin) return 'visit_confirmed';
  return 'added';
}

function upsertCampaignCollaborations(campaign, targets, addedAt) {
  if (!collaborationSchemaReady) return;
  const insert = database.prepare(`INSERT INTO influencer_collaborations
      (id, campaign_id, influencer_id, campaign_name, client_name, added_at,
       added_at_is_approximate, legacy_migrated, participation_type, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    ON CONFLICT(campaign_id, influencer_id) DO UPDATE SET
      campaign_name = excluded.campaign_name,
      client_name = excluded.client_name,
      added_at = CASE WHEN influencer_collaborations.status = 'removed'
        THEN excluded.added_at ELSE influencer_collaborations.added_at END,
      added_at_is_approximate = CASE WHEN influencer_collaborations.status = 'removed'
        THEN 0 ELSE influencer_collaborations.added_at_is_approximate END,
      legacy_migrated = CASE WHEN influencer_collaborations.status = 'removed'
        THEN 0 ELSE influencer_collaborations.legacy_migrated END,
      participation_type = CASE WHEN influencer_collaborations.status = 'removed'
        THEN excluded.participation_type ELSE influencer_collaborations.participation_type END,
      status = excluded.status,
      removed_at = CASE WHEN influencer_collaborations.status = 'removed'
        THEN NULL ELSE influencer_collaborations.removed_at END,
      campaign_deleted_at = NULL,
      updated_at = excluded.updated_at`);
  for (const target of targets) {
    insert.run(
      randomBytes(16).toString('hex'), campaign.id, target.id,
      campaign.campaignName, campaign.clientName, addedAt,
      target.executionType === 'visit' ? 'visit' : 'other',
      collaborationStatusForCampaignTarget(target), addedAt, addedAt
    );
  }
}

function updateCampaignCollaborationStatus(campaignId, influencerId, updatedAt) {
  if (!collaborationSchemaReady) return;
  const target = database.prepare(`SELECT execution_type AS executionType, visit_status AS visitStatus,
      visited_at AS visitedAt,
      EXISTS (SELECT 1 FROM campaign_checkin_history h
        WHERE h.campaign_id = t.campaign_id AND h.influencer_id = t.influencer_id
          AND h.action_type = 'visit') AS hasVisitCheckin
    FROM campaign_targets t WHERE campaign_id = ? AND influencer_id = ?`)
    .get(campaignId, influencerId);
  if (!target) return;
  const status = collaborationStatusForCampaignTarget(target);
  database.prepare(`UPDATE influencer_collaborations SET status = ?, updated_at = ?
    WHERE campaign_id = ? AND influencer_id = ? AND status != 'removed' AND campaign_deleted_at IS NULL`)
    .run(status, updatedAt, campaignId, influencerId);
}

function requireCollaborationSchema(response) {
  if (collaborationSchemaReady) return true;
  json(response, 503, { error: 'سجل التعاون غير مهيأ. يلزم تطبيق ترحيل قاعدة البيانات بعد النسخة الاحتياطية المعتمدة.' });
  return false;
}

function localDateStamp(date = new Date()) {
  const part = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

function backupFilePattern() {
  return /^fikratak-\d{4}-\d{2}-\d{2}(?:-\d{6}-[a-f0-9]{6})?\.sqlite$/;
}

async function listBackupFiles() {
  const files = [];
  for (const name of await readdir(backupDir)) {
    if (!backupFilePattern().test(name)) continue;
    const path = resolve(backupDir, name);
    const info = await stat(path);
    if (info.isFile()) files.push({ name, path, size: info.size, modifiedAt: info.mtime.toISOString() });
  }
  return files.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
}

function validateBackupFile(path) {
  const snapshot = openSQLiteDatabase(path);
  try {
    const integrity = snapshot.prepare('PRAGMA quick_check').get().quick_check;
    const journalMode = snapshot.prepare('PRAGMA journal_mode = DELETE').get().journal_mode;
    return integrity === 'ok' && journalMode === 'delete';
  } finally {
    snapshot.close();
  }
}

async function pruneBackups(files) {
  for (const file of files.slice(backupRetentionCount)) await rm(file.path);
}

async function createBackup(manual = false) {
  if (backupInProgress) throw Object.assign(new Error('هناك نسخة احتياطية قيد الإنشاء بالفعل.'), { status: 409 });
  backupInProgress = true;
  backupStatus.lastAttemptAt = new Date().toISOString();
  try {
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    const date = localDateStamp();
    if (!manual && backupStatus.lastSuccessAt && localDateStamp(new Date(backupStatus.lastSuccessAt)) === date) {
      return { file: backupStatus.lastFile, created: false };
    }

    const dailyName = `fikratak-${date}.sqlite`;
    const dailyPath = resolve(backupDir, dailyName);
    let dailyFileIsInvalid = false;
    if (!manual) {
      try {
        const info = await stat(dailyPath);
        if (info.isFile() && validateBackupFile(dailyPath)) {
          backupStatus.state = 'success';
          backupStatus.lastSuccessAt = info.mtime.toISOString();
          backupStatus.lastFile = dailyName;
          backupStatus.lastError = '';
          await pruneBackups(await listBackupFiles());
          return { file: dailyName, created: false };
        }
        dailyFileIsInvalid = info.isFile();
      } catch (error) {
        if (error.code === 'SQLITE_NOTADB' || error.message.includes('not a database')) dailyFileIsInvalid = true;
        else if (error.code !== 'ENOENT') throw error;
      }
    }

    const suffix = `${String(new Date().getHours()).padStart(2, '0')}${String(new Date().getMinutes()).padStart(2, '0')}${String(new Date().getSeconds()).padStart(2, '0')}-${randomBytes(3).toString('hex')}`;
    const fileName = manual || dailyFileIsInvalid ? `fikratak-${date}-${suffix}.sqlite` : dailyName;
    const destination = resolve(backupDir, fileName);
    const temporary = resolve(backupDir, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await database.backup(temporary);
      await chmod(temporary, 0o600);
      if (!validateBackupFile(temporary)) throw new Error('فشل التحقق من سلامة نسخة قاعدة البيانات.');
      await rename(temporary, destination);
      const files = await listBackupFiles();
      await pruneBackups(files);
      backupStatus.state = 'success';
      backupStatus.lastSuccessAt = new Date().toISOString();
      backupStatus.lastFile = fileName;
      backupStatus.lastError = '';
      if (!manual) recordSystemAudit('backup.create', 'system', 'success', {
        label: fileName, values: { backupType: 'sqlite', created: true }
      });
      return { file: fileName, created: true };
    } finally {
      await rm(temporary, { force: true });
    }
  } catch (error) {
    backupStatus.state = 'error';
    backupStatus.lastError = error.message;
    if (!manual) recordSystemAudit('backup.create', 'system', 'failure', {
      label: 'SQLite', values: { backupType: 'sqlite' }
    });
    throw error;
  } finally {
    backupInProgress = false;
  }
}

async function createImportBackup(response) {
  const auditContext = auditResponseContexts.get(response);
  if (!auditContext?.startTransaction) {
    throw new Error('تعذر بدء معاملة الاستيراد بعد النسخة الاحتياطية.');
  }
  await createBackup(true);
  auditContext.startTransaction();
}

async function getBackupSummary() {
  try {
    const files = await listBackupFiles();
    const latest = files[0];
    return {
      directory: backupDir,
      retentionCount: backupRetentionCount,
      state: backupStatus.state,
      lastAttemptAt: backupStatus.lastAttemptAt,
      lastSuccessAt: latest?.modifiedAt || (files.length ? backupStatus.lastSuccessAt : ''),
      lastFile: latest?.name || (files.length ? backupStatus.lastFile : ''),
      lastError: backupStatus.lastError,
      backupCount: files.length,
      directoryAvailable: true,
      backupInProgress
    };
  } catch (error) {
    return {
      directory: backupDir,
      retentionCount: backupRetentionCount,
      state: backupStatus.state === 'success' ? 'error' : backupStatus.state,
      lastAttemptAt: backupStatus.lastAttemptAt,
      lastSuccessAt: backupStatus.lastSuccessAt,
      lastFile: backupStatus.lastFile,
      lastError: error.message,
      backupCount: 0,
      directoryAvailable: false,
      backupInProgress
    };
  }
}

async function loadInfluencerExcelStatus() {
  if (influencerExcelStatusLoaded) return;
  influencerExcelStatusLoaded = true;
  try {
    const saved = JSON.parse(await readFile(influencerExcelStatusPath, 'utf8'));
    if (!['pending', 'success', 'error'].includes(saved.state)
      || typeof saved.lastAttemptAt !== 'string'
      || typeof saved.lastSuccessAt !== 'string'
      || !Number.isSafeInteger(saved.recordCount) || saved.recordCount < 0
        || typeof saved.lastError !== 'string'
        || (saved.sourceHash !== undefined && typeof saved.sourceHash !== 'string')) {
        throw new Error('ملف حالة نسخة Excel غير صالح.');
      }
      Object.assign(influencerExcelStatus, saved);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      influencerExcelStatus.state = 'error';
      influencerExcelStatus.lastError = error.message;
    }
  }
}

async function saveInfluencerExcelStatus() {
  const temporary = resolve(backupDir, `.Fikratak_Influencers.status.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(influencerExcelStatus), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, influencerExcelStatusPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readOptionalFile(path) {
  try { return await readFile(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function restoreOptionalFile(path, contents) {
  if (contents === null) {
    await rm(path, { force: true });
    return;
  }
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.restore`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function restoreInfluencerExcelSnapshot(context) {
  const snapshot = context?.influencerExcelSnapshot;
  if (!snapshot) return;
  await restoreOptionalFile(influencerExcelPath, snapshot.workbook);
  await restoreOptionalFile(influencerExcelStatusPath, snapshot.statusFile);
  Object.assign(influencerExcelStatus, snapshot.status);
  delete context.influencerExcelSnapshot;
}

async function getInfluencerExcelSummary() {
  await loadInfluencerExcelStatus();
  return {
    path: influencerExcelPath,
    fileName: influencerExcelFileName,
    state: influencerExcelStatus.state,
    lastAttemptAt: influencerExcelStatus.lastAttemptAt,
    lastSuccessAt: influencerExcelStatus.lastSuccessAt,
    recordCount: influencerExcelStatus.recordCount,
    lastError: influencerExcelStatus.lastError,
    fileAvailable: await stat(influencerExcelPath).then((info) => info.isFile()).catch((error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }),
    inProgress: influencerExcelInProgress
  };
}

async function acquireInfluencerExcelLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle;
    try {
      handle = await open(influencerExcelLockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
      return handle;
    } catch (error) {
      if (handle) {
        await handle.close();
        await rm(influencerExcelLockPath, { force: true });
      }
      if (error.code !== 'EEXIST') throw error;
      let lockData;
      let lockInfo;
      try {
        [lockData, lockInfo] = await Promise.all([
          readFile(influencerExcelLockPath, 'utf8'),
          stat(influencerExcelLockPath)
        ]);
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
        throw readError;
      }
      let activeProcess = false;
      let lock;
      try {
        lock = JSON.parse(lockData);
      } catch (parseError) {
        logFailure('Excel backup lock could not be parsed', parseError);
      }
      if (Number.isSafeInteger(lock?.pid) && lock.pid > 0) {
        try { process.kill(lock.pid, 0); activeProcess = true; }
        catch (processError) { activeProcess = processError.code !== 'ESRCH'; }
      }
      if (activeProcess || Date.now() - lockInfo.mtimeMs < 10 * 60 * 1000) {
        throw Object.assign(new Error('تحديث ملف Excel قيد التنفيذ بالفعل.'), { status: 409 });
      }
      await rm(influencerExcelLockPath, { force: true });
    }
  }
  throw Object.assign(new Error('تعذر الحصول على قفل تحديث ملف Excel.'), { status: 409 });
}

function readInfluencerExportSnapshot() {
  let rows;
  database.exec('BEGIN');
  try {
    rows = database.prepare('SELECT id, record_json FROM influencers ORDER BY id').all();
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  const sourceHash = createHash('sha256');
  const records = rows.map((row) => {
    sourceHash.update(row.id).update('\0').update(row.record_json).update('\n');
    return {
      id: row.id,
      record: deriveInfluencerFields(JSON.parse(row.record_json || '{}'))
    };
  });
  return { records, sourceHash: sourceHash.digest('hex') };
}

async function createInfluencerExcelBackup(manual = false, auditContext = null) {
  await loadInfluencerExcelStatus();
  const date = localDateStamp();
  if (!manual && influencerExcelStatus.state === 'success' && influencerExcelStatus.lastSuccessAt
    && localDateStamp(new Date(influencerExcelStatus.lastSuccessAt)) === date) {
    try {
      const fileInfo = await stat(influencerExcelPath);
      const snapshot = readInfluencerExportSnapshot();
      if (fileInfo.isFile() && influencerExcelStatus.sourceHash
        && snapshot.sourceHash === influencerExcelStatus.sourceHash) {
        return { created: false, recordCount: influencerExcelStatus.recordCount, path: influencerExcelPath };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  try {
    await mkdir(backupDir, { recursive: true });
  } catch (error) {
    influencerExcelStatus.lastAttemptAt = new Date().toISOString();
    influencerExcelStatus.state = 'error';
    influencerExcelStatus.lastError = error.message;
    if (!error.status) error.status = 503;
    throw error;
  }
  const lockHandle = await acquireInfluencerExcelLock();
  influencerExcelInProgress = true;
  try {
    if (auditContext) {
      auditContext.influencerExcelSnapshot = {
        workbook: await readOptionalFile(influencerExcelPath),
        statusFile: await readOptionalFile(influencerExcelStatusPath),
        status: { ...influencerExcelStatus }
      };
    }
    influencerExcelStatus.lastAttemptAt = new Date().toISOString();
    influencerExcelStatus.lastError = '';
    const snapshot = readInfluencerExportSnapshot();
    const records = snapshot.records;

    const keys = [...new Set(records.flatMap(({ record }) => Object.keys(record)))].sort((left, right) => left.localeCompare(right, 'en'));
    const headers = ['ID', ...keys];
    const rows = records.map(({ id, record }) => [id, ...keys.map((key) => record[key] ?? '')]);
    const workbook = createXlsxWorkbook(headers, rows, { parseFollower: parseFollowerValue });
    validateXlsxWorkbook(workbook, rows.length);
    const temporary = resolve(backupDir, `.${influencerExcelFileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(temporary, workbook, { flag: 'wx', mode: 0o600 });
      const written = await readFile(temporary);
      validateXlsxWorkbook(written, rows.length);
      await rename(temporary, influencerExcelPath);
    } finally {
      await rm(temporary, { force: true });
    }
    influencerExcelStatus.state = 'success';
    influencerExcelStatus.lastSuccessAt = new Date().toISOString();
    influencerExcelStatus.recordCount = rows.length;
    influencerExcelStatus.sourceHash = snapshot.sourceHash;
    influencerExcelStatus.lastError = '';
    await saveInfluencerExcelStatus();
    if (!manual) recordSystemAudit('backup.create', 'system', 'success', {
      label: influencerExcelFileName, values: { backupType: 'influencer_excel', recordCount: rows.length }
    });
    return { created: true, recordCount: rows.length, path: influencerExcelPath };
  } catch (error) {
    influencerExcelStatus.state = 'error';
    influencerExcelStatus.lastError = error.message;
    if (!manual) recordSystemAudit('backup.create', 'system', 'failure', {
      label: influencerExcelFileName, values: { backupType: 'influencer_excel' }
    });
    try { await saveInfluencerExcelStatus(); }
    catch (statusError) { logFailure('Excel backup status could not be saved', statusError); }
    if (!error.status) error.status = 503;
    throw error;
  } finally {
    influencerExcelInProgress = false;
    await lockHandle.close();
    await rm(influencerExcelLockPath, { force: true });
  }
}

async function runDailyBackup() {
  await withAsyncLock(acquireApiRequestLock, async () => {
    try {
      await createBackup();
    } catch (error) {
      logFailure('Daily database backup failed', error);
    }
    try {
      await createInfluencerExcelBackup();
    } catch (error) {
      logFailure('Daily influencer Excel backup failed', error);
    }
  });
}

function auditSafeValue(value, key = '', depth = 0) {
  if (/password|secret|token|session|phone|mobile|email|contact|image|base64|reset.?code|confirmation.?username/i.test(key)
    || /^(?:number|country code|full_mobile_number)$/i.test(key)) return undefined;
  if (depth > 4) return '[nested]';
  if (Array.isArray(value)) return { count: value.length };
  if (value && typeof value === 'object') {
    const output = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, 60)) {
      const safe = auditSafeValue(childValue, childKey, depth + 1);
      if (safe !== undefined) output[childKey] = safe;
    }
    return output;
  }
  if (typeof value === 'string') return value.slice(0, 1000);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

function auditEntitySnapshot(pathname) {
  const definitions = [
    [/^\/api\/influencers\/([^/]+)$/, id => database.prepare('SELECT id, record_json AS recordJson, archived_at AS archivedAt FROM influencers WHERE id = ?').get(id), 'influencer'],
    [/^\/api\/campaigns\/([a-f0-9]{32})$/, id => database.prepare('SELECT id, campaign_name AS name, company_name AS companyName, service_type AS serviceType, execution_mode AS executionMode FROM campaigns WHERE id = ?').get(id), 'campaign'],
    [/^\/api\/coverage\/([a-f0-9]{32})$/, id => coverageVideoById(id), 'coverage_video'],
    [/^\/api\/client-catalogs\/([a-f0-9]{32})$/, id => database.prepare('SELECT id, offer_name AS name, client_name AS clientName, company_name AS companyName, brand_id AS brandId, active, offer_status AS status FROM client_catalogs WHERE id = ?').get(id), 'client_offer'],
    [/^\/api\/client-accounts\/([a-f0-9]{32})$/, id => database.prepare('SELECT id, username, client_name AS clientName, company_name AS companyName, active, display_mode AS displayMode FROM client_accounts WHERE id = ?').get(id), 'client_account'],
    [/^\/api\/users\/([^/]+)$/, id => database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id), 'user'],
    [/^\/api\/campaigns\/[a-f0-9]{32}\/presentations\/([a-f0-9]{32})$/, id => database.prepare('SELECT id, brand_id AS brandId, active, fields_json AS fields FROM campaign_presentations WHERE id = ?').get(id), 'campaign_presentation'],
    [/^\/api\/visit-schedules\/([a-f0-9]{32})(?:\/.*)?$/, id => database.prepare('SELECT id, title AS name, status, active FROM public_visit_schedules WHERE id = ?').get(id), 'visit_schedule']
  ];
  for (const [pattern, read, type] of definitions) {
    const match = pathname.match(pattern);
    if (!match) continue;
    let id = match[1];
    if (type === 'influencer') {
      try { id = decodeURIComponent(id); } catch { return { type, id: '', values: null }; }
    }
    const row = read(id);
    if (!row) return { type, id, values: null };
    if (type === 'influencer') {
      try { row.record = auditSafeValue(JSON.parse(row.recordJson || '{}')); } catch { row.record = {}; }
      delete row.recordJson;
      row.name = row.record.Name || '';
    }
    if (type === 'campaign_presentation') {
      try { row.fields = JSON.parse(row.fields || '[]'); } catch { row.fields = []; }
    }
    return {
      type, id, values: auditSafeValue(row),
      label: String(row.name || row.title || row.influencerName || row.clientName || row.username || '')
    };
  }
  const nested = pathname.match(/^\/api\/([^/]+)\/([^/]+)(?:\/([^/]+))?/);
  return nested ? { type: nested[1].replace(/s$/, ''), id: nested[3] || nested[2], values: null } : { type: '', id: '', values: null };
}

function auditAction(pathname, method) {
  if (pathname === '/api/legacy-export' || /\/(?:influencers\/export|export)$/.test(pathname)
    || /\/campaigns\/[^/]+\/export$/.test(pathname) || /\/client-catalogs\/[^/]+\/export$/.test(pathname)
    || /\/campaigns\/[^/]+\/targets\/[^/]+\/qr-export$/.test(pathname)) return ['data.export', 'data'];
  if (pathname === '/api/backups/create' || pathname === '/api/backups/influencers/create') return ['backup.create', 'system'];
  if (pathname.includes('/restore')) return ['data.restore', 'system'];
  if (/^\/api\/import(?:\/|$)/.test(pathname)) return ['influencers.import', 'influencers'];
  if (/^\/api\/client-portal\/offers\/[^/]+\/targets\/[^/]+\/decision$/.test(pathname)
    || /^\/api\/client-catalog\/[^/]+\/decision$/.test(pathname)) return ['client_offer.decision', 'client_offers'];
  if (/^\/api\/client-portal\/campaigns\/[^/]+\/targets\/[^/]+\/decision$/.test(pathname)) return ['campaign.client_decision', 'campaigns'];
  if (pathname === '/api/client-catalogs' && method === 'POST') return ['client_offer.create', 'client_offers'];
  if (/^\/api\/visit-schedules(?:\/|$)/.test(pathname)) {
    const action = /\/reissue$/.test(pathname) ? 'visit_schedule.link.reissue'
      : /\/publish$/.test(pathname) ? 'visit_schedule.publish'
        : /\/draft$/.test(pathname) ? 'visit_schedule.draft'
          : /\/import-confirm$/.test(pathname) ? 'visit_schedule.import'
            : /\/import-preview$/.test(pathname) ? 'visit_schedule.import.preview'
              : /\/visits\/[a-f0-9]{32}$/.test(pathname) ? method === 'DELETE' ? 'visit.delete' : 'visit.update'
                : /\/visits$/.test(pathname) ? 'visit.create'
                  : method === 'DELETE' ? 'visit_schedule.delete' : method === 'POST' ? 'visit_schedule.create' : 'visit_schedule.update';
    return [action, 'visit_schedules'];
  }
  if (/^\/api\/coverage(?:\/[a-f0-9]{32})?$/.test(pathname)) {
    return [method === 'DELETE' ? 'coverage.delete' : method === 'POST' ? 'coverage.create' : 'coverage.update', 'coverage'];
  }
  if ((pathname === '/api/client-catalogs/import-confirm'
    || /^\/api\/client-catalogs\/[a-f0-9]{32}\/influencers$/.test(pathname)) && method === 'POST') {
    return ['client_offer.influencers.add', 'client_offers'];
  }
  if (pathname === '/api/influencers' || /^\/api\/influencers\/[^/]+/.test(pathname)) {
    const suffix = pathname.match(/^\/api\/influencers\/[^/]+\/([^/]+)/)?.[1];
    if (suffix === 'status') return ['influencer.status.change', 'influencers'];
    if (suffix === 'follower-updates') return ['influencer.followers.update', 'influencers'];
    if (suffix === 'advertiser-notes') return ['influencer.note.change', 'influencers'];
    if (suffix === 'collaborations') return ['influencer.collaboration.change', 'influencers'];
    if (suffix === 'restore') return ['influencer.restore', 'influencers'];
    return [method === 'POST' && pathname === '/api/influencers' ? 'influencer.create'
      : method === 'DELETE' ? 'influencer.archive' : method === 'PUT' ? 'influencer.update' : 'influencer.change', 'influencers'];
  }
  if (/^\/api\/campaigns/.test(pathname)) return [method === 'DELETE' ? 'campaign.delete' : method === 'POST' ? 'campaign.create' : 'campaign.change', 'campaigns'];
  if (/^\/api\/client-catalog/.test(pathname) || /^\/api\/client-inquiries/.test(pathname)) return [method === 'DELETE' ? 'client_offer.delete' : method === 'POST' ? 'client_offer.create_or_decision' : 'client_offer.change', 'client_offers'];
  if (/^\/api\/client-accounts/.test(pathname) || /^\/api\/client-portal-templates/.test(pathname)) return [method === 'DELETE' ? 'client_account.delete' : method === 'POST' ? 'client_account.create' : 'client_account.change', 'clients'];
  if (/^\/api\/users/.test(pathname)) return [method === 'DELETE' ? 'user.delete' : method === 'POST' ? 'user.create' : 'user.change', 'users'];
  if (/^\/api\/client-portal\//.test(pathname)) return ['client_portal.change', 'client_portal'];
  if (pathname === '/api/login' || pathname === '/api/client-portal/login') return ['auth.login', 'auth'];
  if (/^\/api\/settings\//.test(pathname)) return ['settings.change', 'settings'];
  return [`${method.toLowerCase()} ${pathname.slice(5)}`, pathname.split('/')[2] || 'system'];
}

function auditEntityLabel(context, body, snapshot) {
  return String(snapshot?.label || body?.Name || body?.name || body?.title || body?.offerName || body?.campaignName
    || body?.clientName || body?.username || body?.brandId || '').slice(0, 200);
}

function recordAuditContext(context) {
  const { request, status, value, before } = context;
  if (!request.method || request.method === 'GET' || !request.url?.startsWith('/api/')) return;
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  const [action, section] = auditAction(pathname, request.method);
  const body = auditRequestBodies.get(request) || {};
  const after = auditEntitySnapshot(pathname);
  const responseValue = value && typeof value === 'object' ? value : {};
  const entityId = before?.id || after?.id || responseValue.record?.id || responseValue.campaign?.id
    || responseValue.catalog?.id || responseValue.schedule?.id || responseValue.account?.id || responseValue.user?.id
    || responseValue.video?.id || responseValue.id || '';
  const entityType = before?.type || after?.type
    || (action.startsWith('influencer.') || action === 'influencers.import' ? 'influencer'
      : action.startsWith('client_offer.') ? 'client_offer'
        : action.startsWith('campaign.') ? 'campaign'
          : action.startsWith('visit_schedule.') ? 'visit_schedule'
            : action.startsWith('visit.') ? 'visit'
          : action.startsWith('user.') ? 'user'
            : action.startsWith('client_account.') ? 'client_account'
                    : action.startsWith('coverage.') ? 'coverage_video'
                    : action.startsWith('backup.') || action === 'data.restore' ? 'system' : '');
  const oldValues = before?.values || null;
  let newValues = after?.values || auditSafeValue(body);
  if (status >= 400) {
    newValues = auditSafeValue({ attempted: body, error: responseValue.error || '', httpStatus: status });
  }
  if (status < 400 && action === 'influencers.import') {
    const mainUsernameChanges = Object.fromEntries(
      (Array.isArray(responseValue.mainUsernameChanges) ? responseValue.mainUsernameChanges : [])
        .slice(0, 100).map((change, index) => [String(index + 1), change])
    );
    newValues = auditSafeValue({ created: responseValue.created, updated: responseValue.updated,
      unchanged: responseValue.unchanged, failed: responseValue.failed, rows: body.rows?.length ?? body.recordCount,
      updatedInfluencers: responseValue.updatedInfluencers,
      batchId: responseValue.batchId || '', mainUsernameChanged: responseValue.mainUsernameChanged || 0,
      mainUsernameChanges });
  }
  if (status < 400 && responseValue.mainUsernameChange?.changed) {
    newValues = auditSafeValue({
      ...(newValues && typeof newValues === 'object' ? newValues : {}),
      mainUsernameChange: responseValue.mainUsernameChange,
      batchId: responseValue.batchId || ''
    });
  }
  if (status < 400 && action === 'influencer.collaboration.change') {
    newValues = auditSafeValue({ changedFields: Object.keys(body).filter((key) => ['participationType', 'internalNote'].includes(key)) });
  }
  if (pathname.startsWith('/api/public-visit-checkin/')) {
    newValues = auditSafeValue({
      visitCheckin: true,
      outcome: responseValue.status || 'unavailable',
      httpStatus: status
    });
  }
  if (action === 'data.export') {
    newValues = auditSafeValue({
      exportType: pathname,
      scope: body.scope || '',
      filterCount: Object.keys(body.filters || {}).length,
      rowCount: status < 400
        ? Array.isArray(responseValue.rows) ? responseValue.rows.length
          : responseValue.checkinPath ? 1 : Number(body.recordCount) || 0
        : undefined,
      httpStatus: status,
      error: status >= 400 ? responseValue.error || '' : undefined
    });
  }
  if (action === 'backup.create') {
    const backupType = pathname === '/api/backups/influencers/create' ? 'influencer_excel' : 'database';
    newValues = auditSafeValue({
      exportType: pathname,
      backupType,
      fileName: status < 400 ? responseValue.file || '' : undefined,
      recordCount: status < 400 ? Number(responseValue.recordCount) || 0 : undefined,
      httpStatus: status,
      error: status >= 400 ? responseValue.error || '' : undefined
    });
  }
  const user = context.user;
  const client = context.client;
  const attemptedUsername = typeof body.username === 'string' ? body.username.slice(0, 100) : '';
  const actorUsername = user?.username || client?.clientName || attemptedUsername || 'unknown';
  const actorRole = user?.role || (client ? 'client' : 'anonymous');
  try {
    database.prepare(`INSERT INTO audit_events
      (id, actor_user_id, actor_username, actor_role, action, section, entity_type, entity_id,
       entity_label, outcome, http_status, old_values_json, new_values_json, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomBytes(16).toString('hex'), user?.id || client?.id || null, actorUsername, actorRole,
      action, section, entityType, String(entityId || before?.id || after?.id || ''),
      auditEntityLabel(context, body, before || after),
      status >= 200 && status < 400 ? 'success' : 'failure', status || 500,
      oldValues ? JSON.stringify(oldValues).slice(0, 30000) : '',
      newValues ? JSON.stringify(newValues).slice(0, 30000) : '',
      new Date().toISOString()
    );
  } catch (error) {
    logFailure('Audit event could not be persisted', error);
    throw error;
  }
}

function recordSystemAudit(action, section, outcome, details = {}) {
  database.prepare(`INSERT INTO audit_events
    (id, actor_user_id, actor_username, actor_role, action, section, entity_type, entity_id,
     entity_label, outcome, http_status, old_values_json, new_values_json, occurred_at)
    VALUES (?, NULL, 'system', 'system', ?, ?, 'system', '', ?, ?, ?, '', ?, ?)`)
    .run(randomBytes(16).toString('hex'), action, section, String(details.label || '').slice(0, 200),
      outcome, outcome === 'success' ? 200 : 500,
      JSON.stringify(auditSafeValue(details.values || {})).slice(0, 30000), new Date().toISOString());
}

function json(response, status, value, extraHeaders = {}) {
  const auditContext = auditResponseContexts.get(response);
  if (auditContext) {
    auditContext.status = status;
    auditContext.value = value;
    auditContext.extraHeaders = extraHeaders;
    return;
  }
  const payload = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    ...extraHeaders
  });
  response.end(payload);
}

function cookieHeader(token, maxAge = Math.floor(sessionDurationMs / 1000)) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookieAttribute}`;
}

function clearCookieHeader() {
  return `sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookieAttribute}`;
}

function requestCookie(request, name) {
  const cookie = request.headers.cookie || '';
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return '';
}

function requestAddress(request) { return getRequestAddress(request, trustedProxies); }

function userView(row) {
  return { id: row.id, username: row.username, email: row.email || '', role: row.role, active: Boolean(row.active) };
}

function getSessionUser(request) {
  const token = requestCookie(request, 'sid');
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  const user = database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(session.userId);
  if (!user || !user.active) {
    sessions.delete(token);
    return null;
  }
  return user;
}

function requireRole(user, allowed) {
  return Boolean(user && allowed.includes(user.role));
}

function canManageData(user) {
  return requireRole(user, ['admin', 'editor']);
}

function requireDataExportRole(user) {
  return canManageData(user);
}

function getBrandSettings(brandId) {
  const row = database.prepare('SELECT configuration_json AS configurationJson FROM company_brand_settings WHERE brand_id = ?')
    .get(brandId);
  if (!row) return null;
  try { return JSON.parse(row.configurationJson); }
  catch { throw new Error(`Brand settings are invalid for ${brandId}.`); }
}

function getBrandSnapshot(row) {
  if (row?.brandSnapshotJson) {
    try { return JSON.parse(row.brandSnapshotJson); }
    catch { throw new Error('Saved presentation brand settings are invalid.'); }
  }
  return getBrandSettings(row?.brandId || 'fkretk') || defaultBrandSettings.fkretk;
}

async function verifySensitiveConfirmation(request, user, body) {
  if (!requireDataExportRole(user)) return { ok: false, status: 403, error: 'تصدير البيانات متاح للمدير والمحرر فقط.' };
  const attempt = allowResetAttempt(requestAddress(request), 'sensitive-export', 5, 15 * 60 * 1000);
  if (!attempt.allowed) return { ok: false, status: 429, error: 'تجاوزت عدد محاولات التأكيد. حاول لاحقًا.' };
  const username = normalizeUsername(body?.confirmationUsername);
  const password = typeof body?.confirmationPassword === 'string' ? body.confirmationPassword : '';
  const storedUser = database.prepare(`SELECT id, username, role, active, salt, password_hash
    FROM users WHERE id = ?`).get(user.id);
  const identityMatches = storedUser?.active && ['admin', 'editor'].includes(storedUser.role)
    && username.toLocaleLowerCase('en-US') === storedUser.username.toLocaleLowerCase('en-US');
  const valid = identityMatches && validateLoginPassword(password) && await checkPassword(password, storedUser);
  if (!valid) return { ok: false, status: 403, error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' };
  resetAttempts.delete(`sensitive-export:${requestAddress(request)}`);
  return { ok: true };
}

function verifySameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return !isProduction;
  try {
    const parsedOrigin = new URL(origin);
    if (isProduction && parsedOrigin.protocol !== 'https:') return false;
    if (allowedOrigins.size) return allowedOrigins.has(parsedOrigin.origin);
    return parsedOrigin.host.toLowerCase() === String(request.headers.host || '').toLowerCase();
  }
  catch { return false; }
}

function matchesSetupToken(candidate) {
  if (!setupToken || Date.now() >= setupTokenExpiresAt || typeof candidate !== 'string') return false;
  const expected = Buffer.from(setupToken, 'utf8');
  const supplied = Buffer.from(candidate, 'utf8');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function isLoopbackRequest(request) {
  const address = String(request.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return address === '127.0.0.1' || address === '::1';
}

async function readJson(request, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('حجم الطلب أكبر من الحد المسموح.'), { status: 413 });
    chunks.push(chunk);
  }
  if (size === 0) {
    auditRequestBodies.set(request, {});
    return {};
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    auditRequestBodies.set(request, value);
    return value;
  }
  catch { throw Object.assign(new Error('صيغة البيانات غير صحيحة.'), { status: 400 }); }
}

function xmlText(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name) => {
    if (name[0] === '#') {
      const codepoint = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(codepoint) && codepoint >= 0 && codepoint <= 0x10ffff ? String.fromCodePoint(codepoint) : '';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name.toLowerCase()] || entity;
  });
}

function zipEntries(buffer, {
  maxEntries = 200,
  maxEntryBytes = 10 * 1024 * 1024,
  maxExpandedBytes = 15 * 1024 * 1024,
  include = () => true
} = {}) {
  const endMin = Math.max(0, buffer.length - 22 - 0xffff);
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= endMin; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { endOffset = offset; break; }
  }
  if (endOffset < 0) throw Object.assign(new Error('ملف Excel غير صالح أو غير مكتمل.'), { status: 400 });
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  if (!entryCount || entryCount > maxEntries || centralOffset >= endOffset) {
    throw Object.assign(new Error('بنية ملف Excel غير مدعومة.'), { status: 400 });
  }
  const entries = new Map();
  let offset = centralOffset;
  let expandedSize = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > endOffset || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw Object.assign(new Error('بنية ملف Excel غير صالحة.'), { status: 400 });
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/g, '/');
    offset += 46 + nameLength + extraLength + commentLength;
    if (!name || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name)
      || name.split('/').includes('..') || (flags & 1) || entries.has(name)) {
      throw Object.assign(new Error('يحتوي ملف Excel على مسار أو تشفير غير مدعوم.'), { status: 400 });
    }
    if (!include(name) || name.endsWith('/')) continue;
    expandedSize += uncompressedSize;
    if (compressedSize > maxEntryBytes || uncompressedSize > maxEntryBytes || expandedSize > maxExpandedBytes) {
      throw Object.assign(new Error('حجم محتويات ملف Excel يتجاوز الحد المسموح.'), { status: 413 });
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw Object.assign(new Error('بنية ملف Excel غير صالحة.'), { status: 400 });
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > buffer.length) throw Object.assign(new Error('بيانات ملف Excel غير مكتملة.'), { status: 400 });
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let data;
    try {
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      else throw new Error('Unsupported ZIP compression method.');
    } catch {
      throw Object.assign(new Error('تعذر قراءة محتويات ملف Excel.'), { status: 400 });
    }
    if (data.length !== uncompressedSize) throw Object.assign(new Error('حجم بيانات ملف Excel غير متطابق.'), { status: 400 });
    entries.set(name, data);
  }
  return entries;
}

function xlsxEntries(buffer) {
  const included = new Set([
    '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml'
  ]);
  const archive = zipEntries(buffer, {
    maxEntries: 200,
    maxEntryBytes: 10 * 1024 * 1024,
    maxExpandedBytes: 15 * 1024 * 1024,
    include: (name) => included.has(name) || /^xl\/worksheets\/[^/]+\.xml$/i.test(name)
  });
  return new Map([...archive].map(([name, data]) => [name, data.toString('utf8')]));
}

function xlsxColumnIndex(reference) {
  const letters = String(reference || '').match(/^[A-Z]+/i)?.[0]?.toUpperCase() || '';
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

const xlsxSourceRowNumber = Symbol('xlsxSourceRowNumber');

function readXlsxWorksheet(base64, { firstNonEmpty = false } = {}) {
  if (typeof base64 !== 'string' || base64.length > 4_500_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw Object.assign(new Error('ملف Excel فارغ أو يتجاوز الحجم المسموح.'), { status: 400 });
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw Object.assign(new Error('ارفع ملف Excel من نوع .xlsx.'), { status: 400 });
  }
  const entries = xlsxEntries(buffer);
  const workbook = entries.get('xl/workbook.xml');
  const relationships = entries.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relationships) throw Object.assign(new Error('تعذر العثور على ورقة Excel داخل الملف.'), { status: 400 });
  const relationshipEntries = [...relationships.matchAll(/<Relationship\b([^>]*)\/?>/gi)]
    .map((match) => match[1]);
  const sheets = [...workbook.matchAll(/<sheet\b([^>]*)\/?>/gi)].map((match) => {
    const relationshipId = match[1].match(/\br:id=["']([^"']+)["']/i)?.[1];
    const target = relationshipEntries.find((attributes) =>
      attributes.match(/\bId=["']([^"']+)["']/i)?.[1] === relationshipId)
      ?.match(/\bTarget=["']([^"']+)["']/i)?.[1];
    if (!target) return null;
    const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    return { path: sheetPath, xml: entries.get(sheetPath) };
  }).filter((sheet) => sheet?.xml);
  if (!sheets.length) throw Object.assign(new Error('تعذر تحديد ورقة Excel الأولى.'), { status: 400 });
  const sharedStrings = [...(entries.get('xl/sharedStrings.xml') || '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)]
    .map((match) => [...match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((text) => xmlText(text[1])).join(''));
  for (const sheet of sheets) {
    const rows = [];
    const rowNumbers = [];
    for (const rowMatch of sheet.xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const rowNumber = Number(rowMatch[0].match(/\br=["'](\d+)["']/i)?.[1]) || rows.length + 1;
      const row = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const reference = cellMatch[1].match(/\br=["']([^"']+)["']/i)?.[1];
        const column = xlsxColumnIndex(reference);
        if (column < 0 || column > 100) continue;
        const type = cellMatch[1].match(/\bt=["']([^"']+)["']/i)?.[1] || '';
        const value = cellMatch[2] || '';
        const raw = type === 'inlineStr'
          ? [...value.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((match) => xmlText(match[1])).join('')
          : xmlText(value.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1] || '');
        row[column] = type === 's' ? sharedStrings[Number(raw)] || '' : raw;
      }
      if (row.some((value) => String(value || '').trim())) {
        rows.push(row.map((value) => String(value || '').trim()));
        rowNumbers.push(rowNumber);
      }
    }
    if (rows.length) return { rows, rowNumbers, sheetName: sheet.path };
    if (!firstNonEmpty) break;
  }
  throw Object.assign(new Error('يجب أن يحتوي الملف على صف عناوين وصف مؤثر واحد على الأقل.'), { status: 400 });
}

function xlsxPhotoArchive(base64) {
  if (typeof base64 !== 'string' || base64.length > 40_000_000
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
    throw Object.assign(new Error('ملف Excel فارغ أو يتجاوز الحجم المسموح.'), { status: 400 });
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw Object.assign(new Error('ارفع ملف Excel من نوع .xlsx.'), { status: 400 });
  }
  const archive = zipEntries(buffer, {
    maxEntries: 2500,
    maxEntryBytes: 10 * 1024 * 1024,
    maxExpandedBytes: 100 * 1024 * 1024,
    include: (name) => name === '[Content_Types].xml' || name === 'xl/workbook.xml'
      || name === 'xl/_rels/workbook.xml.rels' || name === 'xl/sharedStrings.xml'
      || /^xl\/worksheets\/(?:[^/]+\.xml|_rels\/[^/]+\.rels)$/i.test(name)
      || /^xl\/drawings\/(?:[^/]+\.xml|_rels\/[^/]+\.rels)$/i.test(name)
      || /^xl\/media\/[^/]+$/i.test(name)
      || /^xl\/(?:cellimages\.xml|_rels\/cellimages\.xml\.rels|metadata\.xml)$/i.test(name)
      || /^xl\/richdata\/(?:[^/]+\.xml|_rels\/[^/]+\.rels)$/i.test(name)
  });
  return new Map(archive);
}

function xlsxRelationshipPath(sourcePath) {
  return `${posix.dirname(sourcePath)}/_rels/${posix.basename(sourcePath)}.rels`;
}

function resolveXlsxTarget(sourcePath, target) {
  const value = String(target || '').replace(/\\/g, '/');
  if (!value || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || value.startsWith('//')) return '';
  const resolved = value.startsWith('/') ? posix.normalize(value.slice(1))
    : posix.normalize(posix.join(posix.dirname(sourcePath), value));
  return !resolved || resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')
    ? '' : resolved;
}

function xlsxAttributes(xml) {
  return Object.fromEntries([...String(xml || '').matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(["'])(.*?)\2/g)]
    .map((match) => [match[1].split(':').at(-1), xmlText(match[3])]));
}

function xlsxRelationshipMap(xml, sourcePath) {
  const relationships = new Map();
  for (const match of String(xml || '').matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)\/?>/gi)) {
    const attributes = xlsxAttributes(match[1]);
    if (!attributes.Id || attributes.TargetMode?.toLocaleLowerCase() === 'external') continue;
    const target = resolveXlsxTarget(sourcePath, attributes.Target);
    if (target) relationships.set(attributes.Id, target);
  }
  return relationships;
}

function xlsxImageAttributions(archive, sheetPath) {
  const sheetXml = archive.get(sheetPath)?.toString('utf8') || '';
  const rowImages = new Map();
  let unresolvedImageCount = 0;
  const referencedMedia = new Set();
  const addImage = (rowNumber, image) => {
    if (!rowNumber || rowNumber <= 1 || !image) { unresolvedImageCount += 1; return; }
    rowImages.set(rowNumber, [...(rowImages.get(rowNumber) || []), image]);
  };
  const sheetRelationships = xlsxRelationshipMap(
    archive.get(xlsxRelationshipPath(sheetPath))?.toString('utf8'), sheetPath
  );
  const drawingIds = [...sheetXml.matchAll(/<(?:[\w.-]+:)?drawing\b([^>]*)\/?>/gi)]
    .map((match) => xlsxAttributes(match[1]).id).filter(Boolean);
  for (const drawingId of drawingIds) {
    const drawingPath = sheetRelationships.get(drawingId);
    const drawingXml = archive.get(drawingPath)?.toString('utf8') || '';
    const imageRelationships = xlsxRelationshipMap(
      archive.get(xlsxRelationshipPath(drawingPath || ''))?.toString('utf8'), drawingPath || ''
    );
    const anchors = [...drawingXml.matchAll(/<(?:[\w.-]+:)?(twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?\1>/gi)];
    for (const anchor of anchors) {
      const content = anchor[2];
      const imageIds = [...content.matchAll(/<(?:[\w.-]+:)?blip\b([^>]*)\/?>/gi)]
        .map((match) => xlsxAttributes(match[1]).embed).filter(Boolean);
      if (!imageIds.length) continue;
      const from = content.match(/<(?:[\w.-]+:)?from\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?from>/i)?.[1] || '';
      const to = content.match(/<(?:[\w.-]+:)?to\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?to>/i)?.[1] || '';
      const fromColumn = Number(from.match(/<(?:[\w.-]+:)?col\b[^>]*>\s*(\d+)\s*<\/(?:[\w.-]+:)?col>/i)?.[1]);
      const fromRow = Number(from.match(/<(?:[\w.-]+:)?row\b[^>]*>\s*(\d+)\s*<\/(?:[\w.-]+:)?row>/i)?.[1]);
      const toColumn = Number(to.match(/<(?:[\w.-]+:)?col\b[^>]*>\s*(\d+)\s*<\/(?:[\w.-]+:)?col>/i)?.[1]);
      const toRow = Number(to.match(/<(?:[\w.-]+:)?row\b[^>]*>\s*(\d+)\s*<\/(?:[\w.-]+:)?row>/i)?.[1]);
      const exactCellAnchor = anchor[1].toLocaleLowerCase() === 'twocellanchor'
        && fromColumn === 3 && Number.isInteger(fromRow)
        && Number.isInteger(toColumn) && toColumn >= fromColumn && toColumn <= 4
        && Number.isInteger(toRow) && toRow >= fromRow && toRow <= fromRow + 1;
      for (const imageId of imageIds) {
        const imagePath = imageRelationships.get(imageId);
        const image = archive.get(imagePath);
        if (imagePath) referencedMedia.add(imagePath);
        if (!exactCellAnchor || !image) { unresolvedImageCount += 1; continue; }
        addImage(fromRow + 1, image);
      }
    }
    if (!drawingPath) unresolvedImageCount += 1;
  }

  const cellImagesPath = [...archive.keys()].find((name) => /^xl\/cellimages\.xml$/i.test(name));
  if (cellImagesPath) {
    const cellImagesXml = archive.get(cellImagesPath).toString('utf8');
    const cellImagesRelationships = xlsxRelationshipMap(
      archive.get(xlsxRelationshipPath(cellImagesPath))?.toString('utf8'), cellImagesPath
    );
    const cellImagePaths = [];
    for (const match of cellImagesXml.matchAll(/<(?:[\w.-]+:)?cellImage\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cellImage>/gi)) {
      const ids = [...match[1].matchAll(/<(?:[\w.-]+:)?blip\b([^>]*)\/?>/gi)]
        .map((entry) => xlsxAttributes(entry[1]).embed).filter(Boolean);
      const imagePath = ids.length === 1 ? cellImagesRelationships.get(ids[0]) : '';
      const image = archive.get(imagePath);
      if (imagePath) referencedMedia.add(imagePath);
      cellImagePaths.push(image ? imagePath : '');
    }

    const richDataPath = (name) => [...archive.keys()].find((path) => path.toLocaleLowerCase() === `xl/richdata/${name}`.toLocaleLowerCase());
    const richRelationsPath = richDataPath('richValueRel.xml');
    const richValuesPath = richDataPath('richValueData.xml');
    const metadataPath = [...archive.keys()].find((path) => path.toLocaleLowerCase() === 'xl/metadata.xml');
    const richRelationships = xlsxRelationshipMap(
      richRelationsPath ? archive.get(xlsxRelationshipPath(richRelationsPath))?.toString('utf8') : '',
      richRelationsPath || ''
    );
    const richRelationIds = [...(richRelationsPath ? archive.get(richRelationsPath).toString('utf8') : '')
      .matchAll(/<(?:[\w.-]+:)?rel\b([^>]*)\/?>/gi)]
      .map((match) => xlsxAttributes(match[1]).id);
    const richValueXml = richValuesPath ? archive.get(richValuesPath).toString('utf8') : '';
    const richValues = [...richValueXml.matchAll(/<(?:[\w.-]+:)?rv\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?rv>/gi)]
      .map((match) => {
        const values = [...match[2].matchAll(/<(?:[\w.-]+:)?v\b[^>]*>\s*(\d+)\s*<\/(?:[\w.-]+:)?v>/gi)]
          .map((entry) => Number(entry[1]));
        return values.length === 1 ? values[0] : null;
      });
    const metadataXml = metadataPath ? archive.get(metadataPath).toString('utf8') : '';
    const metadataTypes = [...metadataXml.matchAll(/<(?:[\w.-]+:)?metadataType\b([^>]*)\/?>/gi)]
      .map((match) => xlsxAttributes(match[1]).name || '');
    const futureMetadata = new Map();
    for (const match of metadataXml.matchAll(/<(?:[\w.-]+:)?futureMetadata\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?futureMetadata>/gi)) {
      const name = xlsxAttributes(match[1]).name || '';
      futureMetadata.set(name, [...match[2].matchAll(/<(?:[\w.-]+:)?bk\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?bk>/gi)]
        .map((entry) => entry[1]));
    }
    const cellMetadata = [...metadataXml.matchAll(/<(?:[\w.-]+:)?cellMetadata\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cellMetadata>/gi)]
      .flatMap((match) => [...match[1].matchAll(/<(?:[\w.-]+:)?bk\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?bk>/gi)]
        .map((entry) => entry[1]));
    const imageValueIndexByMetadata = (metadataIndex) => {
      const cellMetadataEntry = cellMetadata[metadataIndex - 1];
      if (!cellMetadataEntry) return null;
      for (const match of cellMetadataEntry.matchAll(/<(?:[\w.-]+:)?rc\b([^>]*)\/?>/gi)) {
        const attributes = xlsxAttributes(match[1]);
        const typeIndex = Number(attributes.t);
        const typeName = metadataTypes[typeIndex - 1];
        if (typeName !== 'XLRICHVALUE') continue;
        const richMetadata = futureMetadata.get(typeName)?.[Number(attributes.v)];
        const richValueReference = richMetadata?.match(/<(?:[\w.-]+:)?rvb\b([^>]*)\/?>/i);
        const richValueIndex = richValueReference
          ? Number(xlsxAttributes(richValueReference[1]).i) : Number.NaN;
        return Number.isInteger(richValueIndex) ? richValueIndex : null;
      }
      return null;
    };
    const inCellRows = new Set();
    for (const match of sheetXml.matchAll(/<(?:[\w.-]+:)?c\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?c>/gi)) {
      const attributes = xlsxAttributes(match[1]);
      if (!attributes.r || xlsxColumnIndex(attributes.r) !== 3 || !attributes.vm) continue;
      const rowNumber = Number(attributes.r.match(/\d+$/)?.[0]);
      const richValueIndex = imageValueIndexByMetadata(Number(attributes.vm));
      const relationIndex = richValueIndex === null ? null : richValues[richValueIndex];
      const relationId = relationIndex === null ? '' : richRelationIds[relationIndex];
      const imagePath = relationId ? richRelationships.get(relationId) : '';
      const image = archive.get(imagePath);
      if (!image) { unresolvedImageCount += 1; continue; }
      if (!cellImagePaths.includes(imagePath)) { unresolvedImageCount += 1; continue; }
      referencedMedia.add(imagePath);
      addImage(rowNumber, image);
      inCellRows.add(rowNumber);
    }
    const referencedCellImageCount = cellImagePaths.filter(Boolean).length;
    if (!inCellRows.size && referencedCellImageCount) unresolvedImageCount += referencedCellImageCount;
  }

  const mediaPaths = [...archive.keys()].filter((name) => /^xl\/media\/[^/]+$/i.test(name));
  for (const mediaPath of mediaPaths) if (!referencedMedia.has(mediaPath)) unresolvedImageCount += 1;
  return { rowImages, unresolvedImageCount };
}

function readXlsxPhotoRows(base64) {
  const archive = xlsxPhotoArchive(base64);
  const workbookXml = archive.get('xl/workbook.xml')?.toString('utf8') || '';
  const workbookRelationships = xlsxRelationshipMap(
    archive.get('xl/_rels/workbook.xml.rels')?.toString('utf8'), 'xl/workbook.xml'
  );
  const sheet = workbookXml.match(/<(?:[\w.-]+:)?sheet\b([^>]*)\/?>/i);
  const sheetRelationshipId = xlsxAttributes(sheet?.[1]).id;
  const sheetPath = workbookRelationships.get(sheetRelationshipId);
  const sheetXml = sheetPath ? archive.get(sheetPath)?.toString('utf8') || '' : '';
  if (!sheetPath || !sheetXml) throw Object.assign(new Error('تعذر العثور على ورقة Excel داخل الملف.'), { status: 400 });
  const sharedStringsXml = archive.get('xl/sharedStrings.xml')?.toString('utf8') || '';
  const sharedStrings = [...sharedStringsXml.matchAll(/<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si>/gi)]
    .map((match) => [...match[1].matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/gi)]
      .map((entry) => xmlText(entry[1])).join(''));
  const worksheetRows = new Map();
  for (const rowMatch of sheetXml.matchAll(/<(?:[\w.-]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?row>/gi)) {
    const rowNumber = Number(xlsxAttributes(rowMatch[1]).r);
    if (!Number.isInteger(rowNumber) || rowNumber < 1) continue;
    if (worksheetRows.has(rowNumber)) {
      throw Object.assign(new Error('يحتوي ملف Excel على رقم صف مكرر.'), { status: 400 });
    }
    const cells = new Map();
    for (const cellMatch of rowMatch[2].matchAll(/<(?:[\w.-]+:)?c\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?c>/gi)) {
      const attributes = xlsxAttributes(cellMatch[1]);
      const column = xlsxColumnIndex(attributes.r);
      if (!attributes.r || column < 0) continue;
      const type = attributes.t || '';
      const rawValue = type === 'inlineStr'
        ? [...cellMatch[2].matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/gi)]
          .map((entry) => xmlText(entry[1])).join('')
        : xmlText(cellMatch[2].match(/<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v>/i)?.[1] || '');
      if (column > 4) {
        if (String(rawValue || '').trim()) throw Object.assign(new Error('توجد بيانات خارج أعمدة قالب الصور.'), { status: 400 });
        continue;
      }
      const imagePlaceholder = column === 3 && type === 'e' && Boolean(attributes.vm);
      if (imagePlaceholder) continue;
      if (cells.has(column)) throw Object.assign(new Error('يحتوي ملف Excel على مرجع خلية مكرر.'), { status: 400 });
      cells.set(column, type === 's' ? sharedStrings[Number(rawValue)] || '' : rawValue);
    }
    worksheetRows.set(rowNumber, cells);
  }
  const headers = [...(worksheetRows.get(1) || new Map()).entries()]
    .sort(([left], [right]) => left - right).map(([, value]) => normalizeImportHeader(value));
  const expectedHeaders = ['influencerid', 'mainusername', 'influencername', 'imagefilename', 'optionalnotes'];
  const legacyHeaders = ['influencerid', 'mainusername', 'influencername', 'influencerimage', 'optionalnotes'];
  if (headers.length !== 5 || (headers.join('|') !== expectedHeaders.join('|') && headers.join('|') !== legacyHeaders.join('|'))) {
    throw Object.assign(new Error('يجب أن يحتوي ملف Excel على الأعمدة Influencer ID وMain Username وInfluencer Name وImage File Name وOptional Notes بهذا الترتيب.'), { status: 400 });
  }
  const images = xlsxImageAttributions(archive, sheetPath);
  const rows = new Map([...worksheetRows].filter(([rowNumber]) => rowNumber > 1)
    .map(([rowNumber, cells]) => [rowNumber, {
      influencerId: String(cells.get(0) || '').trim(),
      username: String(cells.get(1) || '').trim(),
      name: String(cells.get(2) || '').trim(),
      imageFileName: String(cells.get(3) || '').trim(),
      notes: String(cells.get(4) || '').trim()
    }]));
  for (const rowNumber of images.rowImages.keys()) {
    if (rowNumber > 1 && !rows.has(rowNumber)) {
      rows.set(rowNumber, { influencerId: '', username: '', name: '', imageFileName: '', notes: '', images: images.rowImages.get(rowNumber) || [] });
    }
  }
  const items = [...rows.entries()].sort(([left], [right]) => left - right)
    .filter(([rowNumber, row]) => row.influencerId || row.username || row.name || row.imageFileName || images.rowImages.has(rowNumber))
    .map(([rowNumber, row]) => ({
      sourceRow: rowNumber,
      ...row,
      imageFileName: String(row.imageFileName || '').trim(),
      images: images.rowImages.get(rowNumber) || []
    }));
  if (!items.length) throw Object.assign(new Error('يجب أن يحتوي الملف على صف بيانات واحد على الأقل.'), { status: 400 });
  if (items.length > 1000) throw Object.assign(new Error('الحد الأقصى لمعاينة الدفعة 1000 صف.'), { status: 400 });
  return { items, unresolvedImageCount: images.unresolvedImageCount };
}

function readXlsxRows(base64) {
  return readXlsxWorksheet(base64).rows;
}

function detectCsvDelimiter(content) {
  let commas = 0;
  let semicolons = 0;
  let tabs = 0;
  let quoted = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character === '"') {
      if (quoted && content[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (!quoted && (character === '\n' || character === '\r')) {
      if (commas || semicolons || tabs) break;
    } else if (!quoted && character === ',') commas += 1;
    else if (!quoted && character === ';') semicolons += 1;
    else if (!quoted && character === '\t') tabs += 1;
  }
  return tabs > Math.max(commas, semicolons) ? '\t' : semicolons > commas ? ';' : ',';
}

function parseCsvRows(content, delimiter = detectCsvDelimiter(content)) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let quoteClosed = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (quoted) {
      if (character === '"') {
        if (content[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
          quoteClosed = true;
        }
      } else {
        cell += character;
      }
      continue;
    }
    if (character === delimiter) {
      row.push(cell);
      cell = '';
      quoteClosed = false;
    } else if (character === '\n' || character === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      quoteClosed = false;
      if (character === '\r' && content[index + 1] === '\n') index += 1;
    } else if (character === '"' && cell === '' && !quoteClosed) {
      quoted = true;
    } else if (character === '"') {
      throw Object.assign(new Error('تنسيق ملف CSV غير صالح.'), { status: 400 });
    } else if (quoteClosed && !/\s/.test(character)) {
      throw Object.assign(new Error('تنسيق ملف CSV غير صالح.'), { status: 400 });
    } else if (!quoteClosed || !/\s/.test(character)) {
      cell += character;
    }
  }
  if (quoted) throw Object.assign(new Error('تنسيق ملف CSV غير صالح.'), { status: 400 });
  if (cell || row.length || quoteClosed) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function readXlsxImportRows(base64) {
  const worksheet = readXlsxWorksheet(base64);
  const headers = worksheet.rows[0].map((header) => String(header || '').trim());
  const nonEmptyHeaders = headers.filter(Boolean);
  if (new Set(nonEmptyHeaders).size !== nonEmptyHeaders.length) {
    throw Object.assign(new Error('يحتوي ملف Excel على أسماء أعمدة مكررة.'), { status: 400 });
  }
  return worksheet.rows.slice(1).map((values, index) => {
    const row = Object.fromEntries(headers
      .map((header, column) => [header, values[column] || '']).filter(([header]) => header));
    Object.defineProperty(row, xlsxSourceRowNumber, { value: worksheet.rowNumbers[index + 1] });
    return row;
  });
}

function importIssueRow(input, index) {
  return input?.[xlsxSourceRowNumber] || index + 1;
}

function normalizeImportHeader(value) {
  return String(value || '').trim().toLocaleLowerCase()
    .normalize('NFKD').replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeImportCellValue(value) {
  return typeof value === 'string'
    ? value.replace(/[\u00a0\u200b\u202f\u2060\ufeff]/gu, '').trim()
    : value;
}

const offerImportHeaderAliases = {
  id: ['id', 'influencerid', 'recordid', 'معرفالمؤثر', 'المعرف', 'معرف', 'معرفالسجل'],
  mainUsername: ['mainusername', 'primaryusername', 'اسمالمستخدمالرئيسي'],
  instagramUsername: ['usernamei', 'userinstagram', 'usernameinstagram', 'instagramusername', 'instagramusernamei'],
  tiktokUsername: ['usernamet', 'usertiktok', 'usernametiktok', 'tiktokusername', 'tiktokusename'],
  snapchatUsername: ['usernames', 'usernamesnapchat', 'snapchatusername', 'snapchat'],
  username: ['username', 'user', 'handle', 'userhandle', 'mainusername', 'usernamei', 'usernamet',
    'usernames', 'usernamehandle', 'account', 'accountname', 'socialaccount', 'instagram', 'tiktok',
    'snapchat', 'اسمالمستخدم', 'اسمالحساب', 'الحساب', 'حساب', 'اليوزر', 'اليوزرنيم', 'يوزر'],
  platform: ['platform', 'socialplatform', 'المنصة', 'منصة', 'التطبيق'],
  appointment: ['appointment', 'appointmentdatetime', 'visitdatetime', 'scheduledatetime', 'المعاد', 'موعدالزيارة', 'تاريخووقتالموعد'],
  visitDate: ['تاريخالزيارة', 'visitdate', 'date'],
  visitTime: ['الموعد', 'starttime', 'visittime', 'time', 'الوقت'],
  visitEndTime: ['وقتالنهاية', 'endtime', 'visitendtime'],
  placeName: ['المكان', 'placename', 'locationname', 'اسمالمكان'],
  contactPhone: ['رقمالتواصل', 'contactphone', 'couriercontact'],
  mapUrl: ['اللوكيشن', 'mapurl', 'location', 'مكانالخريطة'],
  address: ['العنوان', 'address', 'deliveryaddress'],
  nationalAddress: ['العنوانالوطني', 'nationaladdress'],
  street: ['الشارع', 'street', 'district'],
  city: ['المدينة', 'city'],
  gift: ['الهدية', 'gift', 'giftdetails']
};
const offerImportKnownHeaders = new Set(
  Object.values(offerImportHeaderAliases).flat().map(normalizeImportHeader)
);
const offerImportUsernameHeaders = new Set(
  offerImportHeaderAliases.username.map(normalizeImportHeader)
);
const offerSheetTemplateUsernames = new Set([
  'example_username', 'exampleusername', 'your_username', 'yourusername',
  'sample_username', 'sampleusername', 'username_here', 'usernamehere',
  'enter_username', 'enterusername', 'test_username', 'testusername'
]);

function isOfferSheetTemplateUsername(value) {
  const raw = offerSheetCell(value);
  return /^example/i.test(raw) || offerSheetTemplateUsernames.has(normalizedImportUsername(raw));
}

function hasOfferSheetDetails(details) {
  return Object.values(details).some((value) => String(value ?? '').trim());
}

function offerSheetCell(value) {
  const text = String(value ?? '').replace(/[\u00a0\u200b\u202f\u2060\ufeff]/gu, '').trim();
  return ['-', '–', '—'].includes(text) ? '' : text;
}

function isOfferSheetUsernameCandidate(value) {
  const candidate = offerSheetCell(value);
  if (!candidate || isOfferSheetTemplateUsername(candidate)
    || offerImportKnownHeaders.has(normalizeImportHeader(candidate))) return false;
  const isProfileUrl = /^(?:https?:\/\/)?(?:www\.)?(?:instagram\.com|tiktok\.com|snapchat\.com)\//i.test(candidate);
  return isProfileUrl
    ? Boolean(normalizedImportUsername(candidate)) && !/\s/u.test(candidate)
    : /^@?[\p{L}\p{N}._-]{1,64}$/u.test(candidate);
}

function offerSheetUsernameFromRow(values, headers, usernameIndexes) {
  const primaryIndex = usernameIndexes[0];
  const primaryUsername = offerSheetCell(values[primaryIndex]);
  if (primaryUsername) return { username: primaryUsername, recovered: false };

  for (const index of usernameIndexes.slice(1)) {
    const candidate = offerSheetCell(values[index]);
    if (isOfferSheetUsernameCandidate(candidate)) return { username: candidate, recovered: true };
  }
  for (let index = 0; index < Math.min(headers.length, values.length); index += 1) {
    if (offerImportKnownHeaders.has(normalizeImportHeader(headers[index]))) continue;
    const candidate = offerSheetCell(values[index]);
    if (isOfferSheetUsernameCandidate(candidate)) return { username: candidate, recovered: true };
  }
  return { username: '', recovered: false };
}

function offerSheetProfiles(record, indexedProfiles = []) {
  const profiles = [];
  const seen = new Set();
  const add = (value, platform, source) => {
    const username = normalizedImportUsername(value);
    if (!username) return;
    const key = `${platform}\0${username}`;
    if (seen.has(key)) return;
    seen.add(key);
    profiles.push({ username, platform, source });
  };
  for (const field of influencerImportAccountFields) {
    add(record[field.username], field.platform, 'canonical');
    if (!indexedProfiles.length) {
      for (const alias of field.aliases) add(record[alias], field.platform, 'legacy');
    }
  }
  for (const profile of indexedProfiles) add(profile.normalizedUsername, profile.platform, 'indexed');
  add(record.Main_Username, 'اليوزر الرئيسي', 'main');
  return profiles;
}

function catalogUsernameCandidates(byUsername, username, platform = '') {
  const allCandidates = [...(byUsername.get(username)?.values() || [])];
  const candidatesForSource = (sources) => allCandidates.map((candidate) => ({
    ...candidate,
    profiles: candidate.profiles.filter((profile) =>
      sources.includes(profile.source)
      && profile.platform !== 'اليوزر الرئيسي'
      && (!platform || profile.platform === platform))
  })).filter((candidate) => candidate.profiles.length);
  const structuredCandidates = candidatesForSource(['canonical', 'indexed']);
  if (structuredCandidates.length) return structuredCandidates;
  const legacyCandidates = candidatesForSource(['legacy']);
  if (legacyCandidates.length) return legacyCandidates;
  if (platform) return [];
  return allCandidates.map((candidate) => ({
    ...candidate,
    profiles: candidate.profiles.filter((profile) => profile.source === 'main')
  })).filter((candidate) => candidate.profiles.length);
}

function catalogImportInfluencers() {
  const rows = database.prepare('SELECT id, record_json FROM influencers').all();
  const profilesByInfluencer = new Map();
  for (const profile of database.prepare(`SELECT influencer_id AS influencerId, platform,
    normalized_username AS normalizedUsername FROM influencer_accounts`).all()) {
    const profiles = profilesByInfluencer.get(profile.influencerId) || [];
    profiles.push(profile);
    profilesByInfluencer.set(profile.influencerId, profiles);
  }
  return rows.map((row) => {
    const record = JSON.parse(row.record_json);
    return {
      id: row.id,
      record,
      profiles: offerSheetProfiles(record, profilesByInfluencer.get(row.id) || [])
    };
  });
}

function importColumnIndexes(headerRow) {
  const normalized = headerRow.map(normalizeImportHeader);
  const indexes = Object.fromEntries(Object.entries(offerImportHeaderAliases).map(([key, aliases]) => [
    key, normalized.findIndex((header) => aliases.includes(header))
  ]));
  indexes.usernameIndexes = normalized
    .map((header, index) => offerImportUsernameHeaders.has(header) ? index : -1)
    .filter((index) => index >= 0);
  return indexes;
}

function parseCatalogAppointment(value) {
  const input = String(value ?? '').trim();
  const serial = input.match(/^(\d{1,5})\.(\d+)$/);
  if (serial) {
    const visitDate = parseImportDate(serial[1]);
    const startTime = parseImportTime(`0.${serial[2]}`);
    return { visitDate, startTime, valid: Boolean(visitDate && startTime) };
  }
  const match = input.match(/^(.+?)[ T]+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)$/i);
  if (!match) return { visitDate: '', startTime: '', valid: false };
  const visitDate = parseImportDate(match[1].trim());
  const startTime = parseImportTime(match[2].trim());
  return { visitDate, startTime, valid: Boolean(visitDate && startTime) };
}

function catalogImportDetails(valueAt) {
  const rawAppointment = valueAt('appointment');
  const appointment = rawAppointment ? parseCatalogAppointment(rawAppointment) : null;
  const rawVisitDate = valueAt('visitDate');
  const rawStartTime = valueAt('visitTime');
  const rawEndTime = valueAt('visitEndTime');
  const visitDateInput = rawVisitDate || appointment?.visitDate || '';
  const startTimeInput = rawStartTime || appointment?.startTime || '';
  const visitDate = visitDateInput ? parseImportDate(visitDateInput) : '';
  const startTime = startTimeInput ? parseImportTime(startTimeInput) : '';
  const endTime = rawEndTime ? parseImportTime(rawEndTime) : '';
  let error = '';
  if (rawAppointment && !appointment.valid) error = 'صيغة المعاد غير صالحة؛ أدخل التاريخ والوقت معًا.';
  else if (rawVisitDate && !parseImportDate(rawVisitDate)) error = 'تاريخ الزيارة غير صالح.';
  else if (rawStartTime && !parseImportTime(rawStartTime)) error = 'وقت الزيارة غير صالح.';
  else if (rawEndTime && !endTime) error = 'وقت النهاية غير صالح.';
  else if (Boolean(visitDate) !== Boolean(startTime) || (endTime && !startTime)) {
    error = 'أدخل التاريخ ووقت البداية معًا، أو اتركهما فارغين لإكمالهما لاحقًا.';
  } else if (endTime && endTime <= startTime) error = 'يجب أن يكون وقت النهاية بعد وقت البداية.';
  return {
    error,
    details: {
      visitDate,
      startTime,
      endTime,
      placeName: valueAt('placeName'),
      contactPhone: valueAt('contactPhone'),
      mapUrl: valueAt('mapUrl'),
      nationalAddress: valueAt('address') || valueAt('nationalAddress'),
      street: valueAt('street'),
      city: valueAt('city'),
      gift: valueAt('gift')
    }
  };
}

function readUsernameSheetRowsLegacy(fileName, fileBase64) {
  const extension = String(fileName || '').toLocaleLowerCase().split('.').pop();
  if (!['xlsx', 'csv'].includes(extension)) {
    throw Object.assign(new Error('صيغة الملف غير مدعومة؛ ارفع ملف Excel أو CSV.'), { status: 400 });
  }
  if (typeof fileBase64 !== 'string' || !fileBase64 || fileBase64.length > 4_500_000
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(fileBase64)) {
    throw Object.assign(new Error('ملف اليوزرات فارغ أو يتجاوز الحجم المسموح.'), { status: 400 });
  }
  const bytes = Buffer.from(fileBase64, 'base64');
  if (!bytes.length) throw Object.assign(new Error('ملف اليوزرات فارغ.'), { status: 400 });
  if (bytes.length > 3 * 1024 * 1024) {
    throw Object.assign(new Error('الحد الأقصى لحجم ملف اليوزرات هو 3 ميجابايت.'), { status: 400 });
  }
  let rows;
  if (extension === 'xlsx') {
    try { rows = readXlsxRows(fileBase64); }
    catch (error) {
      if (error.status === 400 && error.message === 'يجب أن يحتوي الملف على صف عناوين وصف مؤثر واحد على الأقل.') {
        throw Object.assign(new Error('ملف اليوزرات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
      }
      throw error;
    }
  } else {
    let csv;
    try { csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw Object.assign(new Error('تعذر قراءة CSV؛ احفظ الملف بترميز UTF-8.'), { status: 400 }); }
    rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
  }
  rows = rows.filter((row) => row.some((value) => String(value ?? '').trim()));
  if (!rows.length) throw Object.assign(new Error('ملف اليوزرات فارغ.'), { status: 400 });
  const headers = rows[0];
  const normalizedHeaders = headers.map(normalizeImportHeader);
  const recognizedHeaders = new Set(Object.values(offerImportHeaderAliases).flat().map(normalizeImportHeader));
  const hasHeader = normalizedHeaders.some((header) => recognizedHeaders.has(header)
    || ['usernamei', 'usernamet', 'usernames', 'instagram', 'tiktok', 'snapchat'].includes(header));
  let indexes = null;
  if (hasHeader) {
    indexes = {};
    for (const [field, aliases] of Object.entries(offerImportHeaderAliases)) {
      const aliasSet = new Set(aliases.map(normalizeImportHeader));
      const matches = normalizedHeaders.map((header, index) => aliasSet.has(header) ? index : -1)
        .filter((index) => index >= 0);
      if (matches.length > 1 && field !== 'username') {
        throw Object.assign(new Error('يحتوي الملف على أعمدة متكررة.'), { status: 400 });
      }
      indexes[field] = matches[0] ?? -1;
      if (field === 'username') indexes.usernameIndexes = matches;
    }
    if (indexes.username < 0) {
      throw Object.assign(new Error('يجب أن يحتوي الملف على عمود Username أو اليوزر.'), { status: 400 });
    }
    rows.shift();
  } else if (rows.some((row) => row.slice(1).some((value) => String(value ?? '').trim()))) {
    throw Object.assign(new Error('أضف صف عناوين يتضمن Username قبل الأعمدة الإضافية.'), { status: 400 });
  }
  const sheetRows = rows.map((row, index) => {
    const valueAt = (key) => indexes && indexes[key] >= 0
      ? offerSheetCell(row[indexes[key]])
      : '';
    const parsed = catalogImportDetails(valueAt);
    const selectedUsername = indexes
      ? offerSheetUsernameFromRow(row, headers, indexes.usernameIndexes)
      : { username: offerSheetCell(row[0]), recovered: false };
    return {
      username: selectedUsername.username,
      usernameRecovered: selectedUsername.recovered,
      platform: valueAt('platform'),
      details: parsed.details,
      detailsError: parsed.error,
      rowNumber: index + (indexes ? 2 : 1)
    };
  }).filter((row) => {
    if (isOfferSheetTemplateUsername(row.username) && !hasOfferSheetDetails(row.details)
      && !row.detailsError) return false;
    return row.username || hasOfferSheetDetails(row.details) || row.detailsError;
  });
  if (!sheetRows.length) throw Object.assign(new Error('ملف اليوزرات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
  if (sheetRows.length > 5000) {
    throw Object.assign(new Error('الحد الأقصى لملف اليوزرات هو 5000 صف.'), { status: 400 });
  }
  return sheetRows;
}

const offerSheetIdentityKinds = [
  ['main', new Set(offerImportHeaderAliases.mainUsername.map(normalizeImportHeader))],
  ['Instagram', new Set([...offerImportHeaderAliases.instagramUsername, 'instagram'].map(normalizeImportHeader))],
  ['TikTok', new Set([...offerImportHeaderAliases.tiktokUsername, 'tiktok'].map(normalizeImportHeader))],
  ['Snapchat', new Set([...offerImportHeaderAliases.snapchatUsername, 'snapchat'].map(normalizeImportHeader))]
];
const offerSheetUsernameHeaders = new Set([
  ...offerImportHeaderAliases.username,
  ...offerImportHeaderAliases.mainUsername,
  ...offerImportHeaderAliases.instagramUsername,
  ...offerImportHeaderAliases.tiktokUsername,
  ...offerImportHeaderAliases.snapchatUsername
].map(normalizeImportHeader));
const offerSheetHeaderNames = new Set([
  ...offerSheetUsernameHeaders,
  ...offerImportHeaderAliases.id
].map(normalizeImportHeader));

function excelColumnLabel(index) {
  let number = index + 1;
  let label = '';
  while (number > 0) {
    number -= 1;
    label = String.fromCharCode(65 + (number % 26)) + label;
    number = Math.floor(number / 26);
  }
  return label;
}

function usernameKindForHeader(header) {
  const normalized = normalizeImportHeader(header);
  return offerSheetIdentityKinds.find(([, aliases]) => aliases.has(normalized))?.[0] || '';
}

function readUsernameSheetRows(fileName, fileBase64) {
  const extension = String(fileName || '').toLocaleLowerCase().split('.').pop();
  if (!['xlsx', 'csv'].includes(extension)) {
    throw Object.assign(new Error('صيغة الملف غير مدعومة؛ ارفع ملف Excel أو CSV.'), { status: 400 });
  }
  if (typeof fileBase64 !== 'string' || !fileBase64 || fileBase64.length > 4_500_000
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(fileBase64)) {
    throw Object.assign(new Error('ملف اليوزرات فارغ أو يتجاوز الحجم المسموح.'), { status: 400 });
  }
  const bytes = Buffer.from(fileBase64, 'base64');
  if (!bytes.length) throw Object.assign(new Error('ملف اليوزرات فارغ.'), { status: 400 });
  if (bytes.length > 3 * 1024 * 1024) {
    throw Object.assign(new Error('الحد الأقصى لحجم ملف اليوزرات هو 3 ميجابايت.'), { status: 400 });
  }
  let rows;
  let rowNumbers;
  if (extension === 'xlsx') {
    try {
      const worksheet = readXlsxWorksheet(fileBase64, { firstNonEmpty: true });
      rows = worksheet.rows;
      rowNumbers = worksheet.rowNumbers;
    } catch (error) {
      if (error.status === 400 && error.message === 'يجب أن يحتوي الملف على صف عناوين وصف مؤثر واحد على الأقل.') {
        throw Object.assign(new Error('ملف اليوزرات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
      }
      throw error;
    }
  } else {
    let csv;
    try { csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw Object.assign(new Error('تعذر قراءة CSV؛ احفظ الملف بترميز UTF-8.'), { status: 400 }); }
    rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
    rowNumbers = rows.map((_, index) => index + 1);
  }
  const meaningfulRows = rows.map((values, index) => ({
    values, rowNumber: rowNumbers[index] || index + 1
  })).filter(({ values }) => values.some((value) => String(value ?? '').trim()));
  if (!meaningfulRows.length) throw Object.assign(new Error('ملف اليوزرات فارغ.'), { status: 400 });

  let headerRowIndex = -1;
  for (let index = 0; index < Math.min(meaningfulRows.length, 20); index += 1) {
    if (meaningfulRows[index].values.some((value) =>
      offerSheetHeaderNames.has(normalizeImportHeader(value)))) {
      headerRowIndex = index;
      break;
    }
  }
  const hasHeader = headerRowIndex >= 0;
  const headers = hasHeader ? meaningfulRows[headerRowIndex].values : [];
  const normalizedHeaders = headers.map(normalizeImportHeader);
  const indexes = Object.fromEntries(Object.entries(offerImportHeaderAliases).map(([field, aliases]) => [
    field, normalizedHeaders.findIndex((header) =>
      aliases.some((alias) => normalizeImportHeader(alias) === header))
  ]));
  const usernameIndexes = hasHeader
    ? normalizedHeaders.map((header, index) => offerSheetUsernameHeaders.has(header) ? index : -1)
      .filter((index) => index >= 0)
    : [];
  let usernameColumnIndex = usernameIndexes[0] ?? -1;
  if (usernameColumnIndex < 0) {
    const columnCount = Math.max(...meaningfulRows.map(({ values }) => values.length));
    const scores = Array.from({ length: columnCount }, (_, column) => meaningfulRows
      .filter(({ values }) => isOfferSheetUsernameCandidate(values[column])).length);
    usernameColumnIndex = scores.indexOf(Math.max(...scores));
    if (usernameColumnIndex < 0 || !scores[usernameColumnIndex]) {
      const firstRow = meaningfulRows.find(({ values }) =>
        values.some((value) => String(value ?? '').trim()))?.values || [];
      usernameColumnIndex = firstRow.findIndex((value) => String(value ?? '').trim());
    }
  }
  const ignoredColumns = hasHeader
    ? headers.map((header, index) => ({
      header: offerSheetCell(header),
      recognized: Object.values(offerImportHeaderAliases).some((aliases) =>
        aliases.some((alias) => normalizeImportHeader(alias) === normalizedHeaders[index]))
    })).filter((column) => column.header && !column.recognized).map((column) => column.header)
    : [];
  const sourceRows = meaningfulRows.slice(hasHeader ? headerRowIndex + 1 : 0);
  const sheetRows = sourceRows.map(({ values, rowNumber }) => {
    const valueAt = (key) => indexes[key] < 0 ? '' : offerSheetCell(values[indexes[key]]);
    const parsed = catalogImportDetails(valueAt);
    const identityValues = [];
    if (hasHeader) {
      for (const index of usernameIndexes) {
        const username = offerSheetCell(values[index]);
        if (!username) continue;
        const kind = usernameKindForHeader(headers[index]);
        identityValues.push({
          username, kind, columnIndex: index,
          platform: kind === 'main' ? '' : kind || normalizeImportPlatform(valueAt('platform'))
        });
      }
    } else {
      const username = offerSheetCell(values[usernameColumnIndex]);
      if (username) identityValues.push({ username, kind: '', platform: '' });
    }
    const username = identityValues[0]?.username || '';
    if (isOfferSheetTemplateUsername(username)) return null;
    return {
      sourceId: valueAt('id'),
      username,
      originalUsername: username,
      identityValues,
      usernameRecovered: identityValues.length > 1
        || Boolean(identityValues[0] && identityValues[0].columnIndex !== usernameColumnIndex),
      platform: valueAt('platform'),
      details: parsed.details,
      detailsError: parsed.error,
      rowNumber
    };
  }).filter((row) => row && (row.username || row.sourceId
    || hasOfferSheetDetails(row.details) || row.detailsError));
  if (!sheetRows.length) throw Object.assign(new Error('ملف اليوزرات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
  if (sheetRows.length > 5000) {
    throw Object.assign(new Error('الحد الأقصى لملف اليوزرات هو 5000 صف.'), { status: 400 });
  }
  return {
    rows: sheetRows,
    usernameColumn: excelColumnLabel(usernameColumnIndex),
    ignoredColumns
  };
}

function readPublicVisitScheduleSheetLegacy(fileName, fileBase64) {
  const extension = String(fileName || '').toLocaleLowerCase().split('.').pop();
  if (!['xlsx', 'csv'].includes(extension)) {
    throw Object.assign(new Error('صيغة الملف غير مدعومة؛ ارفع ملف Excel أو CSV.'), { status: 400 });
  }
  if (typeof fileBase64 !== 'string' || !fileBase64 || fileBase64.length > 4_500_000
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(fileBase64)) {
    throw Object.assign(new Error('ملف الزيارات فارغ أو يتجاوز الحجم المسموح.'), { status: 400 });
  }
  const bytes = Buffer.from(fileBase64, 'base64');
  if (!bytes.length) throw Object.assign(new Error('ملف الزيارات فارغ.'), { status: 400 });
  if (bytes.length > 3 * 1024 * 1024) throw Object.assign(new Error('الحد الأقصى لحجم الملف هو 3 ميجابايت.'), { status: 400 });
  let rows;
  if (extension === 'xlsx') {
    try { rows = readXlsxRows(fileBase64); }
    catch (error) {
      if (error.status === 400 && error.message === 'يجب أن يحتوي الملف على صف عناوين وصف مؤثر واحد على الأقل.') {
        throw Object.assign(new Error('ملف الزيارات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
      }
      throw error;
    }
  } else {
    let csv;
    try { csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw Object.assign(new Error('تعذر قراءة CSV؛ احفظ الملف بترميز UTF-8.'), { status: 400 }); }
    rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
  }
  rows = rows.filter((row) => row.some((value) => String(value ?? '').trim()));
  if (!rows.length) throw Object.assign(new Error('ملف الزيارات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
  const aliases = {
    username: new Set(['username', 'user', 'handle', 'mainusername', 'اسمالمستخدم', 'اليوزر', 'يوزر', 'اسمحساب'].map(normalizeImportHeader)),
    date: new Set(['date', 'visitdate', 'تاريخالزيارة', 'التاريخ'].map(normalizeImportHeader)),
    time: new Set(['time', 'visittime', 'appointmenttime', 'وقت', 'الموعد', 'وقت الزيارة'].map(normalizeImportHeader)),
    endTime: new Set(['endtime', 'visitendtime', 'نهايةالوقت', 'وقتالنهاية'].map(normalizeImportHeader))
  };
  const headers = rows[0].map((value) => normalizeImportHeader(value));
  const columns = {};
  for (const [field, values] of Object.entries(aliases)) {
    const matches = headers.map((header, index) => values.has(header) ? index : -1).filter((index) => index >= 0);
    if (matches.length > 1) throw Object.assign(new Error('يحتوي الملف على أعمدة مكررة.'), { status: 400 });
    columns[field] = matches[0] ?? -1;
  }
  if (columns.username < 0) throw Object.assign(new Error('يجب أن يحتوي الملف على عمود Username أو اليوزر.'), { status: 400 });
  const allowedIndexes = new Set(Object.values(columns).filter((index) => index >= 0));
  if (headers.some((header, index) => header && !allowedIndexes.has(index))) {
    throw Object.assign(new Error('يحتوي الملف على عمود غير معروف؛ استخدم قالب جدول الزيارات.'), { status: 400 });
  }
  const dataRows = rows.slice(1).map((values, index) => ({
    rowNumber: index + 2,
    username: String(values[columns.username] ?? '').trim(),
    rawDate: columns.date < 0 ? '' : values[columns.date],
    rawTime: columns.time < 0 ? '' : values[columns.time],
    rawEndTime: columns.endTime < 0 ? '' : values[columns.endTime]
  })).filter((row) => row.username || row.rawDate || row.rawTime || row.rawEndTime);
  if (!dataRows.length) throw Object.assign(new Error('ملف الزيارات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
  if (dataRows.length > 5000) throw Object.assign(new Error('الحد الأقصى لملف الزيارات هو 5000 صف.'), { status: 400 });
  return dataRows.map((row) => {
    const rawDate = String(row.rawDate ?? '').trim();
    const rawTime = String(row.rawTime ?? '').trim();
    const rawEndTime = String(row.rawEndTime ?? '').trim();
    const date = rawDate ? parseImportDate(rawDate) : '';
    const startTime = rawTime ? parseImportTime(rawTime) : '';
    const endTime = rawEndTime ? parseImportTime(rawEndTime) : '';
    let error = '';
    if (!row.username) error = 'أدخل يوزر المؤثر.';
    else if (rawDate && !date) error = 'تاريخ الزيارة غير صالح.';
    else if (rawTime && !startTime) error = 'وقت الزيارة غير صالح.';
    else if (rawEndTime && !endTime) error = 'وقت النهاية غير صالح.';
    else if (Boolean(date) !== Boolean(startTime) || (endTime && !startTime)) error = 'أدخل التاريخ ووقت البداية معًا، أو اتركهما فارغين لإكمالهما لاحقًا.';
    else if (endTime && endTime <= startTime) error = 'يجب أن يكون وقت النهاية بعد وقت البداية.';
    return { ...row, date: date || '', startTime: startTime || '', endTime: endTime || '', error };
  });
}

function readPublicVisitScheduleSheet(fileName, fileBase64) {
  let parsed;
  try { parsed = readUsernameSheetRows(fileName, fileBase64); }
  catch (error) {
    if (error.status === 400 && /ملف اليوزرات فارغ/.test(error.message)) {
      throw Object.assign(new Error('ملف الزيارات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
    }
    throw error;
  }
  return {
    rows: parsed.rows.map((row) => ({
      ...row,
      date: row.details.visitDate,
      startTime: row.details.startTime,
      endTime: row.details.endTime,
      error: row.detailsError || (!row.username ? 'أدخل يوزر المؤثر.' : '')
    })),
    usernameColumn: parsed.usernameColumn,
    ignoredColumns: parsed.ignoredColumns
  };
}

function normalizeImportPlatform(value) {
  const normalized = String(value || '').trim().toLocaleLowerCase();
  if (['instagram', 'ig', 'انستجرام', 'انستغرام', 'إنستجرام', 'إنستغرام'].includes(normalized)) return 'Instagram';
  if (['tiktok', 'tik tok', 'تيك توك', 'تيكتوك'].includes(normalized)) return 'TikTok';
  if (['snapchat', 'snap', 'سناب', 'سناب شات'].includes(normalized)) return 'Snapchat';
  return '';
}

function normalizedImportUsername(value) {
  const source = String(value || '').normalize('NFKC').replace(/\p{Cf}/gu, '').trim();
  if (!source) return '';
  let handle = source;
  const isProfileUrl = /^(?:https?:\/\/|(?:www\.)?(?:instagram\.com|tiktok\.com|snapchat\.com)(?:\/|$))/i.test(source);
  if (isProfileUrl) {
    try {
      const url = new URL(/^https?:\/\//i.test(source) ? source : `https://${source}`);
      const host = url.hostname.replace(/^www\./i, '').toLocaleLowerCase('en-US');
      const parts = url.pathname.split('/').filter(Boolean).map((part) => {
        try { return decodeURIComponent(part); }
        catch { return part; }
      });
      if (host === 'instagram.com') handle = parts[0] || '';
      else if (host === 'tiktok.com') handle = parts.find((part) => part.startsWith('@')) || parts[0] || '';
      else if (host === 'snapchat.com') {
        const addIndex = parts.findIndex((part) => part.toLocaleLowerCase('en-US') === 'add');
        handle = parts[addIndex + 1] || parts[0] || '';
      } else handle = parts[0] || '';
    } catch {
      return '';
    }
  }
  return handle.normalize('NFKC').replace(/[\p{Cf}\s@]+/gu, '').toLocaleLowerCase('en-US');
}

function normalizePlatformUsernameFields(record) {
  for (const field of influencerImportAccountFields) {
    for (const key of [field.username, ...field.aliases]) {
      if (!Object.hasOwn(record, key) || String(record[key] ?? '').trim() === '') continue;
      const username = normalizedImportUsername(record[key]);
      if (!username) throw Object.assign(new Error('invalid-username'), { status: 400 });
      record[key] = username;
    }
  }
  return record;
}

function normalizedPhotoIdentityText(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

const influencerImportAccountFields = [
  { platform: 'Instagram', username: 'Username I', aliases: ['Instagram_Username', 'Instagram', 'Username Instagram', 'Instagram Username', 'Instagram Username I'], followers: 'Followers Count I' },
  { platform: 'TikTok', username: 'Username T', aliases: ['TikTok_Username', 'TikTok', 'Username Tiktok', 'Username TikTok', 'TikTok Username', 'Tiktok Username'], followers: 'Followers Count T' },
  { platform: 'Snapchat', username: 'Username', aliases: ['Username S', 'Snapchat_Username', 'Snapchat', 'Username Snapchat', 'Snapchat Username'], followers: 'Followers Count S' }
];
const influencerImportHeaders = {
  Name: ['name', 'influencername', 'creatorname', 'الاسم', 'اسمالمؤثر', 'اسمالمعلن'],
  Main_Username: ['mainusername', 'primaryusername', 'اسمالمستخدمالرئيسي'],
  id: ['id', 'influencerid', 'recordid', 'معرفالمؤثر', 'المعرف', 'معرف', 'معرفالسجل'],
  'Best Platform': ['bestplatform', 'primaryplatform', 'افضلالمنصات', 'افضلالمنصة', 'المنصةالافضل'],
  'Country Code': ['countrycode', 'dialcode', 'رمزالدولة', 'رمزالاتصال', 'مفتاحالدولة'],
  Number: ['number', 'phone', 'phonenumber', 'mobilenumber', 'رقمالهاتف', 'رقمالجوال', 'الهاتف', 'الجوال'],
  Full_Mobile_Number: ['fullmobilenumber', 'fullphone', 'رقمالجوالالكامل', 'الهاتفالكامل', 'الرقمبالرمزالدولي'],
  Country: ['country', 'الدولة'],
  Area: ['area', 'المنطقة'],
  City: ['city', 'المدينة'],
  Gender: ['gender', 'الجنس', 'نوعالمؤثر'],
  'Username I': ['usernamei', 'instagramusername', 'instagramusernamei', 'usernameinstagram', 'usernameinstagrami', 'انستجرام', 'انستغرام', 'اسمانستجرام', 'اسمانستغرام', 'اسمالحسابانستجرام', 'اسمالحسابانستغرام'],
  'Username T': ['usernamet', 'tiktokusername', 'usernametiktok', 'تيكتوك', 'تيك توك', 'اسمتكتوك', 'اسمتك توك', 'اسمالحسابتيكتوك', 'اسمالحسابتيك توك'],
  Username: ['username', 'usernames', 'usernamesnapchat', 'snapchatusername', 'username s', 'snapchat', 'سناب', 'سنابشات', 'يوزر سناب', 'اسمالحسابسناب'],
  'Followers Count I': ['followerscounti', 'instagramfollowers', 'instagramfollowerscount', 'followerscountinstagram', 'عددالمتابعينانستجرام', 'عددالمتابعينانستغرام', 'متابعينانستجرام', 'متابعينانستغرام'],
  'Followers Count T': ['followerscountt', 'tiktokfollowers', 'tiktokfollowerscount', 'followerscounttiktok', 'عددالمتابعينتيكتوك', 'عددالمتابعينتيك توك', 'متابعينتيكتوك', 'متابعينتيك توك'],
  'Followers Count S': ['followerscounts', 'snapchatfollowers', 'snapchatfollowerscount', 'followerscountsnapchat', 'عددالمتابعينسناب', 'عددالمتابعينسنابشات', 'متابعينسناب'],
  'Influencer Type I': ['influencertypei', 'instagramtier', 'نوعالمؤثراستجرام', 'شريحةانستجرام'],
  'Influencer Type T': ['influencertypet', 'tiktoktier', 'نوعالمؤثرتيكتوك', 'شريحةتيكتوك'],
  'Influencer Type S': ['influencertypes', 'snapchattier', 'نوعالمؤثرسناب', 'شريحةسناب'],
  'Overall Influencer Type': ['overallinfluencertype', 'overalltiert'],
  Verified: ['verified', 'توثيق', 'توثيقمنالمنصة', 'موثقمنالمنصة'],
  Mawthouq: ['mawthouq', 'موثوق', 'شهادةموثوق'],
  Speak: ['speak', 'contentstyle', 'طريقةالتقديم', 'اسلوبالمحتوى', 'طريقةالتحدث'],
  'Content Update': ['contentupdate', 'activecontent', 'تحديثالمحتوى', 'نشاطالمحتوى'],
  language: ['language', 'اللغة', 'لغةالمحتوى'],
  Classification: ['classification', 'التصنيف', 'تصنيفالمؤثر'],
  'Face Appearance': ['faceappearance', 'ظهورالوجه', 'الظهورفيالمحتوى'],
  Hijab: ['hijab', 'الحجاب'],
  'Full Classification': ['fullclassification', 'التصنيفالكامل'],
  'Categories 1': ['categories1', 'category1', 'الفئة1', 'التصنيف1'],
  'Categories 2': ['categories2', 'category2', 'الفئة2', 'التصنيف2'],
  'Categories 3': ['categories3', 'category3', 'الفئة3', 'التصنيف3'],
  'Categories 4': ['categories4', 'category4', 'الفئة4', 'التصنيف4'],
  Date: ['date', 'التاريخ', 'تاريخالتسجيل'],
  'Confrmation Source': ['confrmationsource', 'confirmationsource', 'مصدرالتأكيد', 'مصدرالتاكيد'],
  'Paid or Voucher': ['paidorvoucher', 'paidvoucher', 'الدفعأوالقسيمة', 'مدفوعأوقسيمة'],
  'Added By': ['addedby', 'addedbyuser', 'اضيفبواسطة', 'اضافهبواسطة', 'مسجلمنقبل'],
  Note: ['note', 'notes', 'ملاحظة', 'ملاحظات'],
  Interests: ['interests', 'الاهتمامات'],
  'Unmapped Interests': ['unmappedinterests'],
  'Unmapped Content Update': ['unmappedcontentupdate'],
  'Unmapped Language': ['unmappedlanguage'],
  'Internal Notes': ['internalnotes'],
  Price: ['price', 'السعر'],
  'Influencer Status': ['influencerstatus'],
  'Workflow Status': ['workflowstatus'],
  'Profile Image URL': ['profileimageurl'],
  'Import Source Column': ['importsourcecolumn', 'مصدرالاستيراد', 'مصدربياناتالاستيراد'],
  'Update Date': ['updatedate', 'تاريخالتحديث', 'تاريختحديثالمتابعين']
};
const influencerImportHeaderMap = new Map(Object.entries(influencerImportHeaders)
  .flatMap(([field, aliases]) => [field, ...aliases].map((alias) => [normalizeImportHeader(alias), field])));
for (const field of influencerImportAccountFields) {
  for (const alias of [field.username, ...field.aliases]) {
    influencerImportHeaderMap.set(normalizeImportHeader(alias), field.username);
  }
  const followerAliases = field.platform === 'Instagram'
    ? ['Instagram Followers', 'Instagram Followers Count', 'Followers Instagram', 'Followers Count Instagram']
    : field.platform === 'TikTok'
      ? ['TikTok Followers', 'TikTok Followers Count', 'Followers TikTok', 'Followers Count TikTok', 'Followers Count Tiktok']
      : ['Snapchat Followers', 'Snapchat Followers Count', 'Followers Snapchat', 'Followers Count Snapchat'];
  for (const alias of [field.followers, ...followerAliases]) {
    influencerImportHeaderMap.set(normalizeImportHeader(alias), field.followers);
  }
}

function normalizeInfluencerImportRows(rows) {
  const unknownColumns = new Set();
  const normalizedRows = rows.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const output = {};
    for (const [rawHeader, rawValue] of Object.entries(input)) {
      const cleanHeader = normalizeImportCellValue(rawHeader);
      const value = normalizeImportCellValue(rawValue);
      const header = normalizeImportHeader(cleanHeader);
      if (header === 'campaignref') continue;
      if (influencerImportIdHeaders.has(header)) {
        output['Sheet Influencer ID'] = value;
        continue;
      }
      const canonical = influencerImportHeaderMap.get(header);
      if (canonical) output[canonical] = value;
      else {
        output[rawHeader] = value;
        if (cleanHeader) unknownColumns.add(cleanHeader);
      }
    }
    if (input[xlsxSourceRowNumber]) Object.defineProperty(output, xlsxSourceRowNumber, { value: input[xlsxSourceRowNumber] });
    return output;
  });
  return { rows: normalizedRows, unknownColumns: [...unknownColumns].sort((a, b) => a.localeCompare(b, 'en')) };
}

function findImportAccountAlignmentWarnings(rows) {
  return rows.flatMap((row, index) => influencerImportAccountFields
    .filter((field) => field.platform !== 'Snapchat')
    .flatMap((field) => {
    const hasUsername = Boolean(String(row?.[field.username] ?? '').trim());
    const hasFollowers = Boolean(String(row?.[field.followers] ?? '').trim());
    if (hasUsername === hasFollowers) return [];
    return [{
      row: importIssueRow(row, index),
      platform: field.platform,
      reason: hasFollowers ? 'followers-without-username' : 'username-without-followers'
    }];
  }));
}

function legacyAccountAliasEntries(record, field) {
  const canonicalHeader = normalizeImportHeader(field.username);
  return Object.entries(record || {})
    .filter(([key, value]) => normalizeImportHeader(key) !== canonicalHeader
      && influencerImportHeaderMap.get(normalizeImportHeader(key)) === field.username
      && String(value || '').trim());
}

function legacyAccountAliasValues(record, field) {
  return legacyAccountAliasEntries(record, field).map(([, value]) => String(value));
}

function influencerImportAccountValues(record, field) {
  return [...new Set([
    String(record?.[field.username] || '').trim(),
    ...legacyAccountAliasValues(record, field)
  ].filter(Boolean))];
}

function planLegacyAccountAliasNormalization(rows) {
  const accountOwners = new Map();
  const candidates = [];
  const removeAliases = new Map();
  let fieldConflicts = 0;
  const addOwner = (platform, value, id) => {
    const username = normalizedImportUsername(value);
    if (!username) return;
    const key = `${platform}\0${username}`;
    const owners = accountOwners.get(key) || new Set();
    owners.add(id);
    accountOwners.set(key, owners);
  };
  for (const row of rows) {
    for (const field of influencerImportAccountFields) {
      const standard = String(row.record?.[field.username] || '').trim();
      const aliases = legacyAccountAliasValues(row.record, field);
      const values = standard ? [standard, ...aliases] : aliases;
      const normalizedValues = new Set(values.map(normalizedImportUsername).filter(Boolean));
      for (const value of values) addOwner(field.platform, value, row.id);
      if (standard || !aliases.length) continue;
      if (normalizedValues.size !== 1) {
        fieldConflicts += 1;
        continue;
      }
      candidates.push({
        id: row.id, field, value: aliases[0], normalized: [...normalizedValues][0],
        aliasKeys: legacyAccountAliasEntries(row.record, field).map(([key]) => key)
      });
    }
  }
  const updates = new Map();
  const conflictingFields = new Set();
  for (const candidate of candidates) {
    const key = `${candidate.field.platform}\0${candidate.normalized}`;
    const owners = accountOwners.get(key) || new Set();
    if (owners.size !== 1 || !owners.has(candidate.id)) {
      conflictingFields.add(`${candidate.id}\0${candidate.field.username}`);
      continue;
    }
    const record = updates.get(candidate.id) || {};
    record[candidate.field.username] = candidate.value;
    updates.set(candidate.id, record);
    const keys = removeAliases.get(candidate.id) || new Set();
    candidate.aliasKeys.forEach((key) => keys.add(key));
    removeAliases.set(candidate.id, keys);
  }
  return {
    updates,
    removeAliases,
    fieldsCopied: candidates.length - conflictingFields.size - fieldConflicts,
    conflicts: fieldConflicts + conflictingFields.size,
    conflictingAccountGroups: [...accountOwners.values()].filter((owners) => owners.size > 1).length,
    byPlatform: Object.fromEntries(influencerImportAccountFields.map((field) => [
      field.platform,
      [...updates.values()].filter((record) => Object.hasOwn(record, field.username)).length
    ]))
  };
}

function hasImportIdentity(record) {
  return Boolean(normalizePhone(record || {})
    || influencerImportAccountFields.some((field) =>
      influencerImportAccountValues(record, field).length)
    || importInfluencerReference(record).type !== 'none');
}

function normalizedImportRecord(input) {
  const record = normalizePlatformUsernameFields(normalizeRecord({ ...input }));
  if (String(record.Date || '').trim()) record.Date = parseInfluencerImportDate(record.Date) || String(record.Date).trim();
  for (const field of influencerImportAccountFields) {
    const rawFollowers = String(record[field.followers] ?? '').trim();
    if (rawFollowers) {
      const followers = parseImportedFollowerCount(rawFollowers);
      if (followers === null) throw new Error('invalid-follower-count');
      record[field.followers] = String(followers);
    }
  }
  const mainUsername = String(record.Main_Username ?? '').trim();
  if (mainUsername) {
    const username = normalizedImportUsername(mainUsername);
    if (!username) throw new Error('invalid-username');
    record.Main_Username = username;
  }
  normalizeImportedPhoneFields(record, input);
  return deriveInfluencerFields(record);
}

function importFileMetadata(body, rows) {
  const fileName = String(body.fileName || 'import.json').replace(/[\\/:*?"<>|]/g, '_').slice(0, 255);
  let bytes;
  if (typeof body.fileBase64 === 'string' && body.fileBase64) {
    bytes = Buffer.from(body.fileBase64, 'base64');
    if (bytes.toString('base64').replace(/=+$/, '') !== body.fileBase64.replace(/=+$/, '')) {
      throw Object.assign(new Error('ترميز الملف غير صالح.'), { status: 400 });
    }
  } else bytes = Buffer.from(JSON.stringify(rows));
  return { fileName, fileSha256: createHash('sha256').update(bytes).digest('hex') };
}

database.exec(`
  INSERT OR IGNORE INTO influencer_accounts (influencer_id, platform, normalized_username)
  SELECT source.influencer_id, source.platform, source.normalized_username
  FROM (
    SELECT id AS influencer_id, 'Instagram' AS platform,
      account_username(json_extract(record_json, '$."Username I"')) AS normalized_username
    FROM influencers
    UNION ALL
    SELECT id, 'TikTok', account_username(json_extract(record_json, '$."Username T"'))
    FROM influencers
    UNION ALL
    SELECT id, 'Snapchat', account_username(json_extract(record_json, '$."Username"'))
    FROM influencers
  ) AS source
  WHERE source.normalized_username <> ''
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT 'Instagram' AS platform, account_username(json_extract(record_json, '$."Username I"')) AS normalized_username FROM influencers
        UNION ALL
        SELECT 'TikTok', account_username(json_extract(record_json, '$."Username T"')) FROM influencers
        UNION ALL
        SELECT 'Snapchat', account_username(json_extract(record_json, '$."Username"')) FROM influencers
      ) AS duplicate
      WHERE duplicate.platform = source.platform
        AND duplicate.normalized_username = source.normalized_username
      GROUP BY duplicate.platform, duplicate.normalized_username
      HAVING COUNT(*) > 1
    );
  CREATE TRIGGER IF NOT EXISTS influencers_accounts_after_insert
  AFTER INSERT ON influencers BEGIN
    INSERT INTO influencer_accounts (influencer_id, platform, normalized_username)
    SELECT NEW.id, platform, normalized_username FROM (
      SELECT 'Instagram' AS platform, account_username(json_extract(NEW.record_json, '$."Username I"')) AS normalized_username
      UNION ALL SELECT 'TikTok', account_username(json_extract(NEW.record_json, '$."Username T"'))
      UNION ALL SELECT 'Snapchat', account_username(json_extract(NEW.record_json, '$."Username"'))
    ) WHERE normalized_username <> '';
  END;
  CREATE TRIGGER IF NOT EXISTS influencers_accounts_after_update
  AFTER UPDATE OF record_json ON influencers BEGIN
    DELETE FROM influencer_accounts WHERE influencer_id = NEW.id;
    INSERT INTO influencer_accounts (influencer_id, platform, normalized_username)
    SELECT NEW.id, platform, normalized_username FROM (
      SELECT 'Instagram' AS platform, account_username(json_extract(NEW.record_json, '$."Username I"')) AS normalized_username
      UNION ALL SELECT 'TikTok', account_username(json_extract(NEW.record_json, '$."Username T"'))
      UNION ALL SELECT 'Snapchat', account_username(json_extract(NEW.record_json, '$."Username"'))
    ) WHERE normalized_username <> '';
  END;
`);
const influencerImportIdHeaders = new Set(['id', 'influencerid', 'recordid', 'معرفالمؤثر', 'المعرف', 'معرف', 'معرفالسجل']);
const influencerImportReviewReasons = new Set([
  'account-match-needs-review', 'identity-conflict', 'ambiguous-existing-account', 'ambiguous-phone-match',
  'phone-match-needs-review', 'phone-account-mismatch',
  'phone-number-changed-needs-review', 'archived-match-needs-restore',
  'duplicate-account-in-file', 'duplicate-phone-in-file', 'invalid-record-id', 'unknown-record-id'
]);

function findDuplicateImportRows(rows) {
  const identityRows = new Map();
  for (const [index, input] of rows.entries()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue;
    const record = { ...input };
    const keys = [];
    for (const field of influencerImportAccountFields) {
      if (!String(record[field.username] || '').trim()) {
        const alias = field.aliases.find((name) => String(record[name] || '').trim());
        if (alias) record[field.username] = record[alias];
      }
      const username = normalizedImportUsername(record[field.username]);
      if (username) keys.push({
        key: `account\u0000${field.platform}\u0000${username}`,
        kind: 'account',
        platform: field.platform,
        username: String(record[field.username]).trim().replace(/^@+/, '')
      });
    }
    for (const item of keys) {
      const group = identityRows.get(item.key) || { rows: new Set(), item };
      group.rows.add(index);
      identityRows.set(item.key, group);
    }
  }
  const duplicates = new Map();
  for (const group of identityRows.values()) {
    if (group.rows.size < 2) continue;
    for (const index of group.rows) {
      const issue = duplicates.get(index) || { accounts: [], mainUsernames: [], phone: false };
      if (group.item.kind === 'main-username') issue.mainUsernames.push(group.item.username);
      else issue.accounts.push({ platform: group.item.platform, username: group.item.username });
      duplicates.set(index, issue);
    }
  }
  return duplicates;
}

function findDuplicateImportPhoneRows(rows) {
  const phoneRows = new Map();
  for (const [index, input] of rows.entries()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue;
    const phoneKey = normalizeImportedPhone(input);
    if (!phoneKey) continue;
    const indexes = phoneRows.get(phoneKey) || new Set();
    indexes.add(index);
    phoneRows.set(phoneKey, indexes);
  }
  return new Set([...phoneRows.values()].filter((indexes) => indexes.size > 1).flatMap((indexes) => [...indexes]));
}
function importPreviewFingerprint(rows, body, user) {
  return createHash('sha256').update(JSON.stringify({
    rows,
    file: importFileMetadata(body, rows),
    imageArchiveBase64: String(body.imageArchiveBase64 || ''),
    followersOnly: body.followersOnly === true,
    allowSensitiveChanges: body.allowSensitiveChanges === true && canManageData(user)
  })).digest('hex');
}

function saveInfluencerImportPreview(user, rows, body, batchId = randomBytes(16).toString('hex')) {
  const now = Date.now();
  for (const [id, preview] of influencerImportPreviews) {
    if (preview.expiresAt <= now) influencerImportPreviews.delete(id);
  }
  while (influencerImportPreviews.size >= 1000) {
    influencerImportPreviews.delete(influencerImportPreviews.keys().next().value);
  }
  const previewId = randomBytes(32).toString('hex');
  influencerImportPreviews.set(previewId, {
    userId: user.id,
    fingerprint: importPreviewFingerprint(rows, body, user),
    batchId,
    expiresAt: now + 10 * 60 * 1000
  });
  return { previewId, batchId };
}

function requireInfluencerImportPreview(user, rows, body) {
  const previewId = String(body.previewId || '');
  const preview = influencerImportPreviews.get(previewId);
  if (!preview || preview.expiresAt <= Date.now() || preview.userId !== user.id) {
    throw Object.assign(new Error('انتهت صلاحية المعاينة أو لا تخص حسابك؛ أعد معاينة الملف.'), { status: 410 });
  }
  if (preview.fingerprint !== importPreviewFingerprint(rows, body, user)) {
    throw Object.assign(new Error('تغير محتوى الملف أو خيارات الاستيراد بعد المعاينة؛ أعد المعاينة قبل التنفيذ.'), { status: 409 });
  }
  return { previewId, batchId: preview.batchId };
}

function getAccountConflictReport() {
  const parseRecord = (recordJson, id) => {
    try { return JSON.parse(recordJson || '{}'); }
    catch { throw new Error(`تعذر قراءة سجل المؤثر ${id} لإعداد تقرير التعارضات.`); }
  };
  const getAccountKeys = (record) => influencerImportAccountFields.flatMap((account) => {
    const values = new Map();
    for (const username of influencerImportAccountValues(record, account)) {
      const normalized = normalizedImportUsername(username);
      if (normalized && !values.has(normalized)) values.set(normalized, username);
    }
    return [...values].map(([normalized, username]) => ({
      platform: account.platform,
      accountField: account.username,
      normalized,
      username
    }));
  });
  const groupKey = (account) => `${account.platform}\u0000${account.normalized}`;
  const activeRows = database.prepare(`SELECT id, record_json AS recordJson
    FROM influencers WHERE archived_at IS NULL`).all();
  const groups = new Map();
  for (const row of activeRows) {
    const record = parseRecord(row.recordJson, row.id);
    for (const account of getAccountKeys(record)) {
      const key = groupKey(account);
      const group = groups.get(key) || {
        platform: account.platform, username: account.username, accountField: account.accountField,
        activeIds: new Set(), influencers: new Map()
      };
      group.activeIds.add(row.id);
      groups.set(key, group);
    }
  }
  for (const [key, group] of groups) {
    if (group.activeIds.size < 2) groups.delete(key);
  }
  if (!groups.size) return { generatedAt: new Date().toISOString(), groups: [] };

  const addInfluencer = (key, id, name, { current = false, archived = false } = {}) => {
    const group = groups.get(key);
    if (!group || !id) return;
    const influencer = group.influencers.get(id) || {
      id, name: '', historicalNames: [], current: false, archived: false
    };
    const normalizedName = String(name || '').trim();
    if (normalizedName && !influencer.historicalNames.includes(normalizedName)) {
      influencer.historicalNames.push(normalizedName);
    }
    if (normalizedName && (current || !influencer.name)) influencer.name = normalizedName;
    influencer.current ||= current;
    influencer.archived = archived;
    group.influencers.set(id, influencer);
  };

  const auditRows = database.prepare(`SELECT entity_id AS entityId,
      old_values_json AS oldValuesJson, new_values_json AS newValuesJson
    FROM audit_events
    WHERE entity_type = 'influencer' AND outcome = 'success'
    ORDER BY occurred_at ASC, id ASC`).all();
  for (const event of auditRows) {
    for (const valuesJson of [event.oldValuesJson, event.newValuesJson]) {
      if (!valuesJson) continue;
      const values = JSON.parse(valuesJson);
      if (!values?.record || typeof values.record !== 'object') continue;
      const id = String(values.id || event.entityId || '');
      for (const account of getAccountKeys(values.record)) {
        addInfluencer(groupKey(account), id, values.name || values.record.Name);
      }
    }
  }

  const currentRows = database.prepare(`SELECT id, record_json AS recordJson,
      archived_at AS archivedAt FROM influencers`).all();
  for (const row of currentRows) {
    const record = parseRecord(row.recordJson, row.id);
    for (const account of getAccountKeys(record)) {
      addInfluencer(groupKey(account), row.id, record.Name, {
        current: !row.archivedAt,
        archived: Boolean(row.archivedAt)
      });
    }
  }

  const order = new Map(influencerImportAccountFields.map((account, index) => [account.platform, index]));
  return {
    generatedAt: new Date().toISOString(),
    groups: [...groups.values()]
      .sort((left, right) => (order.get(left.platform) - order.get(right.platform))
        || left.username.localeCompare(right.username, 'en'))
      .map((group) => ({
        platform: group.platform,
        username: group.username,
        accountField: group.accountField,
        influencers: [...group.influencers.values()]
          .sort((left, right) => left.id.localeCompare(right.id))
      }))
  };
}

const profileImageMaxBytes = 5 * 1024 * 1024;
const profileImageMimeTypes = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']
]);
const profileImageCrcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  return crc >>> 0;
});

function profileImageCrc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = profileImageCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function validPng(buffer) {
  let offset = 8;
  let hasHeader = false;
  let hasData = false;
  let hasEnd = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buffer.length) return false;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const chunk = buffer.subarray(offset + 4, end - 4);
    if (profileImageCrc32(chunk) !== buffer.readUInt32BE(end - 4)) return false;
    if (!hasHeader) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = buffer.readUInt32BE(offset + 8);
      const height = buffer.readUInt32BE(offset + 12);
      if (!width || !height || width > 12000 || height > 12000) return false;
      hasHeader = true;
    } else if (type === 'IHDR') return false;
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') {
      if (length !== 0 || !hasData || end !== buffer.length) return false;
      hasEnd = true;
      break;
    }
    offset = end;
  }
  return hasHeader && hasData && hasEnd;
}

function validJpeg(buffer) {
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer.at(-2) !== 0xff || buffer.at(-1) !== 0xd9) return false;
  let offset = 2;
  let hasFrame = false;
  let hasScan = false;
  while (offset < buffer.length - 2) {
    if (buffer[offset++] !== 0xff) return false;
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (!marker || marker === 0x00) return false;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) return false;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return false;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) return false;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (!width || !height || width > 12000 || height > 12000) return false;
      hasFrame = true;
    }
    if (marker === 0xda) {
      hasScan = hasFrame && length >= 6 && offset + length < buffer.length - 2;
      break;
    }
    offset += length;
  }
  return hasFrame && hasScan;
}

function validWebp(buffer) {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP'
    || buffer.readUInt32LE(4) !== buffer.length - 8) return false;
  let offset = 12;
  let hasImage = false;
  while (offset + 8 <= buffer.length) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const end = dataStart + length;
    if (end > buffer.length) return false;
    if (type === 'VP8X' && length >= 10) {
      const width = 1 + buffer.readUIntLE(dataStart + 4, 3);
      const height = 1 + buffer.readUIntLE(dataStart + 7, 3);
      if (!width || !height || width > 12000 || height > 12000) return false;
    } else if (type === 'VP8L' && length >= 5) {
      if (buffer[dataStart] !== 0x2f) return false;
      const width = 1 + buffer[dataStart + 1] + ((buffer[dataStart + 2] & 0x3f) << 8);
      const height = 1 + (buffer[dataStart + 2] >> 6) + (buffer[dataStart + 3] << 2) + ((buffer[dataStart + 4] & 0x0f) << 10);
      if (!width || !height || width > 12000 || height > 12000) return false;
      hasImage = true;
    } else if (type === 'VP8 ' && length >= 10) {
      if (buffer[dataStart + 3] !== 0x9d || buffer[dataStart + 4] !== 0x01 || buffer[dataStart + 5] !== 0x2a) return false;
      const width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
      if (!width || !height || width > 12000 || height > 12000) return false;
      hasImage = true;
    } else if (type === 'ANMF' && length >= 16) hasImage = true;
    offset = end + (length & 1);
  }
  return offset === buffer.length && hasImage;
}

function profileImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12 || buffer.length > profileImageMaxBytes) return '';
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return validPng(buffer) ? 'image/png' : '';
  if (validJpeg(buffer)) return 'image/jpeg';
  if (validWebp(buffer)) return 'image/webp';
  return '';
}

const clientLogoMaxBytes = 2 * 1024 * 1024;
function imageDimensions(buffer, mimeType) {
  if (mimeType === 'image/png') return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset < buffer.length - 2) {
      if (buffer[offset++] !== 0xff) return null;
      while (buffer[offset] === 0xff) offset += 1;
      const marker = buffer[offset++];
      if (!marker || marker === 0x00) return null;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buffer.length) return null;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) return null;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
      }
      offset += length;
    }
    return null;
  }
  if (mimeType === 'image/webp') {
    let offset = 12;
    while (offset + 8 <= buffer.length) {
      const type = buffer.toString('ascii', offset, offset + 4);
      const length = buffer.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (dataStart + length > buffer.length) return null;
      if (type === 'VP8X' && length >= 10) {
        return { width: 1 + buffer.readUIntLE(dataStart + 4, 3), height: 1 + buffer.readUIntLE(dataStart + 7, 3) };
      }
      if (type === 'VP8L' && length >= 5 && buffer[dataStart] === 0x2f) {
        return {
          width: 1 + buffer[dataStart + 1] + ((buffer[dataStart + 2] & 0x3f) << 8),
          height: 1 + (buffer[dataStart + 2] >> 6) + (buffer[dataStart + 3] << 2) + ((buffer[dataStart + 4] & 0x0f) << 10)
        };
      }
      if (type === 'VP8 ' && length >= 10) {
        return { width: buffer.readUInt16LE(dataStart + 6) & 0x3fff, height: buffer.readUInt16LE(dataStart + 8) & 0x3fff };
      }
      offset = dataStart + length + (length & 1);
    }
  }
  return null;
}

function validateClientLogo(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.dataBase64 !== 'string' || typeof value.mimeType !== 'string') {
    throw Object.assign(new Error('ملف شعار العميل غير صالح.'), { status: 400 });
  }
  const encoded = value.dataBase64;
  if (encoded.length > Math.ceil(clientLogoMaxBytes / 3) * 4) {
    throw Object.assign(new Error('يجب ألا يتجاوز شعار العميل 2 ميجابايت.'), { status: 413 });
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw Object.assign(new Error('ترميز شعار العميل غير صالح.'), { status: 400 });
  }
  const fileData = Buffer.from(encoded, 'base64');
  if (!fileData.length || fileData.length > clientLogoMaxBytes) {
    throw Object.assign(new Error('يجب ألا يتجاوز شعار العميل 2 ميجابايت.'), { status: fileData.length ? 413 : 400 });
  }
  const mimeType = profileImageMime(fileData);
  const dimensions = mimeType ? imageDimensions(fileData, mimeType) : null;
  if (!mimeType || value.mimeType !== mimeType || !dimensions
    || !dimensions.width || !dimensions.height || dimensions.width > 12000 || dimensions.height > 12000) {
    throw Object.assign(new Error('يُقبل شعار PNG أو JPG أو WebP صالح فقط، مع أبعاد صورة سليمة.'), { status: 400 });
  }
  return { mimeType, width: dimensions.width, height: dimensions.height, fileData };
}

function savePresentationClientLogo(presentationId, logo, updatedAt) {
  if (logo === undefined) return;
  if (logo === null) {
    database.prepare('DELETE FROM campaign_presentation_client_logos WHERE presentation_id = ?').run(presentationId);
    return;
  }
  database.prepare(`INSERT INTO campaign_presentation_client_logos
    (presentation_id, mime_type, width, height, file_data, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(presentation_id) DO UPDATE SET mime_type = excluded.mime_type,
      width = excluded.width, height = excluded.height, file_data = excluded.file_data,
      updated_at = excluded.updated_at`)
    .run(presentationId, logo.mimeType, logo.width, logo.height, logo.fileData, updatedAt);
}

function validatePresentationSettings(body, current = {}) {
  const mode = body.presentationMode === undefined
    ? current.presentationMode || 'selecting' : body.presentationMode;
  if (!['selecting', 'visits', 'delivery'].includes(mode)) {
    throw Object.assign(new Error('وضع العرض غير صالح.'), { status: 400 });
  }
  const textValue = (value, fallback, maxLength, label) => {
    if (value === undefined) return fallback || '';
    if (typeof value !== 'string' || value.trim().length > maxLength) {
      throw Object.assign(new Error(`${label} غير صالح أو يتجاوز الحد المسموح.`), { status: 400 });
    }
    return value.trim();
  };
  let packageVisitsCount = body.packageVisitsCount === undefined
    ? current.packageVisitsCount ?? null : body.packageVisitsCount;
  if (packageVisitsCount === '' || packageVisitsCount === null) packageVisitsCount = null;
  else {
    packageVisitsCount = Number(packageVisitsCount);
    if (!Number.isSafeInteger(packageVisitsCount) || packageVisitsCount < 0) {
      throw Object.assign(new Error('عدد زيارات الباقة يجب أن يكون رقمًا صحيحًا غير سالب.'), { status: 400 });
    }
  }
  if (mode !== 'visits') packageVisitsCount = null;
  return {
    mode,
    title: textValue(body.headerTitle, current.headerTitle, 120, 'عنوان الرابط'),
    tagline: textValue(body.headerTagline, current.headerTagline, 300, 'السطر التعريفي'),
    packageVisitsCount
  };
}

function profileImageSourceUrl(record) {
  return String(record?.['Profile Image URL'] || record?.Profile_Image_URL || record?.Profile_Picture_URL
    || record?.Avatar_URL || record?.['Profile Picture URL'] || record?.['Profile Image']
    || record?.['Profile Picture'] || record?.['Image URL'] || record?.Photo_URL || '').trim();
}

function profilePlaceholderUrl(record) {
  const gender = String(record?.Gender || '').trim().toLocaleLowerCase();
  if (['male', 'm', 'ذكر'].includes(gender)) return '/assets/avatars/male.svg';
  if (['female', 'f', 'أنثى', 'انثى'].includes(gender)) {
    const hijab = String(record?.Hijab || '').trim().toLocaleLowerCase();
    return ['yes', 'y', 'نعم', 'true', '1'].includes(hijab)
      ? '/assets/avatars/female-hijab.svg' : '/assets/avatars/female.svg';
  }
  return '/assets/avatars/neutral.svg';
}

function isPublicIpv4(address) {
  if (isIP(address) !== 4) return false;
  const [first, second, third] = address.split('.').map(Number);
  return !(first === 0 || first === 10 || first === 127 || first >= 224
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && (second === 0 || second === 168 || (second === 88 && third === 99)))
    || (first === 192 && second === 0 && third === 2)
    || (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100)))
    || (first === 203 && second === 0 && third === 113));
}

async function fetchProfileImage(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new Error('invalid-image-url'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('invalid-image-url');
  }
  let addresses;
  try { addresses = await lookup(url.hostname, { all: true, verbatim: true }); }
  catch { throw new Error('image-host-unavailable'); }
  const address = addresses.find((item) => isPublicIpv4(item.address));
  if (!address) throw new Error('image-host-not-public');
  return new Promise((resolveImage, rejectImage) => {
    let settled = false;
    const finish = (error, image) => {
      if (settled) return;
      settled = true;
      if (error) rejectImage(error);
      else resolveImage(image);
    };
    const request = https.request({
      hostname: url.hostname, port: 443, path: `${url.pathname}${url.search}`, method: 'GET',
      servername: isIP(url.hostname) ? undefined : url.hostname,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address: address.address, family: address.family }]);
        else callback(null, address.address, address.family);
      },
      headers: { Accept: 'image/jpeg,image/png,image/webp', 'User-Agent': 'FikratakCRM/1.0' }
    }, (response) => {
      if (response.statusCode !== 200 || (response.headers.location && response.statusCode >= 300 && response.statusCode < 400)) {
        response.resume();
        finish(new Error('image-download-failed'));
        return;
      }
      const contentType = String(response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (!profileImageMimeTypes.has(contentType)
        || Number(response.headers['content-length'] || 0) > profileImageMaxBytes) {
        response.resume();
        finish(new Error('invalid-image-content'));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > profileImageMaxBytes) {
          response.destroy();
          finish(new Error('image-too-large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const image = Buffer.concat(chunks);
        finish(profileImageMime(image) === contentType ? null : new Error('invalid-image-content'), image);
      });
      response.on('error', () => finish(new Error('image-download-failed')));
    });
    request.setTimeout(8000, () => request.destroy(new Error('image-download-timeout')));
    request.on('error', () => finish(new Error('image-download-failed')));
    request.end();
  });
}

function parseProfileImageArchive(base64) {
  if (typeof base64 !== 'string' || base64.length > 27_000_000
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw Object.assign(new Error('ملف ZIP للصور غير صالح.'), { status: 400 });
  }
  const buffer = Buffer.from(base64, 'base64');
  const entries = zipEntries(buffer, {
    maxEntries: 1000,
    maxEntryBytes: profileImageMaxBytes,
    maxExpandedBytes: 100 * 1024 * 1024
  });
  const files = [...entries].filter(([name]) => !name.endsWith('/')).map(([name, data]) => ({
    fileName: name.split('/').at(-1) || name,
    buffer: data
  }));
  if (files.length > 500) throw Object.assign(new Error('يتجاوز ZIP الحد الأقصى البالغ 500 صورة.'), { status: 400 });
  return files;
}

function importImageUrl(row) {
  const urlHeaders = new Set(['profileimageurl', 'profilepictureurl', 'avatarurl', 'imageurl', 'photourl']);
  const entry = Object.entries(row || {}).find(([key]) => urlHeaders.has(normalizeImportHeader(key)));
  return typeof entry?.[1] === 'string' ? entry[1].trim() : '';
}

function importImageId(row) {
  const aliases = new Set(['id', 'influencerid', 'recordid', 'معرفالمؤثر', 'معرفالسجل']);
  const entry = Object.entries(row || {}).find(([key]) => aliases.has(normalizeImportHeader(key)));
  const id = String(entry?.[1] || '').trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(id) ? id : '';
}

function importInfluencerReference(row) {
  const aliases = new Set(['id', 'influencerid', 'recordid', 'sheetinfluencerid', 'معرفالمؤثر', 'المعرف', 'معرف', 'معرفالسجل']);
  const entry = Object.entries(row || {}).find(([key]) => aliases.has(normalizeImportHeader(key)));
  const value = String(entry?.[1] ?? '').trim();
  if (/^[a-f0-9]{32}$/i.test(value)) return { type: 'system-id', value: value.toLowerCase() };
  if (/^\d+$/.test(value)) return { type: 'sheet-number', value };
  if (value) return { type: 'invalid', value };
  return { type: 'none', value: '' };
}

function importImageAccountKeys(row) {
  const entries = [];
  for (const field of influencerImportAccountFields) {
    const value = row?.[field.username] ?? field.aliases.map((alias) => row?.[alias]).find((item) => String(item || '').trim());
    const username = normalizedImportUsername(value);
    if (username) entries.push({ platform: field.platform, username });
  }
  const genericUsername = Object.entries(row || {}).find(([key, value]) =>
    normalizeImportHeader(key) === 'username' && String(value || '').trim())?.[1];
  const genericPlatform = Object.entries(row || {}).find(([key, value]) =>
    ['platform', 'socialplatform'].includes(normalizeImportHeader(key)) && String(value || '').trim())?.[1];
  const platform = normalizeImportPlatform(genericPlatform);
  const username = normalizedImportUsername(genericUsername);
  if (platform && username) entries.push({ platform, username });
  return [...new Map(entries.map((item) => [`${item.platform}\0${item.username}`, item])).values()];
}

function parseProfileImageFileName(fileName) {
  const dot = fileName.lastIndexOf('.');
  if (dot < 1) return { error: 'unsupported-image-extension' };
  const extension = fileName.slice(dot + 1).toLowerCase();
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension)) return { error: 'unsupported-image-extension' };
  const stem = fileName.slice(0, dot);
  const idMatch = stem.match(/^id[_-]([a-f0-9]{32})$/i);
  if (idMatch) return { id: idMatch[1].toLowerCase(), extension };
  const platformMatch = stem.match(/^(instagram|ig|tiktok|tik[_ -]?tok|snapchat|snap)[_-]+(.+)$/i);
  if (platformMatch) {
    const platform = normalizeImportPlatform(platformMatch[1].replace(/[_ -]/g, ''));
    const username = normalizedImportUsername(platformMatch[2]);
    return platform && username ? { platform, username, extension } : { error: 'invalid-image-name' };
  }
  const username = normalizedImportUsername(stem);
  return username ? { username, extension } : { error: 'invalid-image-name' };
}

function previewProfileImageImport(rows, imageArchiveBase64) {
  const report = { total: rows.length, matched: 0, missing: 0, issues: [], items: [] };
  const targets = rows.map((row, index) => ({
    row: importIssueRow(row, index),
    name: String(row?.Name || row?.name || '').trim(),
    accounts: importImageAccountKeys(row),
    image: importImageUrl(row) ? { source: 'url', fileName: '' } : null
  }));
  const rowKeys = new Map();
  const rowIds = new Map();
  for (const [index, row] of rows.entries()) {
    const id = importImageId(row);
    if (id) rowIds.set(id, [...(rowIds.get(id) || []), index]);
    for (const key of importImageAccountKeys(row)) {
      const identity = `${key.platform}\0${key.username}`;
      rowKeys.set(identity, [...(rowKeys.get(identity) || []), index]);
    }
  }

  if (imageArchiveBase64) {
    let files;
    try { files = parseProfileImageArchive(imageArchiveBase64); }
    catch (error) {
      files = [];
      report.issues.push({ fileName: 'profile-images.zip', reason: error.message || 'invalid-image-archive' });
    }
    for (const file of files) {
      const identity = parseProfileImageFileName(file.fileName);
      if (identity.error) {
        report.issues.push({ fileName: file.fileName, reason: identity.error });
        continue;
      }
      let rowIndexes = [];
      if (identity.id) rowIndexes = rowIds.get(identity.id) || [];
      else if (identity.platform) rowIndexes = rowKeys.get(`${identity.platform}\0${identity.username}`) || [];
      else rowIndexes = [...new Set([...rowKeys].filter(([key]) => key.endsWith(`\0${identity.username}`))
        .flatMap(([, indexes]) => indexes))];
      if (identity.id && !rowIndexes.length) {
        rowIndexes = rowTargetIds.map((targetId, index) => targetId === identity.id ? index : -1).filter((index) => index >= 0);
      }
      rowIndexes = [...new Set(rowIndexes)];
      if (identity.id && !rowIndexes.some((index) => importImageId(rows[index]) === identity.id)) {
        report.issues.push({ fileName: file.fileName, reason: 'image-id-conflict' });
        continue;
      }
      if (rowIndexes.length !== 1) {
        report.issues.push({
          fileName: file.fileName,
          reason: rowIndexes.length ? 'ambiguous-image-match' : 'unmatched-image'
        });
        continue;
      }
      const rowIndex = rowIndexes[0];
      const mimeType = profileImageMime(file.buffer);
      const extension = profileImageMimeTypes.get(mimeType);
      if (!extension || ![extension, ...(extension === 'jpg' ? ['jpeg'] : [])].includes(identity.extension)) {
        report.issues.push({ fileName: file.fileName, reason: 'invalid-image-content' });
        continue;
      }
      if (targets[rowIndex].image) {
        report.issues.push({ fileName: file.fileName, row: rowIndex + 1, reason: 'multiple-images-for-influencer' });
        continue;
      }
      targets[rowIndex].image = { source: 'zip', fileName: file.fileName };
    }
  }

  for (const target of targets) {
    if (target.image) report.matched += 1;
    else report.missing += 1;
    report.items.push({
      row: target.row,
      name: target.name,
      accounts: target.accounts,
      imageSource: target.image?.source || '',
      fileName: target.image?.fileName || ''
    });
  }
  const previewLimit = 200;
  report.items = report.items.slice(0, previewLimit);
  report.truncated = report.total > previewLimit;
  return report;
}

async function importProfileImages(rows, rowTargetIds, imageArchiveBase64) {
  const report = { added: 0, updated: 0, unchanged: 0, failed: 0, issues: [] };
  const candidates = [];
  for (const [index, row] of rows.entries()) {
    const url = importImageUrl(row);
    if (url) {
      const targetId = rowTargetIds[index] || '';
      const declaredId = importImageId(row);
      let identityError = declaredId && declaredId !== targetId ? 'image-id-conflict' : '';
      if (declaredId && !identityError) {
        const declaredStored = database.prepare('SELECT record_json FROM influencers WHERE id = ?').get(declaredId);
        if (declaredStored) {
          const targetRecord = JSON.parse(declaredStored.record_json || '{}');
          const rowAccounts = importImageAccountKeys(row);
          const targetUsernames = new Set(accountKeys(targetRecord)
            .map(([key]) => normalizedImportUsername(String(key).split('\0')[1] || key)));
          if (rowAccounts.length && !rowAccounts.some((key) =>
            targetUsernames.has(normalizedImportUsername(key.username)))) {
            identityError = 'image-id-conflict';
          }
        }
      }
      candidates.push({
        row: importIssueRow(row, index), sourceRow: row, targetId, url, declaredId,
        ...(identityError ? { identityError } : {})
      });
    }
  }
  if (imageArchiveBase64) {
    let files;
    try { files = parseProfileImageArchive(imageArchiveBase64); }
    catch (error) {
      files = [];
      report.failed += 1;
      report.issues.push({ fileName: 'profile-images.zip', reason: error.message || 'invalid-image-archive' });
    }
    const rowKeys = new Map();
    const rowIds = new Map();
    for (const [index, row] of rows.entries()) {
      const id = importImageId(row);
      if (id) rowIds.set(id, [...(rowIds.get(id) || []), index]);
      for (const key of importImageAccountKeys(row)) {
        const identity = `${key.platform}\0${key.username}`;
        rowKeys.set(identity, [...(rowKeys.get(identity) || []), index]);
      }
    }
    const matchedTargets = new Set();
    for (const file of files) {
      const identity = parseProfileImageFileName(file.fileName);
      if (identity.error) {
        report.failed += 1;
        report.issues.push({ fileName: file.fileName, reason: identity.error });
        continue;
      }
      let rowIndexes = [];
      if (identity.id) rowIndexes = rowIds.get(identity.id) || [];
      else if (identity.platform) rowIndexes = rowKeys.get(`${identity.platform}\0${identity.username}`) || [];
      else rowIndexes = [...new Set([...rowKeys].filter(([key]) => key.endsWith(`\0${identity.username}`))
        .flatMap(([, indexes]) => indexes))];
      let targetIds = [...new Set(rowIndexes.map((index) => rowTargetIds[index]).filter(Boolean))];
      if (identity.id && database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(identity.id)) {
        targetIds = [identity.id];
      }
      if (identity.id && !targetIds.includes(identity.id)) {
        report.failed += 1;
        report.issues.push({ fileName: file.fileName, reason: 'image-id-conflict' });
        continue;
      }
      if (!identity.id) {
        const idConflict = rowIndexes.some((index) => {
          const declaredId = importImageId(rows[index]);
          return declaredId && rowTargetIds[index] && declaredId !== rowTargetIds[index];
        });
        if (idConflict) {
          report.failed += 1;
          report.issues.push({ fileName: file.fileName, reason: 'image-id-conflict' });
          continue;
        }
      }
      if (targetIds.length !== 1) {
        report.failed += 1;
        report.issues.push({ fileName: file.fileName, reason: targetIds.length ? 'ambiguous-image-match' : 'unmatched-image' });
        continue;
      }
      const targetId = targetIds[0];
      if (matchedTargets.has(targetId)) {
        report.failed += 1;
        report.issues.push({ fileName: file.fileName, reason: 'multiple-images-for-influencer' });
        continue;
      }
      matchedTargets.add(targetId);
      candidates.push({
        row: importIssueRow(rows[rowIndexes[0]], rowIndexes[0]),
        fileName: file.fileName, targetId, buffer: file.buffer, extension: identity.extension
      });
    }
  }
  const distinctCandidates = [];
  const candidateTargets = new Set();
  for (const candidate of candidates) {
    if (candidate.targetId && candidateTargets.has(candidate.targetId)) {
      report.failed += 1;
      report.issues.push({
        ...(candidate.row ? { row: candidate.row } : {}),
        ...(candidate.fileName ? { fileName: candidate.fileName } : {}),
        reason: 'multiple-images-for-influencer'
      });
      continue;
    }
    if (candidate.targetId) candidateTargets.add(candidate.targetId);
    distinctCandidates.push(candidate);
  }
  const processCandidate = async (candidate) => {
    try {
      if (candidate.identityError) throw new Error(candidate.identityError);
      if (candidate.declaredId && !candidate.targetId) throw new Error('image-id-conflict');
      if (!candidate.targetId) throw new Error('row-not-imported');
      if (candidate.declaredId && candidate.declaredId !== candidate.targetId) {
        throw new Error('image-id-conflict');
      }
      if (candidate.declaredId) {
        const declaredStored = database.prepare('SELECT record_json FROM influencers WHERE id = ?').get(candidate.declaredId);
        if (declaredStored) {
          const targetRecord = JSON.parse(declaredStored.record_json || '{}');
          const rowAccounts = importImageAccountKeys(candidate.sourceRow || {});
          const targetUsernames = new Set(accountKeys(targetRecord)
            .map(([key]) => normalizedImportUsername(String(key).split('\0')[1] || key)));
          if (rowAccounts.length && !rowAccounts.some((key) =>
            targetUsernames.has(normalizedImportUsername(key.username)))) {
            throw new Error('image-id-conflict');
          }
        }
      }
      const image = candidate.buffer || await fetchProfileImage(candidate.url);
      const mimeType = profileImageMime(image);
      const extension = profileImageMimeTypes.get(mimeType);
      if (!extension || (candidate.extension && ![extension, ...(extension === 'jpg' ? ['jpeg'] : [])].includes(candidate.extension))) {
        throw new Error('invalid-image-content');
      }
      const hash = createHash('sha256').update(image).digest('hex');
      const stored = database.prepare(`SELECT i.record_json, image.content_hash AS imageHash,
        image.source_url AS sourceUrl FROM influencers i
        LEFT JOIN influencer_profile_images image ON image.influencer_id = i.id WHERE i.id = ?`).get(candidate.targetId);
      if (!stored) throw new Error('influencer-not-found');
      const record = JSON.parse(stored.record_json || '{}');
      const previousImage = String(record['Profile Image URL'] || '');
      if (stored.imageHash === hash || (candidate.url && stored.sourceUrl === candidate.url)) {
        report.unchanged += 1;
        return;
      }
      record['Profile Image URL'] = `/profile-images/${candidate.targetId}?v=${hash.slice(0, 12)}`;
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO influencer_profile_images
          (influencer_id, mime_type, image_data, content_hash, source_url, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(influencer_id) DO UPDATE SET mime_type = excluded.mime_type,
            image_data = excluded.image_data, content_hash = excluded.content_hash,
            source_url = excluded.source_url, updated_at = excluded.updated_at`)
          .run(candidate.targetId, mimeType, image, hash, candidate.url || null, now);
        database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?')
          .run(JSON.stringify(record), candidate.targetId);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      report[previousImage ? 'updated' : 'added'] += 1;
    } catch (error) {
      report.failed += 1;
      report.issues.push({
        ...(candidate.row ? { row: candidate.row } : {}),
        ...(candidate.fileName ? { fileName: candidate.fileName } : {}),
        reason: error.message || 'image-processing-failed'
      });
    }
  };
  let nextCandidate = 0;
  await Promise.all(Array.from({ length: Math.min(4, distinctCandidates.length) }, async () => {
    while (nextCandidate < distinctCandidates.length) await processCandidate(distinctCandidates[nextCandidate++]);
  }));
  return report;
}

const visitImportAliases = {
  name: ['name', 'influencername', 'creatorname', 'اسمالمعلن', 'اسمالمؤثر', 'المعلن', 'المؤثر'],
  username: ['username', 'user', 'handle', 'اسمالمستخدم', 'اسمحساب', 'اليوزر'],
  platform: ['platform', 'socialplatform', 'المنصة', 'منصة'],
  profileUrl: ['profileurl', 'accounturl', 'profilelink', 'accountlink', 'رابطالحساب', 'رابطالملف', 'رابطالحسابالاجتماعي'],
  visitDate: ['visitdate', 'date', 'تاريخالزيارة', 'التاريخ'],
  visitTime: ['visittime', 'time', 'appointmenttime', 'وقت الزيارة', 'وقت', 'الموعد'],
  city: ['city', 'visitcity', 'المدينة'],
  branch: ['branch', 'visitbranch', 'الفرع']
};
function parseImportDate(value) {
  const input = String(value ?? '').trim();
  if (/^\d{5}(?:\.\d+)?$/.test(input)) {
    const day = Math.floor(Number(input));
    if (day < 1 || day > 100000) return '';
    const date = new Date(Date.UTC(1899, 11, 30) + day * 86400000);
    return date.toISOString().slice(0, 10);
  }
  let match = input.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (match) {
    const [, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    return date.toISOString().slice(0, 10) === `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      ? date.toISOString().slice(0, 10) : '';
  }
  match = input.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
  if (match) return parseImportDate(`${match[3]}-${match[2]}-${match[1]}`);
  return '';
}
function parseInfluencerImportDate(value) {
  const input = String(value ?? '').trim();
  const match = input.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
  if (!match) return parseImportDate(input);
  const [, month, day, year] = match;
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1 || dayNumber > 31) return '';
  const date = new Date(Date.UTC(Number(year), monthNumber - 1, dayNumber));
  const formatted = `${year}-${String(monthNumber).padStart(2, '0')}-${String(dayNumber).padStart(2, '0')}`;
  return date.toISOString().slice(0, 10) === formatted ? formatted : '';
}
function ambiguousImportDateWarnings(rows) {
  const warnings = [];
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const entry = Object.entries(row).find(([key]) => normalizeImportHeader(key) === 'date');
    const value = String(entry?.[1] ?? '').trim();
    const match = value.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
    if (!match || Number(match[1]) > 12 || Number(match[2]) > 12) continue;
    const interpreted = parseInfluencerImportDate(value);
    if (!interpreted) continue;
    warnings.push({
      row: importIssueRow(row, index),
      reason: 'ambiguous-date-mm-dd',
      field: entry[0],
      value,
      interpretedAs: interpreted
    });
  }
  return warnings;
}
function followerImportUpdateDate(row) {
  const entry = Object.entries(row || {}).find(([key]) =>
    ['updatedate', 'followerupdatedate'].includes(normalizeImportHeader(key)));
  return parseImportDate(entry?.[1]);
}
function previewFollowerImportMainUsernameChanges(rows, batchId) {
  const savedRecords = new Map(database.prepare('SELECT id, record_json FROM influencers').all()
    .map((row) => [row.id.toLowerCase(), JSON.parse(row.record_json || '{}')]));
  const plans = new Map();
  for (const [index, input] of rows.entries()) {
    const id = importImageId(input);
    const before = id ? savedRecords.get(id) : null;
    if (!before) continue;
    let plan = plans.get(id);
    if (!plan) {
      plan = { id, before, record: { ...before }, rows: [] };
      plans.set(id, plan);
    }
    let changed = false;
    for (const field of influencerImportAccountFields) {
      const rawCount = input?.[field.followers];
      if (rawCount === undefined || String(rawCount ?? '').trim() === '') continue;
      const count = parseImportedFollowerCount(rawCount);
      const rawHandle = input[field.username]
        ?? field.aliases.map((alias) => input?.[alias]).find((value) => String(value || '').trim());
      if (count === null || normalizedImportUsername(rawHandle)
        !== normalizedImportUsername(plan.record[field.username])) continue;
      plan.record[field.followers] = String(count);
      changed = true;
    }
    if (changed) plan.rows.push(importIssueRow(input, index));
  }
  return [...plans.values()].flatMap((plan) => {
    if (!plan.rows.length) return [];
    const derivation = deriveMainAccountFields(plan.record, plan.before, { includeChange: true });
    return derivation.change.changed ? [{
      influencerId: plan.id,
      row: plan.rows[0],
      rows: plan.rows,
      ...derivation.change,
      batchId,
      matchMethod: 'record-id'
    }] : [];
  });
}
function parseImportTime(value) {
  const input = String(value ?? '').trim();
  if (/^\d+(?:\.\d+)?$/.test(input) && Number(input) >= 0 && Number(input) < 1) {
    const minutes = Math.round(Number(input) * 1440) % 1440;
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }
  const match = input.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return '';
  let hour = Number(match[1]);
  if (match[3]) {
    if (hour < 1 || hour > 12) return '';
    hour = (hour % 12) + (match[3].toUpperCase() === 'PM' ? 12 : 0);
  }
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}
function importProfileHandle(value, platform) {
  const input = String(value || '').trim();
  if (!input) return '';
  try {
    const url = new URL(input.startsWith('http') ? input : `https://${input}`);
    const host = url.hostname.toLowerCase();
    if (host.includes('instagram.com')) return { platform: 'Instagram', username: url.pathname.split('/').filter(Boolean)[0]?.replace(/^@/, '') || '' };
    if (host.includes('tiktok.com')) return { platform: 'TikTok', username: url.pathname.split('/').filter(Boolean).find((part) => part.startsWith('@'))?.slice(1) || '' };
    if (host.includes('snapchat.com')) return { platform: 'Snapchat', username: url.pathname.split('/').filter(Boolean).pop()?.replace(/^@/, '') || '' };
  } catch {}
  return { platform, username: input.replace(/^@/, '') };
}
function visitProfile(record) {
  const links = [];
  for (const [platform, field, host] of [
    ['Instagram', 'Username I', 'https://www.instagram.com/'],
    ['TikTok', 'Username T', 'https://www.tiktok.com/@'],
    ['Snapchat', 'Username', 'https://www.snapchat.com/add/']
  ]) {
    const handle = String(record[field] || '').trim().replace(/^@/, '');
    if (handle) links.push({ platform, username: handle, profileUrl: `${host}${encodeURIComponent(handle)}` });
  }
  return links;
}
function matchVisitImportRows(rows) {
  const headers = rows[0].map(normalizeImportHeader);
  const indexes = Object.fromEntries(Object.entries(visitImportAliases).map(([key, aliases]) => [
    key, headers.findIndex((header) => aliases.map(normalizeImportHeader).includes(header))
  ]));
  if (indexes.visitDate < 0 || indexes.visitTime < 0
    || (indexes.username < 0 && indexes.profileUrl < 0)) {
    throw Object.assign(new Error('يلزم عمودا تاريخ الزيارة ووقتها، مع اسم مستخدم أو رابط حساب للمطابقة.'), { status: 400 });
  }
  const records = database.prepare('SELECT id, record_json FROM influencers').all().map((item) => ({
    id: item.id, record: JSON.parse(item.record_json || '{}')
  }));
  const rowsByUsername = new Map();
  for (const item of records) for (const link of visitProfile(item.record)) {
    const key = `${link.platform}\0${normalizedImportUsername(link.username)}`;
    const matches = rowsByUsername.get(key) || [];
    matches.push(item);
    rowsByUsername.set(key, matches);
  }
  const seen = new Set();
  return rows.slice(1).map((values, index) => {
    const read = (key) => indexes[key] < 0 ? '' : String(values[indexes[key]] ?? '').trim();
    const rawPlatform = read('platform');
    const platform = normalizeImportPlatform(rawPlatform);
    const usernameRaw = read('username');
    const urlHandle = read('profileUrl') ? importProfileHandle(read('profileUrl'), platform) : null;
    const effectivePlatform = urlHandle?.platform || platform;
    const username = urlHandle?.username || usernameRaw;
    const conflictingIdentity = Boolean(urlHandle && (
      (rawPlatform && (!platform || platform !== effectivePlatform))
      || (usernameRaw && normalizedImportUsername(usernameRaw) !== normalizedImportUsername(urlHandle.username))
    ));
    const visitDate = parseImportDate(read('visitDate'));
    const visitTime = parseImportTime(read('visitTime'));
    const potential = username && effectivePlatform
      ? (rowsByUsername.get(`${effectivePlatform}\0${normalizedImportUsername(username)}`) || [])
      : [];
    const candidates = potential.length ? potential : records.filter(({ record }) => {
      const name = read('name').trim().toLocaleLowerCase();
      return name && String(record.Name || '').trim().toLocaleLowerCase() === name;
    }).slice(0, 20);
    let reason = '';
    let status = 'matched';
    let influencerId = candidates.length === 1 && potential.length === 1 ? candidates[0].id : '';
    if (!visitDate || !visitTime) {
      status = 'invalid'; reason = !visitDate ? 'تاريخ الزيارة مفقود أو غير صالح.' : 'وقت الزيارة مفقود أو غير صالح.';
    } else if (conflictingIdentity) {
      status = 'ambiguous'; reason = 'اسم المستخدم أو المنصة لا يتطابق مع رابط الحساب؛ راجع الهوية يدويًا.';
    } else if (candidates.length > 1) {
      status = 'ambiguous'; reason = 'تطابقت بيانات الحساب مع أكثر من سجل؛ اختر المؤثر يدويًا.';
    } else if (!candidates.length) {
      status = 'unmatched'; reason = 'لم تتم مطابقة حساب اجتماعي موجود؛ اختره يدويًا أو صحح اسم المستخدم والمنصة.';
    } else if (!potential.length) {
      status = 'unmatched'; reason = 'الاسم المعروض للمراجعة فقط ولا يثبت الهوية؛ اختر المطابقة يدويًا.';
    } else if (seen.has(influencerId)) {
      status = 'duplicate'; reason = 'المؤثر مكرر في الملف.';
    }
    if (influencerId) seen.add(influencerId);
    return {
      rowNumber: index + 2, name: read('name'), username: username || '',
      platform: effectivePlatform || '', profileUrl: read('profileUrl'),
      visitDate, visitTime, city: read('city'), branch: read('branch'),
      influencerId: status === 'matched' ? influencerId : '',
      candidates: candidates.slice(0, 20).map(({ id, record }) => ({
        id, name: String(record.Name || ''), profiles: visitProfile(record)
      })),
      status, reason
    };
  });
}

function matchCatalogImportRows(rows, catalogId = '') {
  const indexes = importColumnIndexes(rows[0]);
  if (indexes.id < 0 && indexes.username < 0) {
    throw Object.assign(new Error('يجب أن يحتوي الملف على عمود «Username» أو «Influencer ID».'), { status: 400 });
  }
  const records = catalogImportInfluencers();
  const byId = new Map(records.map((item) => [item.id.toLowerCase(), item]));
  const byUsername = new Map();
  for (const item of records) {
    for (const profile of item.profiles) {
      const usernameMatches = byUsername.get(profile.username) || new Map();
      const candidate = usernameMatches.get(item.id) || { ...item, profiles: [] };
      if (!candidate.profiles.some((existing) =>
        existing.platform === profile.platform && existing.username === profile.username)) {
        candidate.profiles.push(profile);
      }
      usernameMatches.set(item.id, candidate);
      byUsername.set(profile.username, usernameMatches);
    }
  }
  const existingIds = new Set(catalogId
    ? database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ?').all(catalogId).map((row) => row.influencer_id)
    : []);
  const seen = new Set();
  const mappedRows = rows.slice(1).map((values, index) => {
    const valueAt = (key) => indexes[key] < 0 ? '' : offerSheetCell(values[indexes[key]]);
    const parsedDetails = catalogImportDetails(valueAt);
    const sourceId = valueAt('id').toLowerCase();
    const selectedUsername = indexes.usernameIndexes.length
      ? offerSheetUsernameFromRow(values, rows[0], indexes.usernameIndexes)
      : { username: '', recovered: false };
    const username = selectedUsername.username;
    const normalizedUsername = normalizedImportUsername(username);
    const platform = normalizeImportPlatform(valueAt('platform'));
    let match = null;
    let candidates = [];
    let status = 'unmatched';
    let reason = '';
    let candidateAccounts = [];
    if (!sourceId && !parsedDetails.error && (isOfferSheetTemplateUsername(username)
      || (!username && !hasOfferSheetDetails(parsedDetails.details)))
      && !hasOfferSheetDetails(parsedDetails.details)) return null;
    if (parsedDetails.error) {
      status = 'invalid';
      reason = parsedDetails.error;
    } else if (sourceId) {
      const recordMatch = /^[a-f0-9]{32}$/.test(sourceId) ? byId.get(sourceId) : null;
      if (recordMatch) {
        const preferredProfile = recordMatch.profiles.find((profile) => profile.platform !== 'اليوزر الرئيسي')
          || recordMatch.profiles[0];
        match = {
          ...recordMatch,
          username: preferredProfile?.username || '',
          platform: preferredProfile?.platform || ''
        };
      } else reason = 'المعرّف الثابت غير مطابق لأي سجل.';
    } else if (!username) {
      status = 'invalid';
      reason = 'اسم المستخدم غير موجود.';
    } else if (!normalizedUsername) {
      status = 'invalid';
      reason = 'صيغة اسم المستخدم غير صالحة.';
    } else {
      candidates = catalogUsernameCandidates(byUsername, normalizedUsername, platform);
      if (candidates.length === 1) {
        const candidate = candidates[0];
        const preferredProfile = candidate.profiles.find((profile) => profile.platform !== 'اليوزر الرئيسي')
          || candidate.profiles[0];
        match = {
          ...candidate,
          username: preferredProfile?.username || normalizedUsername,
          platform: preferredProfile?.platform || ''
        };
      } else if (candidates.length > 1) {
        status = 'invalid';
        reason = 'اسم المستخدم مرتبط بأكثر من منصة أو سجل؛ يلزم اختياره يدويًا.';
        candidateAccounts = candidates.flatMap((candidate) => candidate.profiles
          .filter((profile) => profile.platform !== 'اليوزر الرئيسي')
          .map((profile) => ({
            name: String(candidate.record.Name || ''),
            username: profile.username,
            platform: profile.platform
          })));
      }
      else if (!match) reason = 'لم يُعثر على اسم المستخدم في المنصة المحددة.';
    }
    if (match) {
      if (seen.has(match.id)) {
        status = 'duplicate';
        reason = 'المؤثر مكرر في الملف.';
      } else {
        seen.add(match.id);
        if (existingIds.has(match.id)) {
          status = 'already-in-offer';
          reason = 'المؤثر موجود بالفعل في هذا العرض.';
        } else {
          status = 'matched';
        }
      }
    }
    return {
      rowNumber: index + 2, influencerId: match?.id || '', name: match?.record.Name || '',
      username: normalizedUsername || username || match?.username || match?.record.Main_Username || '',
      usernameRecovered: selectedUsername.recovered,
      platform: platform || match?.platform || match?.record['Best Platform'] || '',
      candidateAccounts,
      details: parsedDetails.details,
      status, reason
    };
  }).filter(Boolean);
  if (!mappedRows.length) {
    throw Object.assign(new Error('ملف اليوزرات فارغ؛ أضف يوزرًا واحدًا على الأقل.'), { status: 400 });
  }
  return mappedRows;
}

function matchCatalogUsernameRows(usernames, catalogId = '') {
  const records = catalogImportInfluencers();
  const byUsername = new Map();
  for (const item of records) {
    for (const profile of item.profiles) {
      const matches = byUsername.get(profile.username) || new Map();
      const match = matches.get(item.id) || {
        id: item.id, name: String(item.record.Name || ''), profiles: []
      };
      if (!match.profiles.some((existing) =>
        existing.platform === profile.platform && existing.username === profile.username)) {
        match.profiles.push(profile);
      }
      matches.set(item.id, match);
      byUsername.set(profile.username, matches);
    }
  }
  const existingIds = new Set(catalogId
    ? database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ?')
      .all(catalogId).map((row) => row.influencer_id)
    : []);
  const seenUsernames = new Set();
  const seenInfluencers = new Set();
  return usernames.map((input, index) => {
    const sheetRow = typeof input === 'string'
      ? { username: input, platform: '', details: {}, detailsError: '', rowNumber: index + 1 }
      : input;
    const original = sheetRow.username || '';
    const username = normalizedImportUsername(original);
    const platform = normalizeImportPlatform(sheetRow.platform);
    const matches = catalogUsernameCandidates(byUsername, username, platform);
    const parsedDetails = catalogImportDetails(() => '');
    const details = sheetRow.details || parsedDetails.details;
    const detailsError = sheetRow.detailsError || parsedDetails.error;
    let status = 'unmatched';
    let reason = 'لم يتم العثور على اليوزر في قاعدة البيانات.';
    let influencerId = '';
    if (!username) {
      status = 'invalid';
      reason = 'أدخل يوزر المؤثر.';
    } else if (detailsError) {
      status = 'invalid';
      reason = detailsError;
    } else if (seenUsernames.has(username)) {
      status = 'duplicate';
      reason = 'هذا اليوزر مكرر في الملف.';
    } else if (matches.length > 1) {
      status = 'ambiguous';
      reason = 'هذا اليوزر يطابق أكثر من مؤثر؛ راجع الحسابات يدويًا.';
    } else if (matches.length === 1) {
      const match = matches[0];
      influencerId = match.id;
      if (seenInfluencers.has(match.id)) {
        status = 'duplicate';
        reason = 'هذا المؤثر أُدرج بالفعل من يوزر آخر في الملف.';
      } else if (existingIds.has(match.id)) {
        status = 'already-in-offer';
        reason = 'المؤثر موجود بالفعل في هذا العرض.';
      } else {
        status = 'matched';
        reason = '';
      }
      seenInfluencers.add(match.id);
    }
    if (username) seenUsernames.add(username);
    const match = matches.length === 1 ? matches[0] : null;
    return {
      rowNumber: sheetRow.rowNumber || index + 1,
      originalUsername: original,
      username,
      usernameRecovered: sheetRow.usernameRecovered === true,
      influencerId: status === 'matched' ? influencerId : '',
      name: match?.name || '',
      platform: match?.profiles.map((profile) => profile.platform).join(' · ') || '',
      candidateAccounts: matches.flatMap((candidate) => candidate.profiles.map((profile) => ({
        name: candidate.name,
        username: profile.username,
        platform: profile.platform
      }))).slice(0, 20),
      details,
      status, reason
    };
  });
}

function catalogIdentityIndexes(records) {
  const byId = new Map(records.map((item) => [item.id.toLowerCase(), item]));
  const byUsername = new Map();
  for (const item of records) {
    for (const profile of item.profiles) {
      const matches = byUsername.get(profile.username) || new Map();
      const candidate = matches.get(item.id) || { ...item, profiles: [] };
      if (!candidate.profiles.some((existing) =>
        existing.platform === profile.platform && existing.username === profile.username
          && existing.source === profile.source)) candidate.profiles.push(profile);
      matches.set(item.id, candidate);
      byUsername.set(profile.username, matches);
    }
  }
  return { byId, byUsername };
}

function catalogIdentityCandidates(index, identity) {
  const username = normalizedImportUsername(identity.username);
  if (!username) return [];
  const candidates = [...(index.byUsername.get(username)?.values() || [])];
  if (identity.kind === 'main') {
    return candidates.map((candidate) => ({
      ...candidate,
      profiles: candidate.profiles.filter((profile) => profile.source === 'main')
    })).filter((candidate) => candidate.profiles.length);
  }
  const platform = normalizeImportPlatform(identity.platform);
  if (platform) return catalogUsernameCandidates(index.byUsername, username, platform);

  const socialCandidates = catalogUsernameCandidates(index.byUsername, username);
  const mainCandidates = candidates.map((candidate) => ({
    ...candidate,
    profiles: candidate.profiles.filter((profile) => profile.source === 'main')
  })).filter((candidate) => candidate.profiles.length);
  const merged = new Map();
  for (const candidate of [...socialCandidates, ...mainCandidates]) {
    const current = merged.get(candidate.id) || { ...candidate, profiles: [] };
    for (const profile of candidate.profiles) {
      if (!current.profiles.some((existing) => existing.platform === profile.platform
        && existing.username === profile.username && existing.source === profile.source)) {
        current.profiles.push(profile);
      }
    }
    merged.set(candidate.id, current);
  }
  return [...merged.values()];
}

function resolveCatalogUploadIdentity(row, index) {
  const identityValues = row.identityValues?.length
    ? row.identityValues
    : row.username ? [{ username: row.username, kind: '', platform: row.platform || '' }] : [];
  const candidatesById = new Map();
  let unresolvedIdentity = false;
  for (const identity of identityValues) {
    const candidates = catalogIdentityCandidates(index, identity);
    if (!candidates.length) unresolvedIdentity = true;
    for (const candidate of candidates) {
      const current = candidatesById.get(candidate.id) || { ...candidate, profiles: [] };
      for (const profile of candidate.profiles) {
        if (!current.profiles.some((existing) => existing.platform === profile.platform
          && existing.username === profile.username && existing.source === profile.source)) {
          current.profiles.push(profile);
        }
      }
      candidatesById.set(candidate.id, current);
    }
  }

  let sourceIdMatch = null;
  const sourceId = String(row.sourceId || '').trim().toLowerCase();
  if (sourceId) {
    sourceIdMatch = /^[a-f0-9]{32}$/.test(sourceId) ? index.byId.get(sourceId) || null : null;
    if (!sourceIdMatch) unresolvedIdentity = true;
    else candidatesById.set(sourceIdMatch.id, sourceIdMatch);
  }
  const candidates = [...candidatesById.values()];
  const conflicting = candidates.length > 1 || (candidates.length === 1 && unresolvedIdentity);
  const normalizedIdentities = new Set(identityValues
    .map((identity) => normalizedImportUsername(identity.username))
    .filter(Boolean));
  const canAutoResolve = candidates.length > 1 && !unresolvedIdentity && !sourceId
    && normalizedIdentities.size === 1;
  return {
    candidates,
    conflicting,
    canAutoResolve,
    hasIdentity: Boolean(sourceId || identityValues.length)
  };
}

function catalogUploadCandidateScore(candidate, identityValues) {
  const record = candidate.record || {};
  const usernames = new Set(identityValues
    .map((identity) => normalizedImportUsername(identity.username))
    .filter(Boolean));
  const exactMainUsername = usernames.has(normalizedImportUsername(record.Main_Username));
  const explicitPlatformMatch = candidate.profiles.some((profile) =>
    profile.source !== 'main' && identityValues.some((identity) =>
      normalizeImportPlatform(identity.platform) === normalizeImportPlatform(profile.platform)
      && normalizedImportUsername(identity.username) === profile.username));
  const socialAccountCount = influencerImportAccountFields.filter((field) =>
    [field.username, ...field.aliases]
      .some((key) => normalizedImportUsername(record[key]))).length;
  const followerCount = influencerImportAccountFields.reduce((total, field) =>
    total + (parseImportedFollowerCount(record[field.followers]) || 0), 0);
  const bestPlatform = normalizeImportPlatform(record['Best Platform']);
  const socialPlatformCount = new Set(candidate.profiles
    .map((profile) => normalizeImportPlatform(profile.platform))
    .filter(Boolean)).size;
  const completeFieldCount = Object.entries(record).filter(([key, value]) =>
    !/(?:photo|image|avatar|base64)/i.test(key)
      && ['string', 'number', 'boolean'].includes(typeof value)
      && String(value).trim()).length;
  return [
    Number(exactMainUsername),
    Number(explicitPlatformMatch),
    Number(Boolean(bestPlatform)),
    socialAccountCount,
    socialPlatformCount,
    followerCount,
    completeFieldCount
  ];
}

function selectCatalogUploadCandidate(candidates, identityValues) {
  return [...candidates].sort((left, right) => {
    const leftScore = catalogUploadCandidateScore(left, identityValues);
    const rightScore = catalogUploadCandidateScore(right, identityValues);
    for (let index = 0; index < leftScore.length; index += 1) {
      if (leftScore[index] !== rightScore[index]) return rightScore[index] - leftScore[index];
    }
    return 0;
  })[0] || null;
}

function matchCatalogUploadRows(sheet, catalogId = '') {
  const records = catalogImportInfluencers();
  const indexes = catalogIdentityIndexes(records);
  const existingIds = new Set(catalogId
    ? database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ?')
      .all(catalogId).map((row) => row.influencer_id)
    : []);
  const seenInfluencerIds = new Set();
  const rows = sheet.rows.map((row) => {
    const details = row.details || catalogImportDetails(() => '').details;
    const identity = resolveCatalogUploadIdentity(row, indexes);
    const candidates = identity.candidates;
    const autoSelected = identity.canAutoResolve
      ? selectCatalogUploadCandidate(candidates, row.identityValues || []) : null;
    const match = candidates.length === 1 && !identity.conflicting
      ? candidates[0] : autoSelected;
    let status = 'unmatched';
    let reason = 'غير متاح في الداتا حاليًا: لم يُعثر على هذا اليوزر في قاعدة البيانات عبر Main_Username أو الحسابات الاجتماعية المسجلة؛ لم يُضف أي مؤثر جديد. تحقّق من الكتابة أو أضف المؤثر من شاشة قاعدة البيانات أولًا.';
    if (identity.conflicting) {
      status = 'ambiguous';
      reason = autoSelected
        ? `يوجد أكثر من سجل لهذا اليوزر؛ رُشّح «${autoSelected.record.Name || autoSelected.id}» تلقائيًا بحسب تطابق Main_Username والمنصة واكتمال الحسابات والمتابعين. يمكنك اختيار سجل بديل قبل الإضافة.`
        : 'تختلف معرّفات الصف أو يطابق اليوزر أكثر من مؤثر؛ راجع الحسابات يدويًا ولا تعتمد المطابقة تلقائيًا.';
    } else if (!identity.hasIdentity) {
      status = 'invalid';
      reason = 'لم يُقرأ يوزر أو رقم داخلي من الصف؛ ضع اليوزر تحت عنوان Username أو في عمود البيانات.';
    } else if (!match) {
      status = 'unmatched';
    } else if (seenInfluencerIds.has(match.id)) {
      status = 'duplicate';
      reason = 'المؤثر نفسه مكرر في الملف؛ أُبقي أول صف مطابق فقط.';
    } else if (existingIds.has(match.id)) {
      status = 'already-in-offer';
      reason = row.detailsError || 'المؤثر موجود بالفعل في هذا العرض.';
    } else if (row.detailsError) {
      status = 'invalid';
      reason = row.detailsError;
    } else {
      status = 'matched';
      reason = '';
    }
    if (match) seenInfluencerIds.add(match.id);
    const displayUsername = row.username || row.identityValues?.[0]?.username || '';
    const normalizedUsername = normalizedImportUsername(displayUsername);
    return {
      rowNumber: row.rowNumber,
      originalUsername: displayUsername,
      username: normalizedUsername || displayUsername,
      usernameRecovered: row.usernameRecovered === true,
      influencerId: match && (['matched', 'already-in-offer', 'invalid'].includes(status)
        || (status === 'ambiguous' && autoSelected)) ? match.id : '',
      name: match?.record?.Name || '',
      platform: row.platform || [...new Set(candidates.flatMap((candidate) =>
        candidate.profiles.map((profile) => profile.platform)))].join(' · ')
        || match?.record?.['Best Platform'] || '',
      candidateAccounts: [...candidates]
        .sort((left, right) => left.id === autoSelected?.id ? -1 : right.id === autoSelected?.id ? 1 : 0)
        .flatMap((candidate) => candidate.profiles.map((profile) => ({
        candidateId: candidate.id,
        name: String(candidate.record.Name || ''),
        username: profile.username,
        platform: profile.platform
      }))).slice(0, 20),
      resolvedInfluencerId: autoSelected?.id || '',
      autoSelectedInfluencerId: autoSelected?.id || '',
      resolvedInfluencerName: autoSelected?.record.Name || '',
      resolutionSource: autoSelected ? 'automatic' : '',
      details,
      status,
      reason
    };
  });
  return { rows, usernameColumn: sheet.usernameColumn, ignoredColumns: sheet.ignoredColumns };
}

function matchPublicVisitScheduleRowsLegacy(rows, scheduleId) {
  const usernameFields = ['Main_Username', 'Username I', 'Username T', 'Username', ...influencerImportAccountFields.flatMap((field) => field.aliases)];
  const records = database.prepare('SELECT id, record_json AS recordJson FROM influencers WHERE archived_at IS NULL').all()
    .map((row) => ({ id: row.id, record: JSON.parse(row.recordJson || '{}') }));
  const byUsername = new Map();
  for (const item of records) {
    for (const field of usernameFields) {
      const username = normalizedImportUsername(item.record[field]);
      if (!username) continue;
      const matches = byUsername.get(username) || new Map();
      matches.set(item.id, item);
      byUsername.set(username, matches);
    }
  }
  const alreadyScheduled = new Set(database.prepare('SELECT influencer_id FROM public_visits WHERE schedule_id = ?')
    .all(scheduleId).map((row) => row.influencer_id));
  const seenUsernames = new Set();
  const seenInfluencerIds = new Set();
  const mappedRows = rows.map((row) => {
    const username = normalizedImportUsername(row.username);
    const matches = [...(byUsername.get(username)?.values() || [])];
    let status = row.error ? 'invalid' : 'unmatched';
    let reason = row.error || 'لم يتم العثور على اليوزر في قاعدة البيانات.';
    let influencerId = '';
    if (!row.error && seenUsernames.has(username)) {
      status = 'duplicate';
      reason = 'هذا اليوزر مكرر في الملف.';
    } else if (!row.error && matches.length > 1) {
      status = 'ambiguous';
      reason = 'هذا اليوزر يطابق أكثر من مؤثر؛ راجع المطابقة يدويًا.';
    } else if (!row.error && matches.length === 1) {
      const match = matches[0];
      influencerId = match.id;
      if (seenInfluencerIds.has(match.id)) {
        status = 'duplicate';
        reason = 'هذا المؤثر أُدرج بيوزر آخر في الملف.';
      } else {
        status = alreadyScheduled.has(match.id) ? 'already-in-schedule' : 'matched';
        reason = alreadyScheduled.has(match.id) ? 'المؤثر موجود بالفعل في جدول الزيارات.' : '';
        seenInfluencerIds.add(match.id);
      }
    }
    if (username) seenUsernames.add(username);
    return {
      rowNumber: row.rowNumber, originalUsername: row.username, username,
      date: row.date, startTime: row.startTime, endTime: row.endTime,
      influencerId, name: String(matches.length === 1 ? matches[0].record.Name || '' : ''),
      candidateInfluencers: matches.map((match) => ({
        id: match.id, name: String(match.record.Name || ''),
        username: String(match.record.Main_Username || row.username)
      })),
      status, reason
    };
  });
  const influencerRows = new Map();
  for (const row of mappedRows) {
    if (row.status !== 'matched') continue;
    const indexes = influencerRows.get(row.influencerId) || [];
    indexes.push(row);
    influencerRows.set(row.influencerId, indexes);
  }
  for (const duplicates of influencerRows.values()) {
    if (duplicates.length < 2) continue;
    for (const row of duplicates) {
      row.status = 'ambiguous';
      row.influencerId = '';
      row.reason = 'أكثر من يوزر في الملف يطابق المؤثر نفسه؛ راجع الصفوف يدويًا.';
    }
  }
  return mappedRows;
}

function matchPublicVisitScheduleRows(rows, scheduleId) {
  const records = database.prepare(`SELECT id, record_json AS recordJson FROM influencers
    WHERE archived_at IS NULL`).all().map((row) => ({
    id: row.id, record: JSON.parse(row.recordJson || '{}')
  }));
  const profilesByInfluencer = new Map();
  for (const profile of database.prepare(`SELECT influencer_id AS influencerId, platform,
    normalized_username AS normalizedUsername FROM influencer_accounts`).all()) {
    const profiles = profilesByInfluencer.get(profile.influencerId) || [];
    profiles.push(profile);
    profilesByInfluencer.set(profile.influencerId, profiles);
  }
  const indexedRecords = records.map((item) => ({
    ...item, profiles: offerSheetProfiles(item.record, profilesByInfluencer.get(item.id) || [])
  }));
  const indexes = catalogIdentityIndexes(indexedRecords);
  const alreadyScheduled = new Set(database.prepare('SELECT influencer_id FROM public_visits WHERE schedule_id = ?')
    .all(scheduleId).map((row) => row.influencer_id));
  const seenInfluencerIds = new Set();
  return rows.map((row) => {
    const resolved = resolveCatalogUploadIdentity(row, indexes);
    const candidates = resolved.candidates;
    const match = candidates.length === 1 && !resolved.conflicting ? candidates[0] : null;
    let status = row.error ? 'invalid' : 'unmatched';
    let reason = row.error || 'لم يُعثر على تطابق. تحقق من Main_Username أو اليوزر الاجتماعي أو أضف رقم المؤثر الداخلي.';
    if (!row.error && resolved.conflicting) {
      status = 'ambiguous';
      reason = 'تختلف معرّفات الصف أو تطابق أكثر من معلن؛ راجع الصف يدويًا ولا تعتمد المطابقة تلقائيًا.';
    } else if (!row.error && match && seenInfluencerIds.has(match.id)) {
      status = 'duplicate';
      reason = 'المؤثر نفسه مكرر في الملف.';
    } else if (!row.error && match && alreadyScheduled.has(match.id)) {
      status = 'already-in-schedule';
      reason = 'المؤثر موجود بالفعل في جدول الزيارات.';
    } else if (!row.error && match) {
      status = 'matched';
      reason = '';
      seenInfluencerIds.add(match.id);
    }
    return {
      rowNumber: row.rowNumber,
      originalUsername: row.originalUsername || row.username || '',
      username: normalizedImportUsername(row.username || row.identityValues?.[0]?.username),
      date: row.date,
      startTime: row.startTime,
      endTime: row.endTime,
      influencerId: status === 'matched' ? match.id : '',
      name: match?.record?.Name || '',
      candidateInfluencers: candidates.map((candidate) => ({
        id: candidate.id,
        name: String(candidate.record.Name || ''),
        username: String(candidate.record.Main_Username || row.username)
      })),
      status,
      reason
    };
  });
}

function savePublicVisitImportPreview(preview) {
  const now = Date.now();
  for (const [id, entry] of publicVisitImportPreviews) if (entry.expiresAt <= now) publicVisitImportPreviews.delete(id);
  if (publicVisitImportPreviews.size >= 50) publicVisitImportPreviews.delete(publicVisitImportPreviews.keys().next().value);
  const id = randomBytes(16).toString('hex');
  publicVisitImportPreviews.set(id, { ...preview, expiresAt: now + 10 * 60 * 1000 });
  return id;
}

function saveCatalogImportPreview(preview) {
  const now = Date.now();
  for (const [id, entry] of catalogImportPreviews) if (entry.expiresAt <= now) catalogImportPreviews.delete(id);
  if (catalogImportPreviews.size >= 50) catalogImportPreviews.delete(catalogImportPreviews.keys().next().value);
  const id = randomBytes(16).toString('hex');
  catalogImportPreviews.set(id, { ...preview, expiresAt: now + 10 * 60 * 1000 });
  return id;
}

function previewCatalogUsernameUpload({ userId, catalogId, fileName, fileBase64 }) {
  const parsed = readUsernameSheetRows(fileName, fileBase64);
  const matched = matchCatalogUploadRows(parsed, catalogId);
  const previewId = saveCatalogImportPreview({
    userId, mode: 'usernames', catalogId, rows: matched.rows
  });
  const counts = Object.fromEntries([
    'matched', 'duplicate', 'unmatched', 'ambiguous', 'invalid', 'already-in-offer'
  ].map((status) => [status, matched.rows.filter((row) => row.status === status).length]));
  return {
    previewId,
    rows: matched.rows,
    counts,
    usernameColumn: matched.usernameColumn,
    ignoredColumns: matched.ignoredColumns,
    expiresInSeconds: 600
  };
}

function normalizeUsername(value) {
  return String(value ?? '').trim();
}

function normalizeEmail(value) {
  return String(value ?? '').trim().toLocaleLowerCase();
}

function validateEmail(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function asBoolean(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

function validateUsername(value) {
  return /^[\p{L}\p{M}\p{N}._ -]{3,32}$/u.test(value);
}

function validatePassword(value) {
  return typeof value === 'string' && value.length >= passwordMinLength && value.length <= passwordMaxLength;
}

function validateLoginPassword(value) {
  return typeof value === 'string' && value.length >= 3 && value.length <= passwordMaxLength;
}

async function derivePassword(password, salt) {
  return scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derivePassword(password, salt);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function checkPassword(password, user) {
  const salt = Buffer.from(user?.salt || '00112233445566778899aabbccddeeff', 'hex');
  const expected = Buffer.from(user?.password_hash || randomBytes(64).toString('hex'), 'hex');
  const actual = await derivePassword(password, salt);
  return actual.length === expected.length && timingSafeEqual(actual, expected) && Boolean(user);
}

async function verifyUserPassword(user, password) {
  if (!user?.id) return false;
  const stored = database.prepare('SELECT id, username, salt, password_hash, role, active FROM users WHERE id = ?')
    .get(user.id);
  return Boolean(stored?.active) && await checkPassword(password, stored);
}

function makeResetCode() {
  return String(randomInt(100000, 1000000));
}

function hashResetCode(code) {
  return createHash('sha256').update(String(code)).digest('hex');
}

function prepareResetResponse(code) {
  return {
    localCode: code,
    message: 'تم إنشاء رمز التحقق محليًا. لا يتوفر إرسال بريد إلكتروني في هذا الإصدار.'
  };
}

function issueSession(response, user) {
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, { userId: user.id, expiresAt: Date.now() + sessionDurationMs });
  response.setHeader('Set-Cookie', cookieHeader(token));
  return userView(user);
}

function normalizePhone(record) {
  const full = String(record.Full_Mobile_Number ?? '').trim();
  const toDigits = (value) => String(value ?? '')
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/\D/g, '');
  const rawCode = toDigits(record['Country Code']);
  const source = full || `${record['Country Code'] ?? ''}${record.Number ?? ''}`;
  let digits = toDigits(source);
  if (digits.startsWith('00')) digits = digits.slice(2);
  let dialCode = rawCode.startsWith('00') ? rawCode.slice(2) : rawCode;
  if (dialCode && digits.startsWith(dialCode)) digits = digits.slice(dialCode.length);
  if (digits.startsWith('0') && dialCode) digits = digits.slice(1);
  if (!dialCode) {
    const gulfCode = ['966', '965', '968', '971', '973', '974', '20', '967']
      .find((code) => digits.startsWith(code) && digits.length > code.length + 5);
    if (gulfCode) {
      dialCode = gulfCode;
      digits = digits.slice(gulfCode.length);
    } else if (digits.startsWith('05') && digits.length === 10) {
      dialCode = '966';
      digits = digits.slice(1);
    } else if (digits.startsWith('5') && digits.length === 9) {
      dialCode = '966';
    }
  }
  if (digits.startsWith('0')) digits = digits.slice(1);
  if (!dialCode || digits.length < 6 || digits.length > 12) return null;
  return `+${dialCode}${digits}`;
}

const importPhoneDialCodes = new Set(['966', '965', '968', '971', '973', '974', '20', '967']);
function importedPhoneDigits(record) {
  return normalizePhoneDigits(record?.Full_Mobile_Number || record?.Number);
}
function isMissingImportedPhone(record) {
  const digits = importedPhoneDigits(record);
  const dialCode = normalizePhoneDigits(record?.['Country Code']).replace(/^00/, '');
  const comparableDigits = digits.replace(/^00/, '');
  return !digits || digits.length < 7
    || Boolean(dialCode && comparableDigits === dialCode)
    || importPhoneDialCodes.has(comparableDigits);
}
function normalizeImportedPhone(record) {
  return isMissingImportedPhone(record) ? null : normalizePhone(record);
}

function normalizePhoneFields(record) {
  const toDigits = (value) => String(value ?? '')
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/\D/g, '');
  let dialCode = toDigits(record['Country Code']);
  if (dialCode.startsWith('00')) dialCode = dialCode.slice(2);
  let local = toDigits(record.Number);
  const sourceNumber = String(record.Number ?? '').trim();
  if (dialCode && local.startsWith(dialCode) &&
      (sourceNumber.startsWith('+') || sourceNumber.startsWith('00') || local.length > dialCode.length + 6)) {
    local = local.slice(dialCode.length);
  }
  if (dialCode && local.startsWith('0')) local = local.slice(1);
  if (dialCode) record['Country Code'] = `+${dialCode}`;
  if (local) record.Number = local;
  if (dialCode && local) record.Full_Mobile_Number = `+${dialCode}${local}`;
}

function normalizeImportedPhoneFields(record, input) {
  if (isMissingImportedPhone(input)) {
    record.Number = '';
    record.Full_Mobile_Number = '';
    return null;
  }
  const phoneDigits = importedPhoneDigits(input);
  const phoneKey = normalizeImportedPhone(input);
  if (!phoneKey) {
    if (phoneDigits.length >= 11 && phoneDigits.length <= 13) {
      record.Number = phoneDigits;
      record.Full_Mobile_Number = phoneDigits;
      return null;
    }
    throw new Error('invalid-phone');
  }
  const fullDigits = normalizePhoneDigits(phoneKey);
  let dialCode = normalizePhoneDigits(record['Country Code']).replace(/^00/, '');
  if (!dialCode || !fullDigits.startsWith(dialCode)) {
    dialCode = ['966', '965', '968', '971', '973', '974', '967', '20']
      .find((code) => fullDigits.startsWith(code)) || '';
  }
  if (!dialCode || fullDigits.length <= dialCode.length) throw new Error('invalid-phone');
  record['Country Code'] = `+${dialCode}`;
  record.Number = fullDigits.slice(dialCode.length);
  record.Full_Mobile_Number = phoneKey;
  return phoneKey;
}

function recordFingerprint(record) {
  const values = Object.entries(record)
    .filter(([key, value]) => key !== 'id' && String(value ?? '').trim() !== '')
    .map(([key, value]) => [String(key).trim(), String(value).trim()])
    .sort(([left], [right]) => left.localeCompare(right, 'en'));
  return JSON.stringify(values);
}

function stableRecordJson(record) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort((a, b) => a.localeCompare(b, 'en'))
        .map((key) => [key, normalize(value[key])]));
    }
    return value;
  };
  return JSON.stringify(normalize(record));
}

function hasSuppliedImportChanges(existing, canonicalInput, incoming) {
  for (const [key, value] of Object.entries(canonicalInput)) {
    if (key === 'Main_Username') continue;
    if (Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === '') continue;
    const normalizedValue = incoming[key] === undefined ? value : incoming[key];
    if (stableRecordJson(existing[key]) !== stableRecordJson(normalizedValue)) return true;
  }
  return false;
}

const phoneImportMatchPolicy = Object.freeze({ minimumScore: 0.7, minimumComparableFields: 2 });

function comparePhoneImportCandidate(incoming, savedRecord) {
  const comparisons = [];
  const evidence = new Set();
  const addComparison = (field, score, strong = false) => comparisons.push({ field, score, strong });
  const normalizedText = (value) => normalizedPhotoIdentityText(value);
  const compareTextField = (field, evidenceKey = '') => {
    const left = normalizedText(incoming[field]);
    const right = normalizedText(savedRecord[field]);
    if (!left || !right) return false;
    const equal = left === right;
    addComparison(field, equal ? 1 : 0, equal);
    if (equal && evidenceKey) evidence.add(evidenceKey);
    return equal;
  };
  const exactName = compareTextField('Name', 'name');
  const exactCountry = compareTextField('Country', 'country');
  const exactCity = compareTextField('City', 'city');
  let exactInterests = false;
  const incomingInterests = [...new Set(splitInterestValues(incoming.Interests).map(normalizeInterestKey).filter(Boolean))].sort();
  const savedInterests = [...new Set(splitInterestValues(savedRecord.Interests).map(normalizeInterestKey).filter(Boolean))].sort();
  if (incomingInterests.length && savedInterests.length) {
    const left = new Set(incomingInterests);
    const right = new Set(savedInterests);
    const overlap = [...left].filter((value) => right.has(value)).length;
    const score = overlap / new Set([...left, ...right]).size;
    exactInterests = score === 1;
    addComparison('Interests', score, exactInterests);
    if (exactInterests) evidence.add('classification');
  }
  for (const field of ['Full Classification', 'Classification']) {
    if (compareTextField(field, 'classification')) break;
  }

  let unchangedSocialUsername = false;
  for (const field of influencerImportAccountFields) {
    const incomingUsername = normalizedImportUsername(incoming[field.username]);
    const savedUsername = normalizedImportUsername(savedRecord[field.username]
      || field.aliases.map((alias) => savedRecord[alias]).find((value) => String(value || '').trim()));
    if (!incomingUsername || !savedUsername) continue;
    if (incomingUsername === savedUsername) {
      unchangedSocialUsername = true;
      addComparison(field.username, 1, true);
    }
  }
  if (unchangedSocialUsername) evidence.add('unchanged-social-account');

  for (const field of influencerImportAccountFields) {
    const incomingCount = parseImportedFollowerCount(incoming[field.followers]);
    const savedCount = parseImportedFollowerCount(savedRecord[field.followers]);
    if (incomingCount === null || savedCount === null) continue;
    const score = Math.max(0, 1 - Math.abs(incomingCount - savedCount) / Math.max(incomingCount, savedCount, 1));
    addComparison(field.followers, score);
  }

  const strongMatch = unchangedSocialUsername || (exactName && (exactCountry || exactCity || exactInterests));
  const score = comparisons.length
    ? comparisons.reduce((total, item) => total + item.score, 0) / comparisons.length
    : 0;
  return {
    score,
    comparableFields: comparisons.length,
    strongMatch,
    accepted: comparisons.length >= phoneImportMatchPolicy.minimumComparableFields
      && evidence.size >= 2 && score >= phoneImportMatchPolicy.minimumScore && strongMatch,
    evidence: [...evidence],
    reasons: comparisons.filter((item) => item.score === 1).map((item) => item.field)
  };
}

function resolveImportedIdentity(record, phoneKey, {
  accountOwners, recordsById, recordsByPhone, duplicatePhoneInFile = false
}) {
  const phoneCandidates = phoneKey ? [...(recordsByPhone.get(phoneKey) || [])] : [];
  const socialOwnerIds = new Set();
  for (const field of influencerImportAccountFields) {
    const username = normalizedImportUsername(record[field.username]
      || field.aliases.map((alias) => record[alias]).find((value) => String(value || '').trim()));
    if (!username) continue;
    for (const ownerId of accountOwners.get(`${field.platform}\0${username}`) || []) socialOwnerIds.add(ownerId);
  }
  if (socialOwnerIds.size > 1) return { reason: 'identity-conflict' };
  if (socialOwnerIds.size === 1) {
    const id = [...socialOwnerIds][0];
    const conflictingPhoneMatch = phoneCandidates.some((candidate) =>
      candidate.id !== id && comparePhoneImportCandidate(record, candidate.record).accepted);
    if (conflictingPhoneMatch) return { reason: 'identity-conflict' };
    return {
      existing: recordsById.get(String(id).toLowerCase()) || null,
      method: 'account'
    };
  }

  if (!phoneCandidates.length) return { existing: null, method: '' };
  const comparisons = phoneCandidates.map((candidate) => ({
    candidate,
    comparison: comparePhoneImportCandidate(record, candidate.record)
  })).sort((left, right) => right.comparison.score - left.comparison.score);
  const [best, second] = comparisons;
  const matches = comparisons.filter(({ comparison }) => comparison.accepted);
  const clearLead = !second || best.comparison.score - second.comparison.score >= 0.2;
  if (matches.length === 1 && matches[0] === best && clearLead) {
    return { existing: best.candidate, method: 'phone', comparison: best.comparison };
  }
  const incomingName = normalizedPhotoIdentityText(record.Name);
  const hasSocialAccount = influencerImportAccountFields.some((field) =>
    normalizedImportUsername(record[field.username]
      || field.aliases.map((alias) => record[alias]).find((value) => String(value || '').trim())));
  const distinctNewRowsSharingPhone = hasSocialAccount && incomingName
    && phoneCandidates.every((candidate) => candidate.importCreated
      && normalizedPhotoIdentityText(candidate.record.Name)
      && normalizedPhotoIdentityText(candidate.record.Name) !== incomingName);
  if (distinctNewRowsSharingPhone) return { existing: null, method: '' };
  if (phoneCandidates.length === 1 && !best.comparison.accepted) return { existing: null, method: '' };
  const bestComparison = best.comparison;
  return {
    reason: 'phone-match-needs-review',
    comparison: bestComparison,
    candidateCount: phoneCandidates.length,
    ambiguous: matches.length > 1 || phoneCandidates.length > 1 || duplicatePhoneInFile,
    candidates: comparisons.map(({ candidate, comparison }) => ({
      influencerId: candidate.id,
      name: String(candidate.record.Name || ''),
      score: comparison.score,
      evidence: comparison.evidence
    }))
  };
}

function previewInfluencerImport(rows, {
  allowSensitiveChanges = false, includeNameWarnings = false, batchId = ''
} = {}) {
  const savedRecords = database.prepare('SELECT id, record_json, phone_key, archived_at FROM influencers').all().map((row) => ({
    id: row.id, record: JSON.parse(row.record_json || '{}'), phoneKey: row.phone_key, archivedAt: row.archived_at
  }));
  const byId = new Map(savedRecords.map((record) => [record.id.toLowerCase(), record]));
  const recordsByPhone = new Map();
  const accountOwners = new Map();
  const accountsFor = (record) => influencerImportAccountFields.flatMap((field) =>
    influencerImportAccountValues(record, field).flatMap((value) => {
      const handle = normalizedImportUsername(value);
      return handle ? [[`${field.platform}\0${handle}`, field.platform]] : [];
    }));
  const addPhoneOwner = (phoneKey, owner) => {
    if (!phoneKey) return;
    const owners = recordsByPhone.get(phoneKey) || new Set();
    owners.add(owner);
    recordsByPhone.set(phoneKey, owners);
  };
  for (const saved of savedRecords) {
    addPhoneOwner(saved.phoneKey || normalizePhone(saved.record), saved);
    for (const [key] of accountsFor(saved.record)) {
      const owners = accountOwners.get(key) || new Set();
      owners.add(saved.id);
      accountOwners.set(key, owners);
    }
  }
  const duplicateRows = findDuplicateImportRows(rows);
  const duplicatePhones = findDuplicateImportPhoneRows(rows);
  const result = {
    total: rows.length, valid: 0, conflicts: 0, duplicates: 0, creates: 0, updates: 0,
    unchanged: 0, skipped: 0, matchedByPhone: 0, matchedByAccount: 0, matchedByMainUsername: 0,
    mainUsernameChanged: 0, mainUsernameChanges: [], needsReview: 0,
    sharedPhoneRows: [], usernameChanges: 0, importBlocked: false,
    issues: [], warnings: [], accountMatches: []
  };
  const registerAccountOwners = (record, id, remove = false) => {
    for (const [key] of accountsFor(record)) {
      const owners = accountOwners.get(key) || new Set();
      if (remove) owners.delete(id);
      else owners.add(id);
      if (owners.size) accountOwners.set(key, owners);
      else accountOwners.delete(key);
    }
  };
  const removePhoneOwner = (phoneKey, ownerId) => {
    if (!phoneKey) return;
    const owners = recordsByPhone.get(phoneKey);
    owners?.delete(ownerId);
    if (!owners?.size) recordsByPhone.delete(phoneKey);
  };
  for (const [index, input] of rows.entries()) {
    const row = importIssueRow(input, index);
    const reject = (reason, details = {}) => {
      result.conflicts += 1;
      if (influencerImportReviewReasons.has(reason)) result.needsReview += 1;
      else result.skipped += 1;
      result.issues.push({ row, reason, ...details });
    };
    const duplicate = duplicateRows.get(index);
    if (duplicate) {
      reject(duplicate.mainUsernames.length ? 'duplicate-main-username-in-file' : 'duplicate-account-in-file', {
        accounts: duplicate.accounts, mainUsernames: duplicate.mainUsernames
      });
      continue;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) { reject('invalid-row'); continue; }
    try {
      const canonicalInput = { ...input };
      const reference = importInfluencerReference(input);
      if (reference.type !== 'sheet-number') delete canonicalInput['Sheet Influencer ID'];
      for (const key of Object.keys(canonicalInput)) {
        if (influencerImportIdHeaders.has(normalizeImportHeader(key))
          || ['profileimageurl', 'profilepictureurl', 'avatarurl', 'imageurl', 'photourl'].includes(normalizeImportHeader(key))) {
          delete canonicalInput[key];
        }
      }
      for (const field of influencerImportAccountFields) {
        if (!String(canonicalInput[field.username] || '').trim()) {
          const alias = field.aliases.find((name) => String(canonicalInput[name] || '').trim());
          if (alias) canonicalInput[field.username] = canonicalInput[alias];
        }
      }
      const followerNormalization = normalizeImportedFollowerCounts(canonicalInput, index, input);
      Object.assign(canonicalInput, followerNormalization.record);
      result.warnings.push(...followerNormalization.warnings);
      const incoming = normalizedImportRecord(canonicalInput);
      const phoneKey = normalizePhone(incoming);
      const rowAccounts = accountsFor(incoming);
      if (reference.type === 'sheet-number') {
        incoming['Sheet Influencer ID'] = reference.value;
        canonicalInput['Sheet Influencer ID'] = reference.value;
      }
      let identity;
      if (reference.type === 'system-id') {
        const existingById = byId.get(reference.value);
        if (!existingById) {
          reject('unknown-record-id', { candidateCount: 0 });
          continue;
        }
        identity = { existing: existingById, method: 'record-id' };
      } else if (reference.type === 'invalid') {
        reject('invalid-record-id');
        continue;
      } else {
        identity = resolveImportedIdentity(incoming, phoneKey, {
        accountOwners, recordsById: byId, recordsByPhone,
        duplicatePhoneInFile: duplicatePhones.has(index)
        });
      }
      if (identity.reason) {
        reject(identity.reason, identity.comparison ? {
          matchScore: identity.comparison.score,
          matchReasons: identity.comparison.reasons,
          comparableFields: identity.comparison.comparableFields,
          candidateCount: identity.candidateCount,
          ambiguous: identity.ambiguous
        } : {});
        continue;
      }
      const existing = identity.existing || null;
      if (!existing && !rowAccounts.length && !phoneKey) { reject('missing-stable-identity'); continue; }
      if (existing && reference.type === 'system-id') {
        const conflictingAccounts = rowAccounts.flatMap(([key, platform]) =>
          [...(accountOwners.get(key) || [])]
            .filter((ownerId) => ownerId !== existing.id)
            .map((ownerId) => ({ platform, ownerId })));
        if (conflictingAccounts.length) {
          reject('identity-conflict', { conflictingAccounts });
          continue;
        }
      }
      const incomingName = normalizedPhotoIdentityText(incoming.Name);
      const existingName = normalizedPhotoIdentityText(existing?.record.Name);
      if (includeNameWarnings && incomingName && existingName && incomingName !== existingName) {
        result.warnings.push({ row, reason: 'اسم مختلف' });
      }
      if (existing?.archivedAt) {
        reject('archived-match-needs-restore'); continue;
      }
      const existingPhoneKey = existing?.phoneKey || (existing ? normalizePhone(existing.record) : null);
      if (existing && identity.method !== 'record-id' && phoneKey && existingPhoneKey && phoneKey !== existingPhoneKey) {
        reject('phone-number-changed-needs-review', { matchedByAccount: true });
        continue;
      }
      const changedUsername = existing && influencerImportAccountFields.some((field) => {
        const incomingUsername = normalizedImportUsername(incoming[field.username]
          || field.aliases.map((alias) => incoming[alias]).find((value) => String(value || '').trim()));
        const existingUsername = normalizedImportUsername(existing.record[field.username]
          || field.aliases.map((alias) => existing.record[alias]).find((value) => String(value || '').trim()));
        return Boolean(incomingUsername && existingUsername && incomingUsername !== existingUsername);
      });
      if (changedUsername) result.usernameChanges += 1;

      const sharedPhone = Boolean(phoneKey
        && (duplicatePhones.has(index)
          || [...(recordsByPhone.get(phoneKey) || [])].some((owner) => owner.id !== existing?.id)));
      const sharedPhoneMark = sharedPhone ? 'رقم مشترك' : '';
      if (sharedPhone) result.sharedPhoneRows.push(row);

      if (!existing) {
        if (sharedPhoneMark) incoming['Phone Shared'] = sharedPhoneMark;
        const derivation = deriveMainAccountFields(incoming, null, { includeChange: true });
        if (derivation.change.changed) {
          result.mainUsernameChanged += 1;
          result.mainUsernameChanges.push({
            row, influencerId: '', ...derivation.change, batchId, matchMethod: 'new'
          });
        }
        const suppliedMainUsername = normalizedImportUsername(canonicalInput.Main_Username);
        const computedMainUsername = normalizedImportUsername(incoming.Main_Username);
        if (suppliedMainUsername && suppliedMainUsername !== computedMainUsername) {
          result.warnings.push({
            row, reason: 'main-username-mismatch',
            suppliedMainUsername: String(canonicalInput.Main_Username || '').trim(),
            computedMainUsername: String(incoming.Main_Username || '').trim()
          });
        }
        result.valid += 1;
        result.creates += 1;
        const created = { id: `preview-${index}`, record: incoming, phoneKey, importCreated: true };
        byId.set(created.id, created);
        addPhoneOwner(phoneKey, created);
        registerAccountOwners(incoming, created.id);
        continue;
      }

      const merged = { ...existing.record };
      const mergeInput = { ...canonicalInput };
      delete mergeInput.Main_Username;
      if (identity.method === 'phone' && phoneKey === (existing.phoneKey || normalizePhone(existing.record))) {
        for (const key of ['Country Code', 'Number', 'Full_Mobile_Number']) delete mergeInput[key];
      }
      for (const [key, value] of Object.entries(mergeInput)) {
        if (['Name', 'Gender'].includes(key) && String(value ?? '').trim()
          && String(incoming[key] ?? '') !== String(existing.record[key] ?? '') && !allowSensitiveChanges) continue;
        const normalizedValue = incoming[key] === undefined ? value : incoming[key];
        if (Array.isArray(normalizedValue)) {
          if (normalizedValue.length) merged[key] = normalizedValue;
        } else if (String(normalizedValue ?? '').trim() !== '') merged[key] = normalizedValue;
      }
      if (sharedPhoneMark) merged['Phone Shared'] = sharedPhoneMark;
      const updatedRecord = normalizedImportRecord(merged);
      const derivation = deriveMainAccountFields(updatedRecord, existing.record, { includeChange: true });
      if (derivation.change.changed) {
        result.mainUsernameChanged += 1;
        result.mainUsernameChanges.push({
          row, influencerId: existing.id, ...derivation.change, batchId, matchMethod: identity.method
        });
      }
      const suppliedMainUsername = normalizedImportUsername(canonicalInput.Main_Username);
      const computedMainUsername = normalizedImportUsername(updatedRecord.Main_Username);
      if (suppliedMainUsername && suppliedMainUsername !== computedMainUsername) {
        result.warnings.push({
          row, reason: 'main-username-mismatch',
          suppliedMainUsername: String(canonicalInput.Main_Username || '').trim(),
          computedMainUsername: String(updatedRecord.Main_Username || '').trim()
        });
      }
      const nextPhoneKey = phoneKey || existingPhoneKey;
      result.valid += 1;
      if (identity.method === 'phone') result.matchedByPhone += 1;
      else result.matchedByAccount += 1;
      if (!existing.archivedAt
        && !hasSuppliedImportChanges(existing.record, mergeInput, incoming)
        && stableRecordJson(merged) === stableRecordJson(existing.record)
        && nextPhoneKey === existing.phoneKey) {
        result.unchanged += 1;
        result.duplicates += 1;
        continue;
      }
      result.updates += 1;
      registerAccountOwners(existing.record, existing.id, true);
      removePhoneOwner(existingPhoneKey, existing.id);
      existing.record = updatedRecord;
      existing.phoneKey = nextPhoneKey;
      addPhoneOwner(nextPhoneKey, existing);
      registerAccountOwners(updatedRecord, existing.id);
    } catch (error) {
      const reason = ['invalid-username', 'invalid-phone', 'invalid-follower-count'].includes(error.message)
        ? error.message : 'invalid-row';
      reject(reason);
    }
  }
  return result;
}

function normalizeRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('بيانات السجل غير صالحة.'), { status: 400 });
  const record = {};
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = String(rawKey).trim().slice(0, 150);
    if (!key || key === 'id') continue;
    if (['Interests', 'Unmapped Interests', 'Unmapped Content Update', 'Unmapped Language'].includes(key)) {
      record[key] = rawValue;
    } else {
      record[key] = String(rawValue ?? '').slice(0, 10000);
    }
  }
  const suppliedInterests = splitInterestValues(record.Interests);
  const interestSources = Array.isArray(record.Interests) || suppliedInterests.length
    ? suppliedInterests
    : [
      ...splitInterestValues(record['Full Classification']),
      ...splitInterestValues(record.Classification),
      ...['Categories 1', 'Categories 2', 'Categories 3', 'Categories 4'].flatMap((field) => splitInterestValues(record[field]))
    ];
  const interestValues = canonicalizeInterests(interestSources);
  const existingUnmappedInterests = canonicalizeInterests(record['Unmapped Interests']);
  record.Interests = [...new Set([...interestValues.interests, ...existingUnmappedInterests.interests])];
  record['Unmapped Interests'] = [...new Set([...existingUnmappedInterests.unmapped, ...interestValues.unmapped])];
  record['Full Classification'] = record.Interests.join(', ');
  delete record.Classification;
  for (let index = 1; index <= 4; index += 1) delete record[`Categories ${index}`];

  const contentUpdate = String(record['Content Update'] ?? '').trim();
  const normalizedContentUpdate = canonicalYesNo(record['Content Update']);
  const unmappedContentUpdate = splitInterestValues(record['Unmapped Content Update']);
  if (contentUpdate && !normalizedContentUpdate && !unmappedContentUpdate.includes(contentUpdate)) unmappedContentUpdate.push(contentUpdate);
  record['Content Update'] = normalizedContentUpdate;
  record['Unmapped Content Update'] = [...new Set(unmappedContentUpdate)];

  const language = String(record.language ?? '').trim();
  const normalizedLanguage = canonicalLanguage(record.language);
  const unmappedLanguages = splitInterestValues(record['Unmapped Language']);
  if (language && !normalizedLanguage && !unmappedLanguages.includes(language)) unmappedLanguages.push(language);
  record.language = normalizedLanguage;
  record['Unmapped Language'] = [...new Set(unmappedLanguages)];
  record.Main_Username = String(record.Main_Username ?? '').trim();
  const status = String(record['Influencer Status'] || '').trim().toLowerCase();
  record['Influencer Status'] = ['inactive', 'غير نشط'].includes(status) ? 'Inactive' : 'Active';
  normalizePhoneFields(record);
  return deriveInfluencerFields(record);
}

const interestCatalogMigrationKey = 'influencer-interest-catalog-v2';

async function migrateInterestCatalogAndClassification() {
  const tableExists = Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'interest_catalog'"
  ).get());
  const migrationValue = database.prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(interestCatalogMigrationKey)?.value;
  const rows = database.prepare('SELECT id, record_json FROM influencers').all();
  if (tableExists && migrationValue === 'complete') {
    refreshInterestNames(database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name));
    return;
  }
  if (rows.length) await createBackup(true);

  const candidates = [...influencerFieldOptions.interests];
  for (const row of rows) {
    const record = JSON.parse(row.record_json || '{}');
    candidates.push(
      ...splitInterestValues(record.Interests),
      ...splitInterestValues(record['Unmapped Interests']),
      ...['Categories 1', 'Categories 2', 'Categories 3', 'Categories 4']
        .flatMap((field) => splitInterestValues(record[field])),
      ...splitInterestValues(record.Classification),
      ...splitInterestValues(record['Full Classification'])
    );
  }
  const normalizedCandidates = new Map();
  for (const candidate of candidates) {
    const value = String(candidate || '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!value) continue;
    const alias = value.toLocaleLowerCase('en-US') === 'blogging' ? 'Bloging' : value;
    normalizedCandidates.set(normalizeInterestKey(alias), alias);
  }

  database.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS interest_catalog (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  try {
    const now = new Date().toISOString();
    const insertInterest = database.prepare(`INSERT INTO interest_catalog (id, name, normalized_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(normalized_name) DO NOTHING`);
    for (const [normalized, name] of normalizedCandidates) {
      insertInterest.run(randomBytes(16).toString('hex'), name, normalized, now, now);
    }
    refreshInterestNames(database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name));
    const updateRecord = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
    for (const row of rows) {
      const record = JSON.parse(row.record_json || '{}');
      const interests = [
        ...splitInterestValues(record.Interests),
        ...splitInterestValues(record['Unmapped Interests']),
        ...['Categories 1', 'Categories 2', 'Categories 3', 'Categories 4']
          .flatMap((field) => splitInterestValues(record[field])),
        ...splitInterestValues(record.Classification),
        ...splitInterestValues(record['Full Classification'])
      ];
      const normalized = normalizeRecord({ ...record, Interests: interests });
      updateRecord.run(JSON.stringify(normalized), row.id);
    }
    database.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, 'complete', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(interestCatalogMigrationKey, now);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function migrateInfluencerChoiceFields() {
  const rows = database.prepare('SELECT id, record_json FROM influencers').all();
  const updates = [];
  const review = [];
  for (const row of rows) {
    const record = normalizeRecord(JSON.parse(row.record_json || '{}'));
    const recordJson = JSON.stringify(record);
    if (recordJson !== row.record_json) updates.push({ id: row.id, recordJson });
    const unmappedInterests = splitInterestValues(record['Unmapped Interests']);
    const unmappedContentUpdate = splitInterestValues(record['Unmapped Content Update']);
    const unmappedLanguage = splitInterestValues(record['Unmapped Language']);
    if (unmappedInterests.length || unmappedContentUpdate.length || unmappedLanguage.length) {
      review.push({
        id: row.id,
        interests: unmappedInterests,
        contentUpdate: unmappedContentUpdate,
        language: unmappedLanguage
      });
    }
  }
  const report = {
    migration: 'influencer-choice-fields-v1',
    updatedRecords: updates.length,
    unresolvedRecords: review.length,
    unresolvedValues: review,
    updatedAt: new Date().toISOString()
  };
  const currentReport = database.prepare("SELECT value FROM app_settings WHERE key = 'influencer_choice_migration_review'").get()?.value || '';
  const update = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const item of updates) update.run(item.recordJson, item.id);
    if (!currentReport || updates.length) {
      database.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run('influencer_choice_migration_review', JSON.stringify(report), report.updatedAt);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  if (review.length) console.warn(`Influencer field migration retained ${review.length} record(s) with unmapped values; review app_settings.influencer_choice_migration_review.`);
}

function getDerivedInfluencerUpdates() {
  const rows = database.prepare('SELECT id, record_json FROM influencers').all();
  return rows.map((row) => {
    const record = normalizeRecord(JSON.parse(row.record_json || '{}'));
    const recordJson = JSON.stringify(record);
    return recordJson === row.record_json ? null : { id: row.id, recordJson };
  }).filter(Boolean);
}

function migrateDerivedInfluencerFields() {
  const updates = getDerivedInfluencerUpdates();
  if (!updates.length) return;
  const update = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const item of updates) update.run(item.recordJson, item.id);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

await migrateInterestCatalogAndClassification();
migrateInfluencerChoiceFields();
migrateDerivedInfluencerFields();

function getInfluencers() {
  return database.prepare('SELECT id, record_json FROM influencers WHERE archived_at IS NULL ORDER BY rowid DESC').all().map((row) => ({
    ...JSON.parse(row.record_json || '{}'),
    id: row.id
  }));
}

function influencerFilter(field, value) {
  return `normalized_filter('${field}', json_extract(i.record_json, '$."${field}"')) = ?`;
}

function buildInfluencerWhere(params, scope = 'database') {
  const clauses = [];
  const values = [];
  const query = String(params.get('q') || '').trim().replace(/^@/, '');
  if (query) {
    if (scope === 'lookup') {
      const accountQuery = query.replace(/^https?:\/\/[^/]+\/@?/i, '').split('/').filter(Boolean).pop() || query;
      const terms = ['Main_Username', 'Username I', 'Username T', 'Username'];
      const phoneQuery = normalizePhoneDigits(query);
      const phoneClause = phoneQuery.length >= 5
        ? ` OR instr(phone_digits(json_extract(i.record_json, '$."Full_Mobile_Number"')), ?) > 0
           OR instr(phone_digits(json_extract(i.record_json, '$."Number"')), ?) > 0`
        : '';
      clauses.push(`(${terms.map((field) => `instr(lower(CAST(json_extract(i.record_json, '$."${field}"') AS TEXT)), lower(?)) > 0`).join(' OR ')}${phoneClause})`);
      for (const _field of terms) values.push(accountQuery);
      if (phoneClause) values.push(phoneQuery, phoneQuery);
      clauses[clauses.length - 1] = `(${clauses[clauses.length - 1].slice(1, -1)} OR ${[
        'Username I', 'Username T', 'Username'
      ].map((field) => `account_username(json_extract(i.record_json, '$."${field}"')) = account_username(?)`).join(' OR ')})`;
      values.push(accountQuery, accountQuery, accountQuery);
    } else if (scope === 'campaign') {
      const terms = ['Name', 'Main_Username', 'Username I', 'Username T', 'Username'];
      clauses.push(`(${terms.map((field) => `instr(lower(CAST(json_extract(i.record_json, '$."${field}"') AS TEXT)), lower(?)) > 0`).join(' OR ')})`);
      for (const _field of terms) values.push(query);
    } else if ([...query].length >= 3) {
      const platformFields = params.get('platform') === 'Instagram' ? ['Username I']
        : params.get('platform') === 'TikTok' ? ['Username T']
          : params.get('platform') === 'Snapchat' ? ['Username']
            : ['Username I', 'Username T', 'Username'];
      clauses.push(`(i.id IN (SELECT influencer_id FROM influencer_search WHERE search_text LIKE ? ESCAPE '\\')
        OR ${platformFields.map((field) => `account_username(json_extract(i.record_json, '$."${field}"')) = account_username(?)`).join(' OR ')})`);
      values.push(`%${query.replace(/[\\%_]/g, '\\$&')}%`, ...platformFields.map(() => query));
    } else {
      clauses.push(`EXISTS (SELECT 1 FROM json_each(i.record_json) WHERE instr(lower(CAST(value AS TEXT)), lower(?)) > 0)`);
      values.push(query);
    }
  }

  if (params.get('status') === 'Archived') {
    clauses.push('i.archived_at IS NOT NULL');
  } else {
    clauses.push('i.archived_at IS NULL');
  }
  if (scope === 'database') {
    const previousCollaboration = params.get('previousCollaboration');
    const hasCollaboration = `EXISTS (SELECT 1 FROM influencer_collaborations ic
      WHERE ic.influencer_id = i.id AND ic.status != 'removed' AND ic.campaign_deleted_at IS NULL)`;
    if (previousCollaboration === 'yes') clauses.push(hasCollaboration);
    if (previousCollaboration === 'no') clauses.push(`NOT ${hasCollaboration}`);
  }

  if (scope === 'database' || scope === 'campaign') {
    const platform = params.get('platform') || '';
    const platformFields = { Instagram: 'Username I', TikTok: 'Username T', Snapchat: 'Username' };
    if (platformFields[platform]) {
      clauses.push(`trim(COALESCE(json_extract(i.record_json, '$."${platformFields[platform]}"'), '')) <> ''`);
    }
    const country = params.get('country') || '';
    if (country) {
      clauses.push(`country_iso(json_extract(i.record_json, '$."Country"')) = ?`);
      values.push(country);
    }
    for (const field of ['Area', 'City']) {
      const value = params.get(field.toLowerCase()) || '';
      if (value) {
        clauses.push(`normalized_filter('${field}', json_extract(i.record_json, '$."${field}"')) = normalized_filter('${field}', ?)`);
        values.push(value);
      }
    }
    const classification = params.get('classification') || '';
    if (classification) {
      clauses.push(`(EXISTS (SELECT 1 FROM json_each(i.record_json, '$."Interests"') selected
          WHERE lower(trim(CAST(selected.value AS TEXT))) = lower(trim(?)))
        OR lower(trim(json_extract(i.record_json, '$."Full Classification"'))) = lower(trim(?))
        OR EXISTS (SELECT 1 FROM json_each(i.record_json, '$."Unmapped Interests"') legacy WHERE lower(trim(CAST(legacy.value AS TEXT))) = lower(trim(?))))`);
      values.push(classification, classification, classification);
    }
    const tier = params.get('tier') || '';
    if (tier) {
      const tierFields = platform === 'Instagram' ? ['Followers Count I']
        : platform === 'TikTok' ? ['Followers Count T']
          : platform === 'Snapchat' ? ['Followers Count S']
            : ['Followers Count I', 'Followers Count T', 'Followers Count S'];
      clauses.push(`(${tierFields.map((field) => `follower_tier(json_extract(i.record_json, '$."${field}"')) = ?`).join(' OR ')})`);
      values.push(...tierFields.map(() => tier));
    }
    const followerFields = platform && { Instagram: ['Followers Count I'], TikTok: ['Followers Count T'], Snapchat: ['Followers Count S'] }[platform]
      ? { Instagram: ['Followers Count I'], TikTok: ['Followers Count T'], Snapchat: ['Followers Count S'] }[platform]
      : ['Followers Count I', 'Followers Count T', 'Followers Count S'];
    const minFollowers = params.get('minFollowers');
    const maxFollowers = params.get('maxFollowers');
    const followerCounts = followerFields.map((field) => `follower_count(json_extract(i.record_json, '$."${field}"'))`);
    const followerExpression = followerCounts.length === 1 ? followerCounts[0] : `MAX(${followerCounts.join(', ')})`;
    if (minFollowers && /^\d{1,10}$/.test(minFollowers)) {
      clauses.push(`${followerExpression} >= ?`);
      values.push(Number(minFollowers));
    }
    if (maxFollowers && /^\d{1,10}$/.test(maxFollowers)) {
      clauses.push(`${followerExpression} <= ?`);
      values.push(Number(maxFollowers));
    }
    for (const [field, param] of [
      ['Gender', 'gender'], ['Face Appearance', 'appearance'], ['Speak', 'speak'],
      ['Verified', 'verified'], ['Mawthouq', 'mawthouq'], ['Paid or Voucher', 'payment'],
      ['Content Update', 'contentUpdate'], ['language', 'language']
    ]) {
      const value = params.get(param) || '';
      if (value) {
        clauses.push(influencerFilter(field, value));
        values.push(normalizeFilter(field, value));
      }
    }
    const status = params.get('status') || '';
    if (status === 'Active') clauses.push(`COALESCE(json_extract(i.record_json, '$."Influencer Status"'), 'Active') <> 'Inactive'`);
    if (status === 'Inactive') clauses.push(`json_extract(i.record_json, '$."Influencer Status"') = 'Inactive'`);
    const workflow = params.get('workflow') || '';
    if (workflow) {
      clauses.push(`workflow_status(json_extract(i.record_json, '$."Workflow Status"')) = ?`);
      values.push(workflow);
    }
  }
  if (scope === 'database' || scope === 'catalog' || scope === 'campaign') {
    const requestedInterests = params.getAll('interest');
    if (requestedInterests.length) {
      const interests = requestedInterests.map((value) =>
        interestByNormalizedName.get(String(value).trim().normalize('NFKC').toLocaleLowerCase('en-US')) || ''
      );
      if (interests.some((value) => !value)) {
        clauses.push('0 = 1');
      } else {
        const membership = interests.map(() => 'lower(?)').join(', ');
        clauses.push(`(
          EXISTS (SELECT 1 FROM json_each(i.record_json, '$."Interests"') AS selected_interest
            WHERE lower(trim(CAST(selected_interest.value AS TEXT))) IN (${membership}))
          OR EXISTS (SELECT 1 FROM json_each(i.record_json, '$."Unmapped Interests"') AS legacy_interest
            WHERE lower(trim(CAST(legacy_interest.value AS TEXT))) IN (${membership}))
          )`);
          values.push(...interests, ...interests);
      }
    }
  }
  if (scope === 'campaign' && params.get('includeInactive') !== 'true') {
    clauses.push(`COALESCE(json_extract(i.record_json, '$."Influencer Status"'), 'Active') <> 'Inactive'`);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}

function influencerSortOrder(sort, scope = 'database') {
  if (scope !== 'database') return 'i.rowid DESC';
  if (sort === 'name-asc') return `json_extract(i.record_json, '$."Name"') COLLATE NOCASE ASC, i.rowid DESC`;
  if (sort === 'name-desc') return `json_extract(i.record_json, '$."Name"') COLLATE NOCASE DESC, i.rowid DESC`;
  const maxFollowers = `MAX(
    follower_count(json_extract(i.record_json, '$."Followers Count T"')),
    follower_count(json_extract(i.record_json, '$."Followers Count I"')),
    follower_count(json_extract(i.record_json, '$."Followers Count S"'))
  )`;
  if (sort === 'followers-asc') return `${maxFollowers} ASC, i.rowid DESC`;
  if (sort === 'followers-desc') return `${maxFollowers} DESC, i.rowid DESC`;
  return 'i.rowid DESC';
}

function getInfluencerPage(params, scope = 'database', { defaultPageSize = 50, maxPageSize = 100 } = {}) {
  const pageSize = Math.max(1, Math.min(maxPageSize, Number.parseInt(params.get('pageSize') || String(defaultPageSize), 10) || defaultPageSize));
  const requestedPage = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  const where = buildInfluencerWhere(params, scope);
  const count = Number(database.prepare(`SELECT COUNT(*) AS count FROM influencers i ${where.sql}`).get(...where.values).count);
  const pageCount = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(requestedPage, pageCount);
  const sort = influencerSortOrder(params.get('sort') || 'recent', scope);
  const rows = database.prepare(`
    SELECT i.id, i.record_json FROM influencers i ${where.sql}
    ORDER BY ${sort} LIMIT ? OFFSET ?
  `).all(...where.values, pageSize, (page - 1) * pageSize).map((row) => {
    const record = normalizeRecord(JSON.parse(row.record_json || '{}'));
    const derived = deriveMainAccountFields(record, record, { includeChange: true }).record;
    return { ...derived, id: row.id };
  });
  return { rows, total: count, page, pageSize, pageCount };
}

function getInfluencerCollaborationSummaries(ids) {
  if (!collaborationSchemaReady || !ids.length) return {};
  const placeholders = ids.map(() => '?').join(', ');
  const rows = database.prepare(`WITH ranked AS (
      SELECT influencer_id,
        COUNT(*) OVER (PARTITION BY influencer_id) AS campaignCount,
        SUM(CASE WHEN status = 'visit_confirmed' THEN 1 ELSE 0 END)
          OVER (PARTITION BY influencer_id) AS confirmedVisits,
        campaign_name AS lastCampaignName,
        ROW_NUMBER() OVER (PARTITION BY influencer_id
          ORDER BY (added_at IS NULL), added_at DESC, campaign_name COLLATE NOCASE) AS rowNumber
      FROM influencer_collaborations
      WHERE influencer_id IN (${placeholders}) AND status != 'removed' AND campaign_deleted_at IS NULL
    )
    SELECT influencer_id AS influencerId, campaignCount, confirmedVisits, lastCampaignName
    FROM ranked WHERE rowNumber = 1`).all(...ids);
  return Object.fromEntries(rows.map((row) => [row.influencerId, {
    campaignCount: Number(row.campaignCount),
    confirmedVisits: Number(row.confirmedVisits),
    lastCampaignName: row.lastCampaignName
  }]));
}

function getInfluencerPageMetadata(rows, includeNotes) {
  const ids = rows.map((row) => row.id);
  if (!ids.length) return {
    archivedIds: [], noteCounts: {}, notePreviews: {}, statusPreviews: {},
    collaborationSummaries: {}
  };
  const placeholders = ids.map(() => '?').join(', ');
  const archivedIds = database.prepare(`SELECT id FROM influencers WHERE archived_at IS NOT NULL AND id IN (${placeholders})`)
    .all(...ids).map((row) => row.id);
  const collaborationSummaries = getInfluencerCollaborationSummaries(ids);
  if (!includeNotes) {
    return { archivedIds, noteCounts: {}, notePreviews: {}, statusPreviews: {}, collaborationSummaries };
  }
  const statusPreviews = Object.fromEntries(database.prepare(`SELECT h.influencer_id, h.reason, h.status
      FROM influencer_status_history h
      WHERE h.influencer_id IN (${placeholders})
        AND h.id = (SELECT latest.id FROM influencer_status_history latest
          WHERE latest.influencer_id = h.influencer_id ORDER BY latest.changed_at DESC, latest.id DESC LIMIT 1)`)
    .all(...ids).map((row) => [row.influencer_id, { reason: row.reason, status: row.status }]));
  const noteCounts = Object.fromEntries(database.prepare(`SELECT influencer_id, COUNT(*) AS count
      FROM influencer_advertiser_notes WHERE deleted_at IS NULL AND influencer_id IN (${placeholders})
      GROUP BY influencer_id`).all(...ids).map((row) => [row.influencer_id, Number(row.count)]));
  const notePreviews = Object.fromEntries(database.prepare(`SELECT n.influencer_id, n.note_text AS noteText
      FROM influencer_advertiser_notes n
      WHERE n.deleted_at IS NULL AND n.influencer_id IN (${placeholders})
        AND n.created_at = (SELECT MAX(recent.created_at) FROM influencer_advertiser_notes recent
          WHERE recent.influencer_id = n.influencer_id AND recent.deleted_at IS NULL)`)
    .all(...ids).map((row) => [row.influencer_id, row.noteText]));
  return { archivedIds, noteCounts, notePreviews, statusPreviews, collaborationSummaries };
}

function getInfluencerFilterOptions() {
  const fields = ['Country', 'Area', 'City', 'Gender', 'Face Appearance', 'Speak', 'Verified', 'Mawthouq', 'Paid or Voucher', 'Content Update', 'language'];
  const values = Object.fromEntries(fields.map((field) => [field, database.prepare(
    `SELECT DISTINCT json_extract(record_json, '$."${field}"') AS value FROM influencers
     WHERE trim(COALESCE(json_extract(record_json, '$."${field}"'), '')) <> '' ORDER BY value COLLATE NOCASE`
  ).all().map((row) => String(row.value))]));
  values['Content Update'] = [...influencerFieldOptions.yesNo];
  values.language = [...influencerFieldOptions.languages];
  const interests = database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name);
  return {
    values,
    interests,
    languages: [...influencerFieldOptions.languages],
    yesNo: [...influencerFieldOptions.yesNo],
    classifications: interests,
    tiers: [...followerTiers],
    locations: database.prepare(`SELECT DISTINCT
      json_extract(record_json, '$."Country"') AS country,
      json_extract(record_json, '$."Area"') AS area,
      json_extract(record_json, '$."City"') AS city
      FROM influencers WHERE trim(COALESCE(json_extract(record_json, '$."Country"'), '')) <> ''
        OR trim(COALESCE(json_extract(record_json, '$."Area"'), '')) <> ''
        OR trim(COALESCE(json_extract(record_json, '$."City"'), '')) <> ''`).all()
      .map(({ country, area, city }) => ({ country: String(country || ''), area: String(area || ''), city: String(city || '') }))
  };
}

function validateInterestName(value) {
  const name = String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!name || name.length > 100 || /[,،;؛|\r\n]/u.test(name)) {
    throw Object.assign(new Error('اسم الاهتمام مطلوب، وبحد أقصى 100 حرف، ولا يقبل فواصل.'), { status: 400 });
  }
  return { name, normalizedName: normalizeInterestKey(name) };
}

function renameInterest(id, name, normalizedName) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const current = database.prepare('SELECT id, name FROM interest_catalog WHERE id = ?').get(id);
    if (!current) throw Object.assign(new Error('الاهتمام غير موجود.'), { status: 404 });
    const conflict = database.prepare('SELECT id FROM interest_catalog WHERE normalized_name = ? AND id <> ?')
      .get(normalizedName, id);
    if (conflict) throw Object.assign(new Error('يوجد اهتمام بالاسم نفسه.'), { status: 409 });
    const now = new Date().toISOString();
    database.prepare('UPDATE interest_catalog SET name = ?, normalized_name = ?, updated_at = ? WHERE id = ?')
      .run(name, normalizedName, now, id);
    refreshInterestNames(database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name));
    const rows = database.prepare('SELECT id, record_json FROM influencers').all();
    const updateRecord = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
    for (const row of rows) {
      const record = JSON.parse(row.record_json || '{}');
      const interests = splitInterestValues(record.Interests).map((value) =>
        normalizeInterestKey(value) === normalizeInterestKey(current.name) ? name : value);
      if (JSON.stringify(interests) === JSON.stringify(record.Interests || [])) continue;
      const updated = normalizeRecord({ ...record, Interests: interests });
      updateRecord.run(JSON.stringify(updated), row.id);
    }
    database.exec('COMMIT');
    return { id, name };
  } catch (error) {
    database.exec('ROLLBACK');
    refreshInterestNames(database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name));
    throw error;
  }
}

function getInfluencerStats() {
  const totals = database.prepare(`SELECT COUNT(*) AS total,
    COUNT(DISTINCT NULLIF(lower(ltrim(trim(COALESCE(
      NULLIF(trim(json_extract(record_json, '$."Username I"')), ''),
      NULLIF(trim(json_extract(record_json, '$."Instagram_Username"')), ''),
      NULLIF(trim(json_extract(record_json, '$."Instagram"')), '')
    )), '@')), '')) AS instagram,
    COUNT(DISTINCT NULLIF(lower(ltrim(trim(COALESCE(
      NULLIF(trim(json_extract(record_json, '$."Username T"')), ''),
      NULLIF(trim(json_extract(record_json, '$."TikTok_Username"')), ''),
      NULLIF(trim(json_extract(record_json, '$."TikTok"')), '')
    )), '@')), '')) AS tiktok,
    SUM(CASE WHEN trim(COALESCE(json_extract(record_json, '$."Username"'), '')) <> '' THEN 1 ELSE 0 END) AS snapchat,
    COUNT(DISTINCT NULLIF(lower(ltrim(trim(COALESCE(
      NULLIF(trim(json_extract(record_json, '$."Username"')), ''),
      NULLIF(trim(json_extract(record_json, '$."Username S"')), ''),
      NULLIF(trim(json_extract(record_json, '$."Snapchat_Username"')), ''),
      NULLIF(trim(json_extract(record_json, '$."Snapchat"')), '')
    )), '@')), '')) AS snapchatAccounts,
    SUM(CASE WHEN lower(trim(COALESCE(json_extract(record_json, '$."Gender"'), ''))) IN ('female', '\u0623\u0646\u062b\u0649', '\u0627\u0646\u062b\u0649') THEN 1 ELSE 0 END) AS female,
    SUM(CASE WHEN lower(trim(COALESCE(json_extract(record_json, '$."Gender"'), ''))) IN ('male', '\u0630\u0643\u0631') THEN 1 ELSE 0 END) AS male,
    SUM(CASE WHEN lower(trim(COALESCE(json_extract(record_json, '$."Verified"'), ''))) IN ('yes', 'true', 'نعم', '1') THEN 1 ELSE 0 END) AS verified,
    SUM(CASE WHEN lower(trim(COALESCE(json_extract(record_json, '$."Mawthouq"'), ''))) IN ('yes', 'true', 'نعم', '1') THEN 1 ELSE 0 END) AS mawthouq,
    COUNT(DISTINCT NULLIF(lower(trim(json_extract(record_json, '$."City"'))), '')) AS cities
    FROM influencers WHERE archived_at IS NULL`).get();
  const locations = database.prepare(`SELECT
    CASE WHEN trim(COALESCE(json_extract(record_json, '$."Country"'), '')) = '' THEN trim(json_extract(record_json, '$."City"'))
    ELSE trim(json_extract(record_json, '$."City"')) || ' · ' || trim(json_extract(record_json, '$."Country"')) END AS label,
    COUNT(*) AS count FROM influencers
    WHERE archived_at IS NULL AND trim(COALESCE(json_extract(record_json, '$."City"'), '')) <> ''
    GROUP BY label ORDER BY count DESC, label LIMIT 5`).all();
  const tiers = database.prepare(`SELECT label, COUNT(*) AS count FROM (
    SELECT follower_tier(json_extract(record_json, '$."Followers Count I"')) AS label FROM influencers WHERE archived_at IS NULL
    UNION ALL SELECT follower_tier(json_extract(record_json, '$."Followers Count T"')) FROM influencers WHERE archived_at IS NULL
    UNION ALL SELECT follower_tier(json_extract(record_json, '$."Followers Count S"')) FROM influencers WHERE archived_at IS NULL
  ) WHERE label <> '' GROUP BY label
  ORDER BY CASE label WHEN 'Nano' THEN 1 WHEN 'Micro' THEN 2 WHEN 'Macro' THEN 3 WHEN 'Semi Mega' THEN 4 WHEN 'Mega' THEN 5 ELSE 6 END`).all();
  const categories = database.prepare(`SELECT label, COUNT(*) AS count FROM (
    SELECT trim(CAST(interest.value AS TEXT)) AS label
      FROM influencers i, json_each(i.record_json, '$."Interests"') AS interest WHERE i.archived_at IS NULL
    UNION ALL
    SELECT trim(CAST(interest.value AS TEXT)) AS label
      FROM influencers i, json_each(i.record_json, '$."Unmapped Interests"') AS interest WHERE i.archived_at IS NULL
  ) WHERE label <> '' GROUP BY label ORDER BY count DESC, label LIMIT 6`).all();
  const classifications = categories;
  const genders = database.prepare(`SELECT CASE
      WHEN lower(trim(json_extract(record_json, '$."Gender"'))) IN ('female', 'أنثى', 'انثى') THEN 'أنثى'
      WHEN lower(trim(json_extract(record_json, '$."Gender"'))) IN ('male', 'ذكر') THEN 'ذكر'
      ELSE trim(json_extract(record_json, '$."Gender"')) END AS label, COUNT(*) AS count
    FROM influencers WHERE archived_at IS NULL AND trim(COALESCE(json_extract(record_json, '$."Gender"'), '')) <> ''
    GROUP BY label ORDER BY count DESC, label`).all();
  const paymentModes = database.prepare(`SELECT CASE
      WHEN lower(trim(json_extract(record_json, '$."Paid or Voucher"'))) IN ('both', 'كلاهما', 'الاثنان') THEN 'Both'
      WHEN lower(trim(json_extract(record_json, '$."Paid or Voucher"'))) IN ('voucher', 'قسيمة', 'coupon') THEN 'Voucher'
      WHEN lower(trim(json_extract(record_json, '$."Paid or Voucher"'))) IN ('paid', 'مدفوع', 'cash') THEN 'Paid'
      ELSE trim(json_extract(record_json, '$."Paid or Voucher"')) END AS label, COUNT(*) AS count
    FROM influencers WHERE archived_at IS NULL AND trim(COALESCE(json_extract(record_json, '$."Paid or Voucher"'), '')) <> ''
    GROUP BY label ORDER BY count DESC, label`).all();
  const recent = database.prepare('SELECT id, record_json FROM influencers WHERE archived_at IS NULL ORDER BY rowid DESC LIMIT 4').all().map((row) => ({
    ...JSON.parse(row.record_json), id: row.id
  }));
  return {
    total: Number(totals.total || 0), instagram: Number(totals.instagram || 0),
    tiktok: Number(totals.tiktok || 0), snapchat: Number(totals.snapchat || 0),
    snapchatAccounts: Number(totals.snapchatAccounts || 0),
    female: Number(totals.female || 0), male: Number(totals.male || 0),
    verified: Number(totals.verified || 0), mawthouq: Number(totals.mawthouq || 0), cities: Number(totals.cities || 0),
    classifications, locations, tiers, categories, genders, paymentModes, recent
  };
}

function getInfluencersByIds(ids) {
  const allIds = [...new Set(ids.map((id) => String(id)))];
  const uniqueIds = allIds.filter((id) => /^[a-f0-9]{32}$/i.test(id));
  const rows = [];
  for (let start = 0; start < uniqueIds.length; start += 500) {
    const batch = uniqueIds.slice(start, start + 500);
    if (!batch.length) continue;
    rows.push(...database.prepare(`SELECT id, record_json FROM influencers WHERE id IN (${batch.map(() => '?').join(',')})`).all(...batch));
  }
  const records = rows.map((row) => {
    const record = normalizeRecord(JSON.parse(row.record_json || '{}'));
    const derived = deriveMainAccountFields(record, record, { includeChange: true }).record;
    return { ...derived, id: row.id };
  });
  const foundIds = new Set(records.map((record) => record.id));
  return { rows: records, missingIds: allIds.filter((id) => !foundIds.has(id)) };
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

const presentationFieldKeys = new Set([
  'name', 'profileImage', 'platform', 'username', 'visitDate', 'visitTime',
  'visitCity', 'visitBranch', 'visitAddress', 'followers', 'price',
  'recipientName', 'recipientPhone', 'courierContact', 'deliveryCity',
  'deliveryDistrict', 'deliveryAddress', 'deliveryMapLink', 'orderDetails',
  'shippingStatus', 'deliveryNotes', 'giftDetails'
]);

function normalizedPresentationDate(value) {
  const date = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date ? date : '';
}

function normalizedPresentationTime(value) {
  const match = String(value || '').match(/^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : '';
}

function riyadhClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function completedPresentationVisits(rows) {
  return rows.filter((row) => row.visitStatus === 'completed'
    || (!row.visitStatus && row.visitedAt)).length;
}

function normalizePublicVisitInput(value) {
  const rawDate = String(value?.date ?? value?.visitDate ?? '').trim();
  const rawStart = String(value?.startTime ?? value?.visitTime ?? '').trim();
  const rawEnd = String(value?.endTime ?? '').trim();
  const date = rawDate ? normalizedPresentationDate(rawDate) : '';
  const startTime = rawStart ? normalizedPresentationTime(rawStart) : '';
  const endTime = rawEnd ? normalizedPresentationTime(rawEnd) : '';
  if ((rawDate && !date) || (rawStart && !startTime) || (rawEnd && !endTime)) {
    throw Object.assign(new Error('تاريخ أو وقت الزيارة غير صالح.'), { status: 400 });
  }
  if (Boolean(date) !== Boolean(startTime) || (endTime && !startTime)) {
    throw Object.assign(new Error('أدخل التاريخ ووقت البداية معًا، أو اتركها فارغة لجدولتها لاحقًا.'), { status: 400 });
  }
  if (endTime && endTime <= startTime) {
    throw Object.assign(new Error('يجب أن يكون وقت النهاية بعد وقت البداية.'), { status: 400 });
  }
  return { date: date || null, startTime: startTime || null, endTime: endTime || null };
}

function visitInfluencerIdentity(record) {
  const accounts = [
    { platform: 'Instagram', username: String(record['Username I'] || '').trim() },
    { platform: 'TikTok', username: String(record['Username T'] || '').trim() },
    { platform: 'Snapchat', username: String(record.Username || '').trim() }
  ].filter((account) => account.username);
  const mainUsername = String(record.Main_Username || '').trim();
  const normalizedMain = normalizedImportUsername(mainUsername);
  const preferred = accounts.find((account) => normalizedImportUsername(account.username) === normalizedMain)
    || accounts.find((account) => account.platform === normalizeImportPlatform(record['Best Platform']))
    || accounts[0];
  return {
    name: String(record.Name || ''),
    username: mainUsername || preferred?.username || '',
    platform: preferred?.platform || normalizeImportPlatform(record['Best Platform']) || ''
  };
}

function distanceMetersBetween(latitudeA, longitudeA, latitudeB, longitudeB) {
  const radians = (value) => value * Math.PI / 180;
  const latitudeDifference = radians(latitudeB - latitudeA);
  const longitudeDifference = radians(longitudeB - longitudeA);
  const factor = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(radians(latitudeA)) * Math.cos(radians(latitudeB))
    * Math.sin(longitudeDifference / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(factor), Math.sqrt(1 - factor)));
}

function newPublicVisitCheckinCredentials() {
  if (!linkEncryptionKey) return null;
  const token = randomBytes(32).toString('base64url');
  return { tokenHash: tokenHash(token), linkCiphertext: encryptLinkToken(token) };
}

function insertPublicVisit({
  id, scheduleId, influencerId, date, startTime, endTime, branchName = '', internalNotes = '', now
}) {
  if (!visitQrSchemaReady) {
    const result = database.prepare(`INSERT OR IGNORE INTO public_visits
      (id, schedule_id, influencer_id, visit_date, start_time, end_time, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, scheduleId, influencerId, date, startTime, endTime, now, now);
    return { inserted: Boolean(result.changes), qrIssued: false, codeRequired: Boolean(date && startTime) };
  }
  const credentials = date && startTime ? newPublicVisitCheckinCredentials() : null;
  const result = database.prepare(`INSERT OR IGNORE INTO public_visits
    (id, schedule_id, influencer_id, visit_date, start_time, end_time,
     branch_name, internal_notes, qr_token_hash, qr_link_ciphertext, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, scheduleId, influencerId, date, startTime, endTime, branchName, internalNotes,
      credentials?.tokenHash || null, credentials?.linkCiphertext || null, now, now);
  return {
    inserted: Boolean(result.changes),
    qrIssued: Boolean(result.changes && credentials),
    codeRequired: Boolean(date && startTime)
  };
}

function publicVisitCheckinUrl(request, token) {
  const socketAddress = String(request.socket.remoteAddress || '').trim().replace(/^::ffff:/, '');
  const isTrustedProxy = trustedProxies.has(socketAddress);
  const forwardedProtocol = isTrustedProxy
    ? String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    : '';
  const protocol = forwardedProtocol === 'https' || request.socket.encrypted ? 'https:' : 'http:';
  const host = String(request.headers.host || '');
  let origin = publicBaseUrl;
  try {
    if (!origin) {
      const parsed = new URL(`${protocol}//${host}`);
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('Invalid public host.');
      }
      origin = parsed.origin;
    }
  } catch {
    throw Object.assign(new Error('تعذر تكوين رابط QR من عنوان التطبيق الحالي.'), { status: 503 });
  }
  if (isProduction && (!isTrustedProxy || forwardedProtocol !== 'https' || !allowedOrigins.has(origin))) {
    throw Object.assign(new Error('إعداد عنوان HTTPS الموثوق للروابط العامة غير مكتمل.'), { status: 503 });
  }
  const url = `${origin}/visit-checkin/${token}`;
  if (Buffer.byteLength(url, 'utf8') > 271) {
    throw Object.assign(new Error('عنوان التطبيق طويل جدًا لإنشاء QR صالح.'), { status: 503 });
  }
  return url;
}

function visitDeviceType(userAgent) {
  const agent = String(userAgent || '');
  if (/ipad|tablet/i.test(agent)) return 'tablet';
  if (/mobile|android|iphone|ipod/i.test(agent)) return 'mobile';
  if (agent) return 'desktop';
  return 'unknown';
}

function escapeXmlText(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
  })[character]);
}

function visitQrCardSvg(visit, clientLabel, checkinUrl) {
  const date = visit.date
    ? new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    }).format(new Date(`${visit.date}T12:00:00+03:00`))
    : '';
  const formatTime = (time) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(new Date(`${visit.date}T${time}:00+03:00`));
  const appointment = visit.endTime
    ? `${formatTime(visit.startTime)} – ${formatTime(visit.endTime)}`
    : formatTime(visit.startTime);
  const qr = createQrSvg(checkinUrl).toString('utf8');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="740" height="620" viewBox="0 0 740 620" direction="rtl"><rect width="100%" height="100%" fill="#fff"/><text x="370" y="46" text-anchor="middle" font-family="Cairo,sans-serif" font-size="26" font-weight="700" fill="#14232D">${escapeXmlText(visit.name)}</text><text x="370" y="82" text-anchor="middle" font-family="Cairo,sans-serif" font-size="20" fill="#14232D">${escapeXmlText(clientLabel)}</text><text x="370" y="116" text-anchor="middle" font-family="Cairo,sans-serif" font-size="18" fill="#14232D">${escapeXmlText(date)} · ${escapeXmlText(appointment)}</text><svg x="175" y="140" width="390" height="390" viewBox="0 0 65 65">${qr.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</svg></svg>`;
}

function addPublicVisitCheckinAttempt(address, now = Date.now()) {
  const previous = publicVisitCheckinAttempts.get(address) || [];
  const recent = previous.filter((timestamp) => now - timestamp < publicVisitCheckinWindowMs);
  if (recent.length >= publicVisitCheckinLimit) {
    publicVisitCheckinAttempts.set(address, recent);
    return false;
  }
  recent.push(now);
  publicVisitCheckinAttempts.set(address, recent);
  if (publicVisitCheckinAttempts.size > 20000) {
    for (const [key, timestamps] of publicVisitCheckinAttempts) {
      if (!timestamps.some((timestamp) => now - timestamp < publicVisitCheckinWindowMs)) {
        publicVisitCheckinAttempts.delete(key);
      }
    }
  }
  return true;
}

function recordPublicVisitChange({
  visitId, eventType, user, eventAt, reason = '',
  oldVisit = null, newVisit = null, oldStatus = '', newStatus = ''
}) {
  database.prepare(`INSERT INTO public_visit_change_history
    (id, visit_id, event_type, old_date, old_start_time, old_end_time, new_date,
     new_start_time, new_end_time, old_status, new_status, reason,
     actor_user_id, actor_username, event_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomBytes(16).toString('hex'), visitId, eventType,
      oldVisit?.date || null, oldVisit?.startTime || null, oldVisit?.endTime || null,
      newVisit?.date || null, newVisit?.startTime || null, newVisit?.endTime || null,
      oldStatus || null, newStatus || null, reason,
      user?.id || null, user?.username || 'system', eventAt);
}

function publicVisitSchedule(token) {
  const schedule = database.prepare(`SELECT s.id, s.title,
      s.client_name AS clientName, s.client_company AS clientCompany
    FROM public_visit_schedules s
    WHERE s.token_hash = ? AND s.active = 1 AND s.status = 'published'`).get(tokenHash(token));
  if (!schedule) return null;
  const confirmationFields = visitQrSchemaReady
    ? ', v.confirmed_at AS confirmedAt'
    : ', NULL AS confirmedAt';
  const visits = database.prepare(`SELECT v.visit_date AS visitDate, v.start_time AS startTime,
      v.end_time AS endTime, v.status_override AS statusOverride${confirmationFields},
      v.influencer_id AS influencerId, image.content_hash AS profileImageHash,
      i.record_json AS recordJson
    FROM public_visits v JOIN influencers i ON i.id = v.influencer_id
    LEFT JOIN influencer_profile_images image ON image.influencer_id = i.id
    WHERE v.schedule_id = ? AND v.visit_date IS NOT NULL AND v.start_time IS NOT NULL
      AND i.archived_at IS NULL
    ORDER BY v.visit_date, v.start_time, i.rowid`).all(schedule.id).map((row) => {
    const record = JSON.parse(row.recordJson || '{}');
    const identity = visitInfluencerIdentity(record);
    const instagram = publicOfferAccount(record, 'Username I', 'Followers Count I');
    const tiktok = publicOfferAccount(record, 'Username T', 'Followers Count T');
    const snapchat = publicOfferAccount(record, 'Username', 'Followers Count S');
    return {
      ...identity,
      profileImage: row.profileImageHash ? `/profile-images/${row.influencerId}?v=${row.profileImageHash.slice(0, 12)}` : profileImageSourceUrl(record),
      placeholderImage: profilePlaceholderUrl(record),
      instagramUsername: instagram.username, instagramFollowers: instagram.followers,
      tiktokUsername: tiktok.username, tiktokFollowers: tiktok.followers,
      snapchatUsername: snapchat.username, snapchatFollowers: snapchat.followers,
      details: sanitizeClientRecord(record, { showCity: true, showDetails: false }),
      date: row.visitDate, startTime: row.startTime,
      endTime: row.endTime || '', status: publicVisitState({
        visit_date: row.visitDate, start_time: row.startTime, end_time: row.endTime,
        status_override: row.statusOverride, confirmed_at: row.confirmedAt
      }),
      ...(row.confirmedAt ? { confirmedAt: row.confirmedAt } : {})
    };
  });
  return {
    timezone: 'Asia/Riyadh', title: schedule.title,
    clientName: schedule.clientName, clientCompany: schedule.clientCompany, visits
  };
}

function publicInfluencerQrAppointments(influencerId, now) {
  const scheduleVisits = database.prepare(`SELECT v.id AS visitId, v.visit_date AS visitDate,
      v.start_time AS visitTime, v.end_time AS visitEndTime, v.branch_name AS branchName,
      v.confirmed_at AS confirmedAt, v.status_override AS statusOverride,
      s.title AS placeName, s.campaign_id AS campaignId,
      c.company_name AS companyName, s.client_company AS clientCompany
    FROM public_visits v
    JOIN public_visit_schedules s ON s.id = v.schedule_id
    LEFT JOIN campaigns c ON c.id = s.campaign_id
    WHERE v.influencer_id = ? AND s.active = 1 AND s.status = 'published'
      AND v.visit_date IS NOT NULL AND v.start_time IS NOT NULL
      AND v.visit_date >= ?
      AND COALESCE(v.status_override, '') != 'cancelled'
    ORDER BY v.visit_date, v.start_time, v.id`    ).all(influencerId, now.date);
  const unifiedVisits = database.prepare(`SELECT v.id AS visitId, v.visit_date AS visitDate,
      v.start_time AS visitTime, v.end_time AS visitEndTime, v.place_name AS placeName,
      v.visit_branch AS branchName, v.visit_city AS city, v.confirmed_at AS confirmedAt,
      v.status_override AS statusOverride, o.brand_snapshot_json AS brandSnapshotJson,
      o.brand_id AS brandId, o.client_name AS clientName, o.company_name AS companyName
    FROM client_offer_visits v
    JOIN client_offers o ON o.id = v.offer_id
    JOIN client_catalogs c ON c.id = v.offer_id
    WHERE v.influencer_id = ? AND o.status = 'published'
      AND c.active = 1 AND c.link_status = 'active'
      AND (c.expires_at IS NULL OR c.expires_at > ?)
      AND v.visit_date IS NOT NULL AND v.start_time IS NOT NULL
      AND v.visit_date >= ?
      AND COALESCE(v.status_override, '') != 'cancelled'
    ORDER BY v.visit_date, v.start_time, v.id`).all(influencerId, new Date().toISOString(), now.date);
  const presentationVisits = database.prepare(`SELECT
      ct.campaign_id AS campaignId, ct.influencer_id AS influencerId,
      ct.visit_date AS visitDate, ct.visit_time AS visitTime,
      ct.visit_branch AS branchName, ct.visit_address AS visitAddress,
      ct.visit_city AS city, c.campaign_name AS campaignName,
      c.company_name AS companyName
    FROM campaign_targets ct
    JOIN campaigns c ON c.id = ct.campaign_id
    WHERE ct.influencer_id = ? AND ct.execution_type = 'visit'
      AND ct.visit_date IS NOT NULL AND ct.visit_time IS NOT NULL
      AND ct.visit_date >= ?
      AND COALESCE(ct.visit_status, '') != 'cancelled'
      AND COALESCE(ct.visit_status, '') != 'completed'
      AND EXISTS (
        SELECT 1
        FROM campaign_presentation_targets pt
        JOIN campaign_presentations p ON p.id = pt.presentation_id
        WHERE pt.campaign_id = ct.campaign_id AND pt.influencer_id = ct.influencer_id
         AND p.active = 1 AND p.link_status = 'active' AND p.presentation_mode = 'visits'
      )
    ORDER BY ct.visit_date, ct.visit_time, ct.campaign_id`    ).all(influencerId, now.date);
  const getBrandName = (campaignId, companyName, clientCompany = '') => {
    const presentation = campaignId
      ? database.prepare(`SELECT p.brand_id AS brandId,
          p.brand_snapshot_json AS brandSnapshotJson
        FROM campaign_presentations p
        JOIN campaign_presentation_targets pt ON pt.presentation_id = p.id
        WHERE p.campaign_id = ? AND pt.influencer_id = ? AND p.active = 1
        AND p.link_status = 'active' AND p.presentation_mode = 'visits'
        ORDER BY p.updated_at DESC, p.created_at DESC LIMIT 1`)
        .get(campaignId, influencerId)
      : null;
    if (presentation) return getBrandSnapshot(presentation).nameAr || companyName || clientCompany;
    return companyName || clientCompany || defaultBrandSettings.fkretk.nameAr;
  };
  const appointments = [
    ...scheduleVisits.map((visit) => ({
      visitId: visit.visitId,
      brandName: getBrandName(visit.campaignId, visit.companyName, visit.clientCompany),
      placeName: visit.placeName || visit.branchName || visit.companyName || 'مكان الزيارة',
      branchName: visit.branchName || '',
      city: '',
      visitDate: visit.visitDate,
      visitTime: visit.visitTime,
      visitEndTime: visit.visitEndTime || '',
      confirmedAt: visit.confirmedAt || null,
      statusOverride: visit.statusOverride || null
    })),
    ...unifiedVisits.map((visit) => {
      let brandName = visit.companyName || visit.clientName || defaultBrandSettings.fkretk.nameAr;
      try {
        const snapshot = JSON.parse(visit.brandSnapshotJson || '{}');
        brandName = snapshot.nameAr || snapshot.nameEn || brandName;
      } catch {}
      return {
        visitId: visit.visitId,
        offerVisitId: visit.visitId,
        brandName,
        placeName: visit.placeName || visit.branchName || visit.companyName || 'مكان الزيارة',
        branchName: visit.branchName || '',
        city: visit.city || '',
        visitDate: visit.visitDate,
        visitTime: visit.visitTime,
        visitEndTime: visit.visitEndTime || '',
        confirmedAt: visit.confirmedAt || null,
        statusOverride: visit.statusOverride || null
      };
    }),
    ...presentationVisits.map((visit) => ({
      visitId: `${visit.campaignId}:${visit.influencerId}`,
      brandName: getBrandName(visit.campaignId, visit.companyName),
      placeName: visit.branchName || visit.visitAddress || visit.campaignName || visit.companyName,
      branchName: visit.branchName || '',
      city: visit.city || '',
      visitDate: visit.visitDate,
      visitTime: normalizedPresentationTime(visit.visitTime),
      visitEndTime: ''
    }))
  ];
  const uniqueAppointments = new Map();
  for (const appointment of appointments) {
    const key = [
      appointment.brandName, appointment.placeName, appointment.visitDate,
      appointment.visitTime, appointment.visitEndTime
    ].join('|');
    if (!uniqueAppointments.has(key)) uniqueAppointments.set(key, appointment);
  }
  return [...uniqueAppointments.values()]
    .sort((left, right) => left.visitDate.localeCompare(right.visitDate)
      || left.visitTime.localeCompare(right.visitTime));
}

function publicVisitScheduleAdminSummary(schedule) {
  const qrColumns = visitQrSchemaReady
    ? `, v.qr_enabled AS qrEnabled, v.qr_token_hash AS qrTokenHash,
        v.confirmed_at AS confirmedAt, v.confirmation_source AS confirmationSource,
        v.confirmation_reason AS confirmationReason, v.branch_name AS branchName,
        v.internal_notes AS internalNotes`
    : '';
  const visits = database.prepare(`SELECT v.id, v.visit_date AS date, v.start_time AS startTime,
      v.end_time AS endTime, v.status_override AS statusOverride${qrColumns},
      i.record_json AS recordJson
    FROM public_visits v JOIN influencers i ON i.id = v.influencer_id
    WHERE v.schedule_id = ? ORDER BY v.visit_date IS NULL, v.visit_date, v.start_time, i.rowid`)
    .all(schedule.id).map((row) => {
    const identity = visitInfluencerIdentity(JSON.parse(row.recordJson || '{}'));
    const scanDetails = visitQrSchemaReady ? database.prepare(`SELECT
        COUNT(*) AS attemptCount,
        MAX(CASE WHEN outcome = 'accepted' THEN attempted_at END) AS acceptedAt
      FROM public_visit_scan_attempts WHERE visit_id = ?`).get(row.id) : null;
    const latestAccepted = visitQrSchemaReady ? database.prepare(`SELECT latitude, longitude,
        accuracy, geolocation_at AS geolocationAt, geolocation_status AS geolocationStatus,
        device_type AS deviceType,
        attempted_at AS attemptedAt
      FROM public_visit_scan_attempts
      WHERE visit_id = ? AND outcome = 'accepted'
      ORDER BY attempted_at DESC LIMIT 1`).get(row.id) : null;
    const confirmationScheduleChanged = visitQrSchemaReady && row.confirmedAt
      ? Boolean(database.prepare(`SELECT 1 FROM public_visit_change_history
        WHERE visit_id = ? AND event_type = 'appointment_updated' AND event_at > ? LIMIT 1`)
        .get(row.id, row.confirmedAt))
      : false;
    const scheduledStartAt = row.date && /^\d{2}:\d{2}$/.test(row.startTime || '')
      ? Date.parse(`${row.date}T${row.startTime}:00+03:00`)
      : NaN;
    const arrivalDeltaMinutes = row.confirmationSource === 'qr' && row.confirmedAt
      && Number.isFinite(scheduledStartAt)
      ? Math.round((Date.parse(row.confirmedAt) - scheduledStartAt) / 60_000)
      : null;
    return {
      id: row.id, ...identity, date: row.date || '', startTime: row.startTime || '',
      endTime: row.endTime || '', statusOverride: row.statusOverride || '',
      qrEnabled: visitQrSchemaReady ? Boolean(row.qrEnabled) : false,
      hasQr: Boolean(row.qrTokenHash),
      confirmedAt: row.confirmedAt || (row.statusOverride === 'completed'
        ? database.prepare('SELECT status_override_updated_at AS value FROM public_visits WHERE id = ?').get(row.id)?.value || ''
        : ''),
      confirmationSource: row.confirmationSource || '',
      arrivalDeltaMinutes,
      confirmationScheduleChanged,
      confirmationReason: row.confirmationReason || '',
      branchName: row.branchName || '',
      internalNotes: row.internalNotes || '',
      scanAttemptCount: scanDetails?.attemptCount || 0,
      scannedAt: scanDetails?.acceptedAt || '',
      lastScan: latestAccepted ? {
        ...latestAccepted,
        distanceMeters: latestAccepted.latitude !== null && latestAccepted.longitude !== null
          && Number.isFinite(schedule.clientLatitude) && Number.isFinite(schedule.clientLongitude)
          ? distanceMetersBetween(schedule.clientLatitude, schedule.clientLongitude,
            latestAccepted.latitude, latestAccepted.longitude)
          : null,
        mapUrl: latestAccepted.latitude !== null && latestAccepted.longitude !== null
          ? `https://maps.google.com/?q=${encodeURIComponent(`${latestAccepted.latitude},${latestAccepted.longitude}`)}`
          : ''
      } : null,
      status: publicVisitState({ visit_date: row.date, start_time: row.startTime,
        end_time: row.endTime, status_override: row.statusOverride, confirmed_at: row.confirmedAt })
    };
  });
  return {
    id: schedule.id, title: schedule.title,
    clientName: schedule.clientName || '', clientCompany: schedule.clientCompany || '',
    campaignId: schedule.campaignId,
    campaignName: schedule.campaignName || '', clientNote: schedule.clientNote,
    status: schedule.status, active: Boolean(schedule.active),
    hasLink: Boolean(schedule.linkCiphertext), visits,
    clientLatitude: Number.isFinite(schedule.clientLatitude) ? schedule.clientLatitude : null,
    clientLongitude: Number.isFinite(schedule.clientLongitude) ? schedule.clientLongitude : null,
    createdAt: schedule.createdAt, updatedAt: schedule.updatedAt
  };
}

function publicVisitScheduleQrColumnSql() {
  return visitQrSchemaReady
    ? 's.client_latitude AS clientLatitude, s.client_longitude AS clientLongitude,'
    : 'NULL AS clientLatitude, NULL AS clientLongitude,';
}

function parseYouTubeVideoUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  const rawUrl = value.trim();
  try { url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawUrl) ? rawUrl : `https://${rawUrl}`); } catch { return null; }
  const allowedHosts = new Set([
    'youtube.com', 'www.youtube.com', 'm.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be'
  ]);
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname.toLowerCase())
    || url.username || url.password || url.port) return null;
  let videoId = '';
  if (url.hostname.toLowerCase() === 'youtu.be') videoId = url.pathname.split('/').filter(Boolean)[0] || '';
  else if (url.pathname === '/watch') videoId = url.searchParams.get('v') || '';
  else videoId = url.pathname.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1] || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  return { videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
}

function validatePresentationVideos(value) {
  if (!Array.isArray(value) || value.length > 50) {
    throw Object.assign(new Error('قائمة نماذج الفيديو غير صالحة أو تتجاوز 50 فيديو.'), { status: 400 });
  }
  const seen = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('بيانات أحد فيديوهات العرض غير صالحة.'), { status: 400 });
    }
    const parsed = parseYouTubeVideoUrl(item.url);
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!parsed || (item.title !== undefined && typeof item.title !== 'string') || title.length > 200 || seen.has(parsed.videoId)) {
      throw Object.assign(new Error('تحقق من روابط YouTube والعناوين، ولا تكرر الفيديو نفسه.'), { status: 400 });
    }
    seen.add(parsed.videoId);
    return { id: typeof item.id === 'string' ? item.id : '', ...parsed, title };
  });
}

function savePresentationVideos(presentationId, videos) {
  const existingIds = new Set(database.prepare(
    'SELECT id FROM campaign_presentation_videos WHERE presentation_id = ?'
  ).all(presentationId).map((row) => row.id));
  const usedIds = new Set();
  const insert = database.prepare(`INSERT INTO campaign_presentation_videos
    (id, presentation_id, youtube_video_id, video_url, title, position)
    VALUES (?, ?, ?, ?, ?, ?)`);
  database.prepare('DELETE FROM campaign_presentation_videos WHERE presentation_id = ?').run(presentationId);
  videos.forEach((video, position) => {
    const id = existingIds.has(video.id) && !usedIds.has(video.id) ? video.id : randomBytes(16).toString('hex');
    usedIds.add(id);
    insert.run(id, presentationId, video.videoId, video.url, video.title, position);
  });
}

function presentationVideos(presentationId) {
  return database.prepare(`SELECT id, youtube_video_id AS videoId, video_url AS url,
      title, position FROM campaign_presentation_videos WHERE presentation_id = ? ORDER BY position`)
    .all(presentationId);
}

const defaultPresentationDisplayOptions = Object.freeze({
  showInfluencerDetails: true,
  showSocialAccounts: true,
  showFollowers: true,
  showAdditionalDetails: true,
  showCompanyWork: false
});

function presentationDisplayOptions(presentationId) {
  const row = database.prepare(`SELECT show_influencer_details AS showInfluencerDetails,
      show_social_accounts AS showSocialAccounts, show_followers AS showFollowers,
      show_additional_details AS showAdditionalDetails, show_company_work AS showCompanyWork
    FROM campaign_presentation_display_options WHERE presentation_id = ?`).get(presentationId);
  if (!row) return { ...defaultPresentationDisplayOptions };
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Boolean(value)]));
}

function validatePresentationDisplayOptions(value, fallback = defaultPresentationDisplayOptions) {
  if (value === undefined) return { ...fallback };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('خيارات عرض العميل غير صالحة.'), { status: 400 });
  }
  const result = {};
  for (const key of Object.keys(defaultPresentationDisplayOptions)) {
    const option = value[key] === undefined ? fallback[key] : value[key];
    if (typeof option !== 'boolean') {
      throw Object.assign(new Error('يجب تحديد إظهار أو إخفاء كل خيار للعرض.'), { status: 400 });
    }
    result[key] = option;
  }
  return result;
}

function validateCompanyWorkVideoIds(value, retainedIds = []) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50
    || value.some((id) => typeof id !== 'string' || !/^[a-f0-9]{32}$/i.test(id))
    || new Set(value).size !== value.length) {
    throw Object.assign(new Error('اختيارات فيديوهات أعمال فكرتك غير صالحة.'), { status: 400 });
  }
  if (!value.length) return [];
  const rows = database.prepare(`SELECT id, active FROM company_work_videos
    WHERE id IN (${value.map(() => '?').join(',')})`).all(...value);
  const retained = new Set(retainedIds);
  if (rows.length !== value.length || rows.some((row) => !row.active && !retained.has(row.id))) {
    throw Object.assign(new Error('تأكد أن جميع فيديوهات العرض موجودة ومفعّلة في مكتبة أعمال فكرتك.'), { status: 400 });
  }
  return value;
}

function savePresentationDisplayOptions(presentationId, options) {
  database.prepare(`INSERT INTO campaign_presentation_display_options
    (presentation_id, show_influencer_details, show_social_accounts, show_followers,
      show_additional_details, show_company_work)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(presentation_id) DO UPDATE SET
      show_influencer_details = excluded.show_influencer_details,
      show_social_accounts = excluded.show_social_accounts,
      show_followers = excluded.show_followers,
      show_additional_details = excluded.show_additional_details,
      show_company_work = excluded.show_company_work`)
    .run(presentationId, Number(options.showInfluencerDetails), Number(options.showSocialAccounts),
      Number(options.showFollowers), Number(options.showAdditionalDetails), Number(options.showCompanyWork));
}

function savePresentationCompanyWorkVideos(presentationId, videoIds) {
  database.prepare('DELETE FROM campaign_presentation_work_videos WHERE presentation_id = ?').run(presentationId);
  const insert = database.prepare(`INSERT INTO campaign_presentation_work_videos
    (presentation_id, video_id, position) VALUES (?, ?, ?)`);
  videoIds.forEach((videoId, position) => insert.run(presentationId, videoId, position));
}

function companyWorkVideoList(includeInactive = true) {
  return database.prepare(`SELECT id, youtube_video_id AS videoId, video_url AS url, title,
      active, created_at AS createdAt, updated_at AS updatedAt
    FROM company_work_videos ${includeInactive ? '' : 'WHERE active = 1'}
    ORDER BY created_at DESC, id`).all().map((video) => ({ ...video, active: Boolean(video.active) }));
}

const catalogAccountFields = {
  Instagram: { username: 'Username I', followers: 'Followers Count I' },
  TikTok: { username: 'Username T', followers: 'Followers Count T' },
  Snapchat: { username: 'Username', followers: 'Followers Count S' }
};

function validateCatalogAccountVisibility(value, influencerIds, influencers) {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('إعدادات ظهور الحسابات غير صالحة.'), { status: 400 });
  }
  const allowedIds = new Set(influencerIds);
  const records = new Map(influencers.map((item) => [item.id, item]));
  const normalized = new Map();
  for (const [influencerId, platforms] of Object.entries(value)) {
    if (!allowedIds.has(influencerId) || !records.has(influencerId)
      || !platforms || typeof platforms !== 'object' || Array.isArray(platforms)
      || Object.keys(platforms).some((platform) => !Object.hasOwn(catalogAccountFields, platform))
      || Object.values(platforms).some((visible) => typeof visible !== 'boolean')) {
      throw Object.assign(new Error('إعدادات ظهور أحد الحسابات غير صالحة.'), { status: 400 });
    }
    normalized.set(influencerId, Object.fromEntries(
      Object.keys(catalogAccountFields).map((platform) => [platform, platforms[platform] !== false])
    ));
  }
  return normalized;
}

function saveCatalogAccountVisibility(catalogId, visibilityByInfluencer, influencers) {
  if (!visibilityByInfluencer) return;
  const recordById = new Map(influencers.map((item) => [item.id, item]));
  const remove = database.prepare('DELETE FROM client_catalog_account_visibility WHERE catalog_id = ? AND influencer_id = ?');
  const insert = database.prepare(`INSERT INTO client_catalog_account_visibility
    (catalog_id, influencer_id, platform, visible) VALUES (?, ?, ?, ?)`);
  for (const [influencerId, platforms] of visibilityByInfluencer) {
    const record = recordById.get(influencerId);
    if (!record) continue;
    remove.run(catalogId, influencerId);
    for (const [platform, fields] of Object.entries(catalogAccountFields)) {
      if (!String(record[fields.username] || '').trim()) continue;
      insert.run(catalogId, influencerId, platform, Number(platforms[platform]));
    }
  }
}

function catalogAccountVisibilityMap(catalogId, influencerId, record) {
  const stored = new Map(database.prepare(`SELECT platform, visible FROM client_catalog_account_visibility
    WHERE catalog_id = ? AND influencer_id = ?`).all(catalogId, influencerId)
    .map((row) => [row.platform, Boolean(row.visible)]));
  return Object.fromEntries(Object.entries(catalogAccountFields)
    .filter(([, fields]) => String(record[fields.username] || '').trim())
    .map(([platform]) => [platform, stored.get(platform) ?? true]));
}

function coverageVideoList({ query = '', campaignId = '', influencerId = '', page = 1, pageSize = 50 } = {}) {
  const values = [];
  const conditions = [];
  if (campaignId) { conditions.push('v.campaign_id = ?'); values.push(campaignId); }
  if (influencerId) { conditions.push('v.influencer_id = ?'); values.push(influencerId); }
  if (query) {
    const match = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    conditions.push(`(v.title LIKE ? ESCAPE '\\' OR v.description LIKE ? ESCAPE '\\'
      OR json_extract(i.record_json, '$.Name') LIKE ? ESCAPE '\\'
      OR json_extract(i.record_json, '$.Main_Username') LIKE ? ESCAPE '\\'
      OR json_extract(i.record_json, '$."Username I"') LIKE ? ESCAPE '\\'
      OR json_extract(i.record_json, '$."Username T"') LIKE ? ESCAPE '\\'
      OR json_extract(i.record_json, '$."Username"') LIKE ? ESCAPE '\\')`);
    values.push(...Array(7).fill(match));
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = Number(database.prepare(`SELECT COUNT(*) AS count FROM coverage_videos v
    LEFT JOIN influencers i ON i.id = v.influencer_id ${where}`).get(...values).count);
  const rows = database.prepare(`SELECT v.id, v.youtube_video_id AS videoId, v.video_url AS url,
      v.title, v.description, v.active, v.influencer_id AS influencerId, v.campaign_id AS campaignId,
      v.created_at AS createdAt, v.updated_at AS updatedAt,
      COALESCE(json_extract(i.record_json, '$.Name'), '') AS influencerName,
      COALESCE(json_extract(i.record_json, '$.Main_Username'), '') AS mainUsername,
      COALESCE(c.campaign_name, '') AS campaignName, COALESCE(c.company_name, '') AS companyName
    FROM coverage_videos v
    LEFT JOIN influencers i ON i.id = v.influencer_id
    LEFT JOIN campaigns c ON c.id = v.campaign_id
    ${where}
    ORDER BY v.updated_at DESC, v.created_at DESC, v.id
    LIMIT ? OFFSET ?`).all(...values, pageSize, (page - 1) * pageSize)
    .map((video) => ({ ...video, active: Boolean(video.active) }));
  const influencers = database.prepare(`SELECT DISTINCT i.id,
      COALESCE(json_extract(i.record_json, '$.Name'), '') AS name,
      COALESCE(json_extract(i.record_json, '$.Main_Username'), '') AS mainUsername
    FROM coverage_videos v JOIN influencers i ON i.id = v.influencer_id
    ORDER BY name COLLATE NOCASE, mainUsername COLLATE NOCASE`).all();
  const campaigns = database.prepare(`SELECT DISTINCT c.id, c.campaign_name AS campaignName
    FROM coverage_videos v JOIN campaigns c ON c.id = v.campaign_id
    ORDER BY campaignName COLLATE NOCASE`).all();
  return {
    rows, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)),
    filters: { influencers, campaigns }
  };
}

function coverageVideoById(id) {
  const video = database.prepare(`SELECT v.id, v.youtube_video_id AS videoId, v.video_url AS url,
      v.title, v.description, v.active, v.influencer_id AS influencerId, v.campaign_id AS campaignId,
      v.created_at AS createdAt, v.updated_at AS updatedAt,
      COALESCE(json_extract(i.record_json, '$.Name'), '') AS influencerName,
      COALESCE(json_extract(i.record_json, '$.Main_Username'), '') AS mainUsername,
      COALESCE(c.campaign_name, '') AS campaignName, COALESCE(c.company_name, '') AS companyName
    FROM coverage_videos v
    LEFT JOIN influencers i ON i.id = v.influencer_id
    LEFT JOIN campaigns c ON c.id = v.campaign_id
    WHERE v.id = ?`).get(id);
  return video ? { ...video, active: Boolean(video.active) } : null;
}

function coverageReferenceIds(body, current = {}) {
  const influencerId = body.influencerId === undefined ? current.influencerId : body.influencerId;
  const campaignId = body.campaignId === undefined ? current.campaignId : body.campaignId;
  if (typeof influencerId !== 'string' || !/^[a-f0-9]{32}$/i.test(influencerId)
    || !database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(influencerId)) {
    throw Object.assign(new Error('اختر مؤثرًا موجودًا في قاعدة البيانات.'), { status: 400 });
  }
  if (typeof campaignId !== 'string' || !/^[a-f0-9]{32}$/i.test(campaignId)
    || !database.prepare('SELECT 1 FROM campaigns WHERE id = ?').get(campaignId)) {
    throw Object.assign(new Error('اختر حملة موجودة في النظام.'), { status: 400 });
  }
  return { influencerId, campaignId };
}

function presentationCompanyWorkVideos(presentationId) {
  return database.prepare(`SELECT v.id, v.youtube_video_id AS videoId, v.video_url AS url, v.title
    FROM campaign_presentation_work_videos pv JOIN company_work_videos v ON v.id = pv.video_id
    WHERE pv.presentation_id = ? AND v.active = 1 ORDER BY pv.position`)
    .all(presentationId);
}

function presentationFileInfo(row) {
  return {
    id: row.id, kind: row.kind, platform: row.platform || '', phase: row.phase || '',
    captureDate: row.capture_date || '', note: row.note || '', fileName: row.file_name,
    mimeType: row.mime_type, createdAt: row.created_at,
    url: `/api/campaigns/${row.campaign_id}/workspace/${row.kind === 'evidence' ? 'evidence' : 'files'}/${row.id}`
  };
}

function readPresentation(token) {
  const presentation = database.prepare(`SELECT p.id, p.campaign_id AS campaignId,
      p.fields_json AS fieldsJson,
      p.brand_id AS brandId, p.brand_snapshot_json AS brandSnapshotJson,
      p.presentation_mode AS presentationMode, p.header_title AS headerTitle,
      p.header_tagline AS headerTagline, p.package_visits_count AS packageVisitsCount,
      c.agreed_visits AS agreedVisits, c.weekly_visit_target AS weeklyVisitTarget,
      c.start_date AS campaignStartDate, c.end_date AS campaignEndDate,
      COALESCE(NULLIF(p.client_name, ''), c.company_name) AS clientName,
      COALESCE(NULLIF(p.client_company, ''), c.company_name) AS clientCompany,
      c.campaign_name AS campaignName, c.company_name AS companyName, c.execution_mode AS campaignType,
      c.service_type AS serviceType, c.active AS campaignActive
    FROM campaign_presentations p JOIN campaigns c ON c.id = p.campaign_id
    WHERE p.token_hash = ? AND p.active = 1 AND p.link_status = 'active'`)
    .get(tokenHash(token));
  if (!presentation || !['visit', 'delivery', 'mix'].includes(presentation.campaignType)) return null;
  const visitsMode = presentation.presentationMode === 'visits';
  const deliveryMode = presentation.presentationMode === 'delivery';
  if (!presentation.campaignActive && !visitsMode) return null;
  let fields = [];
  try { fields = JSON.parse(presentation.fieldsJson); } catch {}
  fields = Array.isArray(fields) ? [...new Set(fields.filter((field) => presentationFieldKeys.has(field)))] : [];
  if (visitsMode) {
    fields = fields.filter((field) => field !== 'price');
    for (const requiredField of ['name', 'username', 'platform', 'visitDate', 'visitTime', 'visitStatus']) {
      if (!fields.includes(requiredField)) fields.push(requiredField);
    }
  }
  const priceSelection = visitsMode ? '' : ', ct.campaign_price AS campaignPrice';
  const deliverySelection = deliveryMode
    ? `, ct.delivery_recipient_name AS recipientName, ct.delivery_recipient_phone AS recipientPhone,
       ct.delivery_courier_contact AS courierContact, ct.delivery_city AS deliveryCity,
       ct.delivery_district AS deliveryDistrict, ct.delivery_address AS deliveryAddress,
       ct.delivery_map_link AS deliveryMapLink, ct.delivery_order_details AS orderDetails,
       ct.delivery_notes AS deliveryNotes, ct.gift_details AS giftDetails,
       ct.shipping_status AS shippingStatus`
    : '';
  const rows = database.prepare(`SELECT pt.influencer_id AS influencerId,
      ct.visit_date AS visitDate, ct.visit_time AS visitTime, ct.visit_city AS visitCity,
      ct.visit_branch AS visitBranch, ct.visit_address AS visitAddress,
      ct.visit_status AS visitStatus, ct.visited_at AS visitedAt${priceSelection}${deliverySelection},
      i.record_json AS recordJson,
      image.content_hash AS profileImageHash
    FROM campaign_presentation_targets pt
    JOIN campaign_targets ct ON ct.campaign_id = pt.campaign_id AND ct.influencer_id = pt.influencer_id
    JOIN influencers i ON i.id = pt.influencer_id
    LEFT JOIN influencer_profile_images image ON image.influencer_id = i.id
    WHERE pt.presentation_id = ? AND ct.execution_type = ?
    ORDER BY COALESCE(ct.visit_date, ''), COALESCE(ct.visit_time, ''), pt.position`)
    .all(presentation.id, deliveryMode ? 'delivery' : 'visit');
  const clientLogo = database.prepare(`SELECT 1 AS present
    FROM campaign_presentation_client_logos WHERE presentation_id = ?`).get(presentation.id);
  const brand = getBrandSnapshot(presentation);
  const displayOptions = presentation.brandId === 'ryfaq'
    ? { ...presentationDisplayOptions(presentation.id), showCompanyWork: false }
    : presentationDisplayOptions(presentation.id);
  const visibleRows = visitsMode ? rows.filter((row) => normalizedPresentationDate(row.visitDate)
    && normalizedPresentationTime(row.visitTime)) : rows;
  const agreedVisits = visitsMode
    ? (presentation.agreedVisits ?? presentation.packageVisitsCount ?? null) : null;
  const visitProgress = visitsMode ? {
    agreed: agreedVisits,
    scheduled: visibleRows.length,
    completed: completedPresentationVisits(visibleRows),
    remaining: agreedVisits === null ? null : Math.max(Number(agreedVisits) - visibleRows.length, 0),
    cancelled: visibleRows.filter((row) => row.visitStatus === 'cancelled').length,
    notDone: visibleRows.filter((row) => row.visitStatus === 'not_done').length,
    weeklyTarget: presentation.weeklyVisitTarget ?? null,
    startDate: presentation.campaignStartDate || null,
    endDate: presentation.campaignEndDate || null
  } : null;
  const targets = visibleRows.map((row) => {
    const record = JSON.parse(row.recordJson || '{}');
    const isYes = (value) => ['yes', 'y', 'نعم', 'true', '1'].includes(String(value || '').trim().toLowerCase());
    const accounts = [
      { platform: 'Instagram', username: record['Username I'] || record.Instagram_Username || record.Instagram, followers: record['Followers Count I'] },
      { platform: 'TikTok', username: record['Username T'] || record.TikTok_Username || record.TikTok, followers: record['Followers Count T'] },
      { platform: 'Snapchat', username: record.Username || record['Username S'] || record.Snapchat_Username || record.Snapchat, followers: record['Followers Count S'] }
    ].filter((account) => String(account.username || '').trim());
    const publicSocialAccounts = [
      { platform: 'Instagram', username: record['Username I'] || record.Instagram_Username || record.Instagram, followers: record['Followers Count I'] },
      { platform: 'TikTok', username: record['Username T'] || record.TikTok_Username || record.TikTok, followers: record['Followers Count T'] },
      { platform: 'Snapchat', username: record.Username || record['Username S'] || record.Snapchat_Username || record.Snapchat, followers: record['Followers Count S'] }
    ];
    const platforms = accounts.map((account) => account.platform);
    const preferredPlatform = normalizeImportPlatform(record['Best Platform']);
    const followerAccount = accounts.find((account) => account.platform === preferredPlatform) || accounts[0];
    const placeholderImage = profilePlaceholderUrl(record);
    const profileImage = row.profileImageHash
      ? `/profile-images/${row.influencerId}?v=${row.profileImageHash.slice(0, 12)}`
      : profileImageSourceUrl(record) || placeholderImage;
    const values = {
      name: String(record.Name || ''), profileImage, placeholderImage,
      platform: platforms.join(' · '),
      username: String(followerAccount?.username || ''),
      visitDate: visitsMode ? normalizedPresentationDate(row.visitDate) || '' : row.visitDate || '',
      visitTime: visitsMode ? normalizedPresentationTime(row.visitTime) : row.visitTime || '',
      visitCity: row.visitCity || '', visitBranch: row.visitBranch || '', visitAddress: row.visitAddress || '',
      visitStatus: ['completed', 'not_done', 'cancelled'].includes(row.visitStatus)
        ? row.visitStatus : 'scheduled',
      visitCompletedAt: row.visitStatus === 'completed' ? row.visitedAt || '' : '',
      followers: String(followerAccount?.followers ?? ''),
      socialAccounts: displayOptions.showSocialAccounts ? publicSocialAccounts.map((account) => ({
        platform: account.platform,
        username: String(account.username || '').replace(/^@+/, '').trim(),
        followers: displayOptions.showFollowers ? String(account.followers ?? '') : ''
      })) : [],
      creatorDetails: displayOptions.showInfluencerDetails ? {
        city: String(record.City || record.Area || ''),
        country: String(record.Country || ''),
        verified: isYes(record.Verified),
        mawthouq: isYes(record.Mawthouq)
      } : null,
      recipientName: row.recipientName || '',
      recipientPhone: row.recipientPhone || '',
      courierContact: row.courierContact || '',
      deliveryCity: row.deliveryCity || '',
      deliveryDistrict: row.deliveryDistrict || '',
      deliveryAddress: row.deliveryAddress || '',
      deliveryMapLink: row.deliveryMapLink || '',
      orderDetails: row.orderDetails || '',
      deliveryNotes: row.deliveryNotes || '',
      shippingStatus: row.shippingStatus || '',
      giftDetails: row.giftDetails || ''
    };
    if (!visitsMode) values.price = String(row.campaignPrice || '');
    if (!visitsMode && !displayOptions.showInfluencerDetails) {
      values.name = '';
      values.profileImage = '';
      values.placeholderImage = '';
    }
    if (!visitsMode && !displayOptions.showSocialAccounts) {
      values.platform = '';
      values.username = '';
    }
    if (!displayOptions.showFollowers) values.followers = '';
    if (!displayOptions.showAdditionalDetails) {
      for (const field of ['visitDate', 'visitTime', 'visitCity', 'visitBranch', 'visitAddress']) {
        if (!visitsMode || !['visitDate', 'visitTime'].includes(field)) values[field] = '';
      }
      if (!visitsMode) values.price = '';
    }
    return {
      influencerId: row.influencerId,
      ...Object.fromEntries(fields.map((field) => [field, values[field]])),
      ...(visitsMode ? {
        visitStatus: values.visitStatus,
        visitCompletedAt: values.visitCompletedAt
      } : {}),
      socialAccounts: values.socialAccounts,
      creatorDetails: values.creatorDetails,
      ...(fields.includes('profileImage') && displayOptions.showInfluencerDetails ? { placeholderImage } : {})
    };
  });
  return {
    brand,
    campaign: {
      name: presentation.campaignName, company: presentation.companyName,
      serviceType: presentation.serviceType, clientName: presentation.clientName,
      clientCompany: presentation.clientCompany
    },
    presentation: {
      mode: visitsMode ? 'visits' : deliveryMode ? 'delivery' : 'selecting',
      title: presentation.headerTitle || '',
      tagline: presentation.headerTagline || '',
      packageVisitsCount: agreedVisits,
      packageVisitsCompleted: visitsMode && agreedVisits !== null ? visitProgress.completed : null,
      visitProgress,
      clientLogoUrl: clientLogo
        ? `/api/campaign-presentations/${token}/client-logo` : ''
    },
    fields, displayOptions, targets, videoReferences: presentation.brandId === 'ryfaq' ? [] : presentationVideos(presentation.id).map((video) => ({
      id: video.id, videoId: video.videoId, title: video.title, url: video.url
    })), companyWorkVideos: presentation.brandId !== 'ryfaq' && displayOptions.showCompanyWork
      ? presentationCompanyWorkVideos(presentation.id) : []
  };
}

function primaryUsername(record) {
  return String(record.Main_Username || '').trim();
}

function clientShowcaseRecord(record, feedback = {}, visibility = {}) {
  const platforms = [
    { name: 'TikTok', username: 'Username T', followers: 'Followers Count T' },
    { name: 'Instagram', username: 'Username I', followers: 'Followers Count I' },
    { name: 'Snapchat', username: 'Username', followers: 'Followers Count S' }
  ];
  const socialAccounts = platforms.flatMap((platform) => {
    if (visibility[platform.name] === false) return [];
    const username = String(record[platform.username] || '').replace(/^@/, '').trim();
    if (!username) return [];
    const encoded = encodeURIComponent(username);
    const url = platform.name === 'TikTok' ? `https://www.tiktok.com/@${encoded}`
      : platform.name === 'Instagram' ? `https://www.instagram.com/${encoded}/`
        : `https://www.snapchat.com/add/${encoded}`;
    return [{
      platform: platform.name,
      username,
      followers: String(record[platform.followers] || ''),
      profileUrl: url
    }];
  });
  const categories = [...new Set([
    ...(Array.isArray(record.Interests) ? record.Interests : []),
    ...(Array.isArray(record['Unmapped Interests']) ? record['Unmapped Interests'] : [])
  ].map((value) => String(value || '').trim()).filter(Boolean))];
  const isYes = (value) => ['yes', 'y', 'نعم', 'true', '1'].includes(String(value || '').trim().toLowerCase());
  const hiddenUsernames = platforms.filter((platform) => visibility[platform.name] === false)
    .map((platform) => String(record[platform.username] || '').replace(/^@/, '').trim().toLowerCase())
    .filter(Boolean);
  const visibleUsernames = socialAccounts.map((account) => account.username.toLowerCase());
  const mainUsernameValue = primaryUsername(record);
  const normalizedMainUsername = mainUsernameValue.replace(/^@/, '').trim().toLowerCase();
  return {
    name: String(record.Name || ''),
    mainUsername: hiddenUsernames.includes(normalizedMainUsername) && !visibleUsernames.includes(normalizedMainUsername)
      ? '' : mainUsernameValue,
    socialAccounts,
    city: String(record.City || ''),
    area: String(record.Area || ''),
    categories,
    verified: isYes(record.Verified),
    mawthouq: isYes(record.Mawthouq),
    favorite: Boolean(feedback.isFavorite),
    comment: String(feedback.comment || '')
  };
}

function publicOfferAccount(record, usernameField, followersField) {
  const username = String(record[usernameField] || '').replace(/^@/, '').trim();
  const rawFollowers = String(record[followersField] || '').trim();
  const followers = parseFollowerValue(rawFollowers) === null ? '' : rawFollowers;
  return {
    username,
    followers
  };
}

function accountLinkForRecord(record) {
  const platform = String(record['Best Platform'] || '').toLowerCase();
  const accountUsername = platform.includes('tik') ? record['Username T']
    : platform.includes('snap') ? record.Username
      : platform.includes('insta') ? record['Username I'] : '';
  const username = String(accountUsername || '').replace(/^@/, '').trim();
  if (!username) return '';
  const host = platform.includes('tik') ? 'www.tiktok.com/@'
    : platform.includes('snap') ? 'www.snapchat.com/add/'
      : platform.includes('insta') ? 'www.instagram.com/' : '';
  return host ? `https://${host}${encodeURIComponent(username)}` : '';
}

function sanitizeClientRecord(record, { showCity, showDetails }) {
  const publicDetailKeys = new Set([
    'gender', 'verified', 'mawthouq', 'speak', 'language', 'face appearance', 'hijab'
  ]);
  const basicDetailKeys = new Set([
    'city', 'area', 'country'
  ]);
  const output = {};
  for (const [key, value] of Object.entries(record || {})) {
    if (!key) continue;
    const normalized = String(key).trim().toLowerCase();
    if (!basicDetailKeys.has(normalized) && !publicDetailKeys.has(normalized)) continue;
    if (value === null || value === undefined || String(value).trim() === '') continue;
    if (['Nano', 'Micro', 'Macro', 'Semi Mega', 'Mega'].includes(String(value).trim())) continue;
    if (!showCity && ['city', 'area', 'country'].includes(normalized)) continue;
    if (!showDetails && !basicDetailKeys.has(normalized) && !['verified', 'mawthouq'].includes(normalized)) continue;
    output[key] = value;
  }
  return output;
}

function catalogCoverageVideos(catalog) {
  if (!catalog || catalog.brandId === 'ryfaq' || !catalog.campaignId) return [];
  const videos = database.prepare(`SELECT v.youtube_video_id AS videoId, v.title
    FROM coverage_videos v
    JOIN campaigns c ON c.id = v.campaign_id
    JOIN client_catalog_items ci ON ci.influencer_id = v.influencer_id AND ci.catalog_id = ?
    WHERE c.id = ? AND c.active = 1 AND v.active = 1
    ORDER BY ci.position, v.updated_at DESC, v.created_at DESC, v.id`)
    .all(catalog.id, catalog.campaignId);
  return videos.map((video) => ({
    title: video.title,
    image: `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/hqdefault.jpg`,
    videoId: video.videoId
  }));
}

function validateCatalogCampaignId(value) {
  const campaignId = String(value || '').trim();
  if (!campaignId) return '';
  if (!/^[a-f0-9]{32}$/i.test(campaignId)
    || !database.prepare('SELECT 1 FROM campaigns WHERE id = ?').get(campaignId)) {
    throw Object.assign(new Error('الحملة المرتبطة بالعرض غير موجودة.'), { status: 400 });
  }
  return campaignId;
}

function saveCatalogCampaignLink(catalogId, campaignId, now) {
  if (!campaignId) {
    database.prepare('DELETE FROM client_catalog_campaign_links WHERE catalog_id = ?').run(catalogId);
    return;
  }
  database.prepare(`INSERT INTO client_catalog_campaign_links (catalog_id,campaign_id,created_at)
    VALUES (?,?,?) ON CONFLICT(catalog_id) DO UPDATE SET campaign_id = excluded.campaign_id`)
    .run(catalogId, campaignId, now);
}

function normalizeClientOfferVisit(input = {}) {
  const visitDate = String(input.visitDate || '').trim();
  const startTime = String(input.startTime || '').trim();
  const endTime = String(input.endTime || '').trim();
  if (visitDate) {
    const parsedDate = new Date(`${visitDate}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(visitDate) || Number.isNaN(parsedDate.getTime())
      || parsedDate.toISOString().slice(0, 10) !== visitDate) {
      throw Object.assign(new Error('تاريخ الزيارة غير صالح.'), { status: 400 });
    }
  }
  if (startTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) {
    throw Object.assign(new Error('وقت الزيارة غير صالح.'), { status: 400 });
  }
  if (endTime && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime) || (startTime && endTime <= startTime))) {
    throw Object.assign(new Error('وقت النهاية غير صالح أو لا يليه الوقت اللاحق.'), { status: 400 });
  }
  const fields = {
    placeName: [input.placeName, 150],
    branch: [input.branch, 150],
    city: [input.city, 100],
    details: [input.details, 2000]
  };
  const normalized = {};
  for (const [field, [value, maxLength]] of Object.entries(fields)) {
    normalized[field] = String(value || '').trim();
    if (normalized[field].length > maxLength) {
      throw Object.assign(new Error('تتجاوز تفاصيل الزيارة الحد المسموح.'), { status: 400 });
    }
  }
  return { visitDate, startTime, endTime, ...normalized };
}

function isCompleteClientOfferVisit(visit) {
  if (!visit || visit.status === 'cancelled'
    || !/^\d{4}-\d{2}-\d{2}$/.test(String(visit.visitDate || ''))
    || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(visit.startTime || ''))) return false;
  const parsedDate = new Date(`${visit.visitDate}T00:00:00.000Z`);
  return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === visit.visitDate;
}

function saveClientOfferVisit(offerId, influencerId, visit, now) {
  const existing = database.prepare(`SELECT id FROM client_offer_visits
    WHERE offer_id = ? AND influencer_id = ?
    ORDER BY CASE WHEN visit_date <> '' AND start_time <> '' THEN 0 ELSE 1 END,
      visit_date, start_time LIMIT 1`).get(offerId, influencerId);
  if (existing) {
    database.prepare(`UPDATE client_offer_visits SET visit_date = ?, start_time = ?,
      end_time = ?, place_name = ?, visit_branch = ?, visit_city = ?, visit_details = ?, updated_at = ?
      WHERE id = ?`).run(visit.visitDate, visit.startTime, visit.endTime || null,
      visit.placeName, visit.branch, visit.city, visit.details, now, existing.id);
    return;
  }
  database.prepare(`INSERT INTO client_offer_visits
    (id,offer_id,influencer_id,visit_date,start_time,end_time,place_name,visit_branch,visit_city,
     visit_details,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomBytes(16).toString('hex'), offerId, influencerId,
    visit.visitDate, visit.startTime, visit.endTime || null, visit.placeName, visit.branch,
    visit.city, visit.details, now, now);
}

function removeClientCatalogMember(catalogId, influencerId) {
  const removed = database.prepare('DELETE FROM client_catalog_items WHERE catalog_id = ? AND influencer_id = ?')
    .run(catalogId, influencerId).changes;
  database.prepare('DELETE FROM client_offer_influencers WHERE offer_id = ? AND influencer_id = ?')
    .run(catalogId, influencerId);
  database.prepare('DELETE FROM client_offer_visits WHERE offer_id = ? AND influencer_id = ?')
    .run(catalogId, influencerId);
  database.prepare('DELETE FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
    .run(catalogId, influencerId);
  database.prepare('DELETE FROM client_catalog_account_visibility WHERE catalog_id = ? AND influencer_id = ?')
    .run(catalogId, influencerId);
  return removed;
}

function catalogClientPresentation(catalog) {
  if (!catalog) return null;
  const items = database.prepare(`
    SELECT i.id, i.record_json, image.content_hash AS profileImageHash
    FROM client_catalog_items ci
    JOIN influencers i ON i.id = ci.influencer_id
    LEFT JOIN influencer_profile_images image ON image.influencer_id = i.id
    WHERE ci.catalog_id = ?
    ORDER BY ci.position, i.rowid DESC
  `).all(catalog.id);
  const decisions = database.prepare('SELECT influencer_id, decision FROM client_catalog_decisions WHERE catalog_id = ?').all(catalog.id);
  const decisionMap = new Map(decisions.map((row) => [row.influencer_id, row.decision]));
  const visitRows = database.prepare(`SELECT influencer_id AS influencerId, visit_date AS visitDate,
      start_time AS startTime, end_time AS endTime, place_name AS placeName, visit_branch AS branch,
      visit_city AS city, visit_details AS details, status_override AS status
      FROM client_offer_visits WHERE offer_id = ? ORDER BY visit_date, start_time`)
    .all(catalog.id).filter(isCompleteClientOfferVisit);
  const visitsMap = new Map();
  for (const visit of visitRows) {
    const list = visitsMap.get(visit.influencerId) || [];
    list.push(visit);
    visitsMap.set(visit.influencerId, list);
  }
  const deliveryRows = database.prepare(`SELECT coi.influencer_id AS influencerId,
      cod.recipient_name AS recipientName, cod.contact_phone AS contactPhone,
      cod.map_url AS mapUrl, cod.national_address AS nationalAddress,
      cod.street AS street, cod.city AS city, cod.gift AS gift
      FROM client_offer_influencers coi
      JOIN client_offer_delivery cod ON cod.offer_influencer_id = coi.id
      WHERE coi.offer_id = ?`).all(catalog.id);
  const deliveryMap = new Map(deliveryRows.map((row) => [row.influencerId, row]));
  const companyWorkVideos = catalog.brandId === 'ryfaq' ? [] : catalog.show_company_work
    ? database.prepare(`SELECT v.youtube_video_id AS videoId, v.title
        FROM client_catalog_work_videos cv
        JOIN company_work_videos v ON v.id = cv.video_id
        WHERE cv.catalog_id = ? AND v.active = 1
        ORDER BY cv.position`).all(catalog.id).map((video) => ({
          title: video.title,
          image: `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/hqdefault.jpg`,
          videoId: video.videoId
        }))
    : [];
  const offerType = catalog.offerType || catalog.offer_type || 'prospective';
  const visibleItems = offerType === 'visits'
    ? items.filter(({ id }) => (visitsMap.get(id) || []).length > 0)
    : offerType === 'delivery'
      ? items.filter(({ id }) => {
          const delivery = deliveryMap.get(id);
          return delivery && ['recipientName','contactPhone','mapUrl','nationalAddress','street','city','gift'].some((key) =>
            String(delivery[key] || '').trim());
        })
      : items;
  return {
    clientName: String(catalog.client_name || ''),
    offerName: catalog.offer_name || catalog.company_name,
    companyName: catalog.company_name,
    offerType,
    campaignId: catalog.campaignId || '',
    decisionsEnabled: offerType === 'prospective',
    brand: getBrandSnapshot(catalog),
    showCity: Boolean(catalog.show_city !== 0),
    showCategory: false,
    showDetails: Boolean(catalog.show_details !== 0),
    showCompanyWork: catalog.brandId !== 'ryfaq' && Boolean(catalog.show_company_work),
    companyWorkVideos,
    coverageVideos: catalogCoverageVideos(catalog),
    influencers: visibleItems.map(({ id, record_json, profileImageHash }) => {
      const record = JSON.parse(record_json);
      const accountVisibility = catalogAccountVisibilityMap(catalog.id, id, record);
      const bestPlatformValue = String(record['Best Platform'] || '').trim();
      const bestPlatformLower = bestPlatformValue.toLowerCase();
      const bestPlatform = bestPlatformLower.includes('tik') ? 'TikTok'
        : bestPlatformLower.includes('snap') ? 'Snapchat'
          : bestPlatformLower.includes('insta') ? 'Instagram' : '';
      const platform = bestPlatform && accountVisibility[bestPlatform] === false ? '' : bestPlatformValue;
      const mainUsernameValue = primaryUsername(record);
      const hiddenAccounts = Object.entries(catalogAccountFields)
        .filter(([name]) => accountVisibility[name] === false)
        .map(([, fields]) => String(record[fields.username] || '').replace(/^@/, '').trim().toLowerCase())
        .filter(Boolean);
      const visibleAccounts = Object.entries(catalogAccountFields)
        .filter(([name]) => accountVisibility[name] !== false)
        .map(([, fields]) => String(record[fields.username] || '').replace(/^@/, '').trim().toLowerCase())
        .filter(Boolean);
      const mainUsername = hiddenAccounts.includes(mainUsernameValue.replace(/^@/, '').trim().toLowerCase())
        && !visibleAccounts.includes(mainUsernameValue.replace(/^@/, '').trim().toLowerCase())
        ? '' : mainUsernameValue;
      const instagram = publicOfferAccount(record, 'Username I', 'Followers Count I');
      const tiktok = publicOfferAccount(record, 'Username T', 'Followers Count T');
      const snapchat = publicOfferAccount(record, 'Username', 'Followers Count S');
      return {
        influencerId: id,
        name: String(record.Name || ''),
        profileImage: profileImageHash ? `/profile-images/${id}?v=${profileImageHash.slice(0, 12)}` : profileImageSourceUrl(record),
        placeholderImage: profilePlaceholderUrl(record),
        platform,
        bestPlatform: platform ? bestPlatformValue : '',
        mainUsername,
        decision: decisionMap.get(id) || 'pending',
        visits: visitsMap.get(id) || [],
        delivery: deliveryMap.get(id) || null,
        instagramUsername: accountVisibility.Instagram === false ? '' : instagram.username,
        instagramFollowers: accountVisibility.Instagram === false ? '' : instagram.followers,
        tiktokUsername: accountVisibility.TikTok === false ? '' : tiktok.username,
        tiktokFollowers: accountVisibility.TikTok === false ? '' : tiktok.followers,
        snapchatUsername: accountVisibility.Snapchat === false ? '' : snapchat.username,
        snapchatFollowers: accountVisibility.Snapchat === false ? '' : snapchat.followers,
        details: sanitizeClientRecord(record, {
          showCity: true,
          showDetails: Boolean(catalog.show_details !== 0)
        })
      };
    })
  };
}

function normalizeCatalogExpiry(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw Object.assign(new Error('تاريخ انتهاء الصلاحية غير صالح.'), { status: 400 });
  }
  const expiresAt = new Date(`${value}T23:59:59.999Z`);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.toISOString().slice(0, 10) !== value
    || expiresAt.getTime() <= Date.now()) {
    throw Object.assign(new Error('اختر تاريخ انتهاء مستقبليًا وصالحًا.'), { status: 400 });
  }
  return expiresAt.toISOString();
}

function publicCatalog(token, { logAccess = false } = {}) {
  const catalog = database.prepare(`SELECT c.id, c.client_name, c.company_name, c.offer_name, c.offer_status,
      offer_type AS offerType,
      c.show_city, c.show_category, c.show_details, c.show_company_work, c.brand_id AS brandId,
      c.brand_snapshot_json AS brandSnapshotJson, c.expires_at AS expiresAt, c.active,
      c.link_status AS linkStatus, linked.campaign_id AS campaignId
    FROM client_catalogs c
    LEFT JOIN client_catalog_campaign_links linked ON linked.catalog_id = c.id
    WHERE c.token_hash = ?`).get(tokenHash(token));
  if (!catalog) return null;
  const expired = catalog.expiresAt && Date.parse(catalog.expiresAt) <= Date.now();
  const eventType = expired ? 'expired'
    : catalog.active && catalog.linkStatus === 'active' && catalog.offer_status === 'published' ? 'view' : 'unavailable';
  if (logAccess) {
    database.prepare(`INSERT INTO client_catalog_access_events (catalog_id, event_type, accessed_at)
      VALUES (?, ?, ?)`).run(catalog.id, eventType, new Date().toISOString());
  }
  if (expired || !catalog.active || catalog.linkStatus !== 'active' || catalog.offer_status !== 'published') {
    return { unavailable: true, expired: Boolean(expired) };
  }
  return { catalog: catalogClientPresentation(catalog), expired: false };
}

function clientCatalogSummaries() {
  const outcomes = new Map();
  const acceptedInfluencers = new Map();
  const decidedInfluencers = new Map();
  for (const row of database.prepare(`
    SELECT catalog_id, decision, COUNT(*) AS count
    FROM client_catalog_decisions
    GROUP BY catalog_id, decision
  `).all()) {
    const current = outcomes.get(row.catalog_id) || { acceptedCount: 0, rejectedCount: 0 };
    if (row.decision === 'accepted') current.acceptedCount += Number(row.count || 0);
    if (row.decision === 'rejected') current.rejectedCount += Number(row.count || 0);
    outcomes.set(row.catalog_id, current);
  }
  for (const row of database.prepare(`
    SELECT d.catalog_id AS catalogId, i.record_json AS recordJson
    FROM client_catalog_decisions d
    JOIN client_catalog_items ci ON ci.catalog_id = d.catalog_id AND ci.influencer_id = d.influencer_id
    JOIN influencers i ON i.id = d.influencer_id
    WHERE d.decision = 'accepted'
    ORDER BY d.catalog_id, ci.position
  `).all()) {
    const accounts = acceptedInfluencers.get(row.catalogId) || [];
    const username = primaryUsername(JSON.parse(row.recordJson)).replace(/^@/, '');
    accounts.push(username ? `@${username}` : 'اسم المستخدم الرئيسي غير متوفر');
    acceptedInfluencers.set(row.catalogId, accounts);
  }
  for (const row of database.prepare(`
    SELECT d.catalog_id AS catalogId, d.decision, i.id AS influencerId,
      i.record_json AS recordJson
    FROM client_catalog_decisions d
    JOIN client_catalog_items ci ON ci.catalog_id = d.catalog_id AND ci.influencer_id = d.influencer_id
    JOIN influencers i ON i.id = d.influencer_id
    WHERE d.decision IN ('accepted', 'rejected')
    ORDER BY d.catalog_id, d.decision, ci.position
  `).all()) {
    const records = decidedInfluencers.get(row.catalogId) || { accepted: [], rejected: [] };
    const record = JSON.parse(row.recordJson);
    const accounts = [
      { platform: 'Instagram', username: record['Username I'] || '', followers: record['Followers Count I'] },
      { platform: 'TikTok', username: record['Username T'] || '', followers: record['Followers Count T'] },
      { platform: 'Snapchat', username: record.Username || '', followers: record['Followers Count S'] }
    ].filter((account) => String(account.username || '').trim())
      .map((account) => ({ ...account, username: String(account.username).replace(/^@/, '') }));
    records[row.decision].push({
      id: row.influencerId,
      name: String(record.Name || ''),
      accounts
    });
    decidedInfluencers.set(row.catalogId, records);
  }
  const catalogWorkVideos = new Map();
  for (const row of database.prepare(`SELECT cv.catalog_id AS catalogId, v.id, v.youtube_video_id AS videoId,
      v.video_url AS url, v.title, v.active
    FROM client_catalog_work_videos cv
    JOIN company_work_videos v ON v.id = cv.video_id
    ORDER BY cv.catalog_id, cv.position`).all()) {
    const videos = catalogWorkVideos.get(row.catalogId) || [];
    videos.push({ ...row, active: Boolean(row.active) });
    catalogWorkVideos.set(row.catalogId, videos);
  }
  return database.prepare(`
    SELECT c.id, c.client_name AS clientName, c.company_name AS companyName,
      c.brand_id AS brandId, c.brand_snapshot_json AS brandSnapshotJson,
      c.show_city AS showCity, c.show_category AS showCategory, c.show_details AS showDetails,
      c.show_company_work AS showCompanyWork,
      c.offer_name AS offerName, c.offer_status AS offerStatus,
      c.offer_type AS offerType,
      (SELECT campaign_id FROM client_catalog_campaign_links link WHERE link.catalog_id = c.id) AS campaignId,
      c.link_ciphertext AS linkCiphertext,
      c.link_status AS linkStatus,
      c.expires_at AS expiresAt,
      c.active, c.created_at AS createdAt, c.updated_at AS updatedAt,
      COUNT(ci.influencer_id) AS influencerCount,
      (SELECT COUNT(*) FROM client_catalog_access_events e WHERE e.catalog_id = c.id) AS accessCount,
      (SELECT MAX(e.accessed_at) FROM client_catalog_access_events e WHERE e.catalog_id = c.id) AS lastAccessedAt
    FROM client_catalogs c
    LEFT JOIN client_catalog_items ci ON ci.catalog_id = c.id
    GROUP BY c.id
    ORDER BY c.created_at DESC
  `).all().map((row) => {
    const outcome = outcomes.get(row.id) || { acceptedCount: 0, rejectedCount: 0 };
    const influencerCount = Number(row.influencerCount || 0);
    const { linkCiphertext, ...summary } = row;
    return {
      ...summary,
      brand: getBrandSnapshot(row),
      linkNeedsReissue: row.offerStatus === 'published' && !linkCiphertext,
      linkStatus: row.linkStatus || '',
      active: Boolean(row.active),
      showCity: Boolean(row.showCity !== 0),
      showCategory: Boolean(row.showCategory !== 0),
      showDetails: Boolean(row.showDetails !== 0),
      showCompanyWork: Boolean(row.showCompanyWork),
      companyWorkVideos: catalogWorkVideos.get(row.id) || [],
      workVideoIds: (catalogWorkVideos.get(row.id) || []).map((video) => video.id),
      acceptedCount: outcome.acceptedCount,
      acceptedInfluencers: acceptedInfluencers.get(row.id) || [],
      rejectedCount: outcome.rejectedCount,
      acceptedInfluencerRecords: (decidedInfluencers.get(row.id) || { accepted: [], rejected: [] }).accepted,
      rejectedInfluencers: (decidedInfluencers.get(row.id) || { accepted: [], rejected: [] }).rejected,
      pendingCount: Math.max(influencerCount - outcome.acceptedCount - outcome.rejectedCount, 0)
    };
  });
}

function campaignSummaries() {
  const schedules = new Map();
  const coverageCounts = new Map(database.prepare(`SELECT campaign_id AS campaignId, COUNT(*) AS count
    FROM coverage_videos WHERE campaign_id IS NOT NULL GROUP BY campaign_id`).all()
    .map((row) => [row.campaignId, Number(row.count)]));
  for (const row of database.prepare(`
    SELECT campaign_id AS campaignId, scheduled_at AS scheduledAt
    FROM campaign_schedule
    ORDER BY campaign_id, position
  `).all()) {
    const entries = schedules.get(row.campaignId) || [];
    entries.push(row.scheduledAt);
    schedules.set(row.campaignId, entries);
  }
  const targets = new Map();
  for (const row of database.prepare(`
    SELECT ct.campaign_id AS campaignId, i.id,
      json_extract(i.record_json, '$.Name') AS name,
      json_extract(i.record_json, '$."Profile Image URL"') AS profileImage,
      json_extract(i.record_json, '$.Gender') AS gender,
      json_extract(i.record_json, '$.Main_Username') AS username,
      json_extract(i.record_json, '$.Influencer Status') AS influencerStatus,
      json_extract(i.record_json, '$.Note') AS note,
      json_extract(i.record_json, '$.Price') AS price,
      json_extract(i.record_json, '$.Best Platform') AS platformRaw,
      json_extract(i.record_json, '$.Followers Count I') AS followersInstagram,
      json_extract(i.record_json, '$.Followers Count T') AS followersTikTok,
      json_extract(i.record_json, '$.Followers Count S') AS followersSnapchat,
      json_extract(i.record_json, '$.City') AS influencerCity,
      ct.execution_type AS executionType, ct.visit_date AS visitDate, ct.shipping_status AS shippingStatus,
      ct.visit_time AS visitTime, ct.visit_city AS visitCity, ct.visit_branch AS visitBranch,
      ct.visit_address AS visitAddress, ct.visit_status AS visitStatus,
      ct.visit_notes AS visitNotes, ct.coverage_notes AS coverageNotes,
      ct.contact_status AS contactStatus, ct.participation_status AS participationStatus,
      ct.campaign_price AS campaignPrice, ct.operations_notes AS operationsNotes,
      ct.after_confirmation AS afterConfirmation,
      (SELECT n.note_text FROM campaign_influencer_notes n
        WHERE n.campaign_id = ct.campaign_id AND n.influencer_id = ct.influencer_id) AS campaignInfluencerNote,
      ct.delivery_recipient_name AS recipientName, ct.delivery_recipient_phone AS recipientPhone,
      ct.delivery_courier_contact AS courierContact, ct.delivery_city AS deliveryCity,
      ct.delivery_district AS deliveryDistrict, ct.delivery_address AS deliveryAddress,
      ct.delivery_map_link AS deliveryMapLink, ct.delivery_order_details AS orderDetails,
      ct.delivery_notes AS deliveryNotes,
      ct.gift_details AS giftDetails,
      ct.visit_location AS visitLocation,
      ct.shipping_carrier AS shippingCarrier, ct.tracking_number AS trackingNumber,
      ct.delivery_date AS deliveryDate, ct.gift_details AS giftDetails,
      ct.coverage_status AS coverageStatus,
      ct.visited_at AS visitedAt
    FROM campaign_targets ct
    JOIN influencers i ON i.id = ct.influencer_id
    ORDER BY ct.campaign_id, ct.position
  `).all()) {
    const entries = targets.get(row.campaignId) || [];
    entries.push({
      id: row.id,
      platform: String(row.platformRaw || ''),
      followers: String(String(row.platformRaw || '').toLowerCase().includes('tik') ? row.followersTikTok || ''
        : String(row.platformRaw || '').toLowerCase().includes('snap') ? row.followersSnapchat || '' : row.followersInstagram || ''),
      influencerCity: String(row.influencerCity || ''),
      executionType: row.executionType === 'delivery' ? 'delivery' : 'visit',
      name: String(row.name || 'اسم غير مسجل'),
      profileImage: String(row.profileImage || ''),
      placeholderImage: profilePlaceholderUrl({ Gender: row.gender }),
      username: String(row.username || ''),
      influencerStatus: row.influencerStatus === 'Inactive' ? 'Inactive' : 'Active',
      note: String(row.note || ''),
      price: String(row.price || ''),
      visitDate: row.visitDate || '',
      visitTime: row.visitTime || '',
      visitCity: row.visitCity || '',
      visitBranch: row.visitBranch || '',
      visitAddress: row.visitAddress || '',
      visitStatus: row.visitStatus || 'pending_confirmation',
      visitNotes: row.visitNotes || '',
      coverageNotes: row.coverageNotes || '',
      contactStatus: row.contactStatus || 'not_contacted',
      participationStatus: row.participationStatus || 'pending',
      campaignPrice: row.campaignPrice || '',
      operationsNotes: row.operationsNotes || '',
      afterConfirmation: row.afterConfirmation || '',
      campaignInfluencerNote: row.campaignInfluencerNote || '',
      visitLocation: row.visitLocation || '',
      shippingStatus: row.shippingStatus || 'not_shipped',
      recipientName: row.recipientName || '',
      recipientPhone: row.recipientPhone || '',
      courierContact: row.courierContact || '',
      deliveryCity: row.deliveryCity || '',
      deliveryDistrict: row.deliveryDistrict || '',
      deliveryAddress: row.deliveryAddress || '',
      deliveryMapLink: row.deliveryMapLink || '',
      orderDetails: row.orderDetails || '',
      deliveryNotes: row.deliveryNotes || '',
      giftDetails: row.giftDetails || '',
      shippingCarrier: row.shippingCarrier || '',
      trackingNumber: row.trackingNumber || '',
      deliveryDate: row.deliveryDate || '',
      coverageStatus: row.coverageStatus || 'pending',
      visitedAt: row.visitedAt || ''
    });
    targets.set(row.campaignId, entries);
  }
  return database.prepare(`
    SELECT id, campaign_name AS campaignName, company_name AS companyName, active,
      campaign_type AS legacyCampaignType, execution_mode AS campaignType,
      execution_mode AS executionMode, qr_enabled AS qrEnabled, service_type AS serviceType,
      field_visibility AS fieldVisibility,
      start_date AS startDate, end_date AS endDate,
      created_at AS createdAt, updated_at AS updatedAt,
      agreed_visits AS agreedVisits, weekly_visit_target AS weeklyVisitTarget
    FROM campaigns
    ORDER BY updated_at DESC, created_at DESC
  `).all().map((campaign) => {
    const campaignTargets = targets.get(campaign.id) || [];
    const visitTargets = campaignTargets.filter((target) => target.executionType === 'visit');
    const visitScheduledCount = visitTargets.filter((target) => target.visitDate && target.visitTime).length;
    const visitCompletedCount = completedPresentationVisits(visitTargets);
    return {
      ...campaign,
      active: Boolean(campaign.active),
      qrEnabled: Boolean(campaign.qrEnabled),
      fieldVisibility: normalizeCampaignVisibility(campaign.fieldVisibility, campaign.campaignType),
      schedules: schedules.get(campaign.id) || [],
      targets: campaignTargets,
      visitScheduledCount,
      visitCompletedCount,
      visitUnscheduledCount: campaign.agreedVisits === null ? null : Math.max(Number(campaign.agreedVisits) - visitScheduledCount, 0),
      visitCancelledCount: visitTargets.filter((target) => target.visitStatus === 'cancelled').length,
      visitNotDoneCount: visitTargets.filter((target) => target.visitStatus === 'not_done').length,
      coverageCount: coverageCounts.get(campaign.id) || 0,
      coverageCompleted: campaignTargets.filter((target) => target.coverageStatus === 'completed').length,
      coveragePending: campaignTargets.filter((target) => target.coverageStatus === 'pending').length,
      coverageNotCompleted: campaignTargets.filter((target) => target.coverageStatus === 'not_completed').length
    };
  });
}

function normalizeCampaignVisibility(value, campaignType) {
  let input = value;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { input = {}; }
  }
  if (campaignType === 'mix') {
    return {
      ...normalizeCampaignVisibility(input, 'visit'),
      ...normalizeCampaignVisibility(input, 'delivery')
    };
  }
  const allowed = campaignType === 'visit' ? visitFieldKeys : deliveryFieldKeys;
  const configured = input && typeof input === 'object' && !Array.isArray(input) ? input[campaignType] : null;
  return {
    [campaignType]: Object.fromEntries(allowed.map((field) => [
      field,
      configured && typeof configured[field] === 'boolean' ? configured[field] : defaultCampaignVisibility[campaignType][field]
    ]))
  };
}

function validateCampaignVisibility(value, campaignType, fallback) {
  if (value === undefined) return fallback || structuredClone(defaultCampaignVisibility);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('إعدادات ظهور الحقول غير صالحة.'), { status: 400 });
  }
  const keys = campaignType === 'visit' ? visitFieldKeys : deliveryFieldKeys;
  const scoped = value[campaignType] && typeof value[campaignType] === 'object' ? value[campaignType] : value;
  const result = { [campaignType]: {} };
  for (const key of keys) {
    const visible = scoped[key] ?? fallback?.[campaignType]?.[key] ?? true;
    if (typeof visible !== 'boolean') throw Object.assign(new Error(`إعداد ظهور الحقل ${key} غير صالح.`), { status: 400 });
    result[campaignType][key] = visible;
  }
  return result;
}

function normalizeCampaignTargets(body, campaignType, startDate, endDate) {
  const rawTargets = Array.isArray(body.targets) ? body.targets : [];
  const targetIds = Array.isArray(body.targetIds) ? body.targetIds : rawTargets.map((target) => target?.id);
  const ids = [...new Set(targetIds.filter((id) => typeof id === 'string'))];
  if (!ids.length) throw Object.assign(new Error('حدد مؤثرًا واحدًا على الأقل في قائمة الكامبين.'), { status: 400 });
  const detailsById = new Map(rawTargets.filter((target) => target && typeof target.id === 'string').map((target) => [target.id, target]));
  const targets = ids.map((id) => {
    const detail = detailsById.get(id) || {};
    const executionType = campaignType === 'mix' ? String(detail.executionType || 'visit') : campaignType;
    if (!['visit', 'delivery'].includes(executionType)) {
      throw Object.assign(new Error('اختر زيارة أو توصيلًا لكل مؤثر في الحملة المختلطة.'), { status: 400 });
    }
    const visitDate = String(detail.visitDate ?? startDate ?? '').trim();
    const visitTime = String(detail.visitTime || '').trim();
    const visitCity = String(detail.visitCity || '').trim();
    const visitBranch = String(detail.visitBranch || '').trim();
    const visitLocation = String(detail.visitLocation || '').trim();
    const visitAddress = String(detail.visitAddress || '').trim();
    const visitStatus = String(detail.visitStatus || 'pending_confirmation');
    const visitStatusReason = String(detail.visitStatusReason || '').trim();
    const visitNotes = String(detail.visitNotes || '').trim();
    const coverageNotes = String(detail.coverageNotes || '').trim();
    const shippingAliases = { not_shipped: 'pending_preparation', in_progress: 'shipped' };
    const shippingStatus = shippingAliases[String(detail.shippingStatus || 'pending_preparation')] || String(detail.shippingStatus || 'pending_preparation');
    const recipientName = String(detail.recipientName || '').trim().replace(/\s+/g, ' ');
    const recipientPhone = String(detail.recipientPhone || '').trim();
    const courierContact = String(detail.courierContact || '').trim();
    const deliveryCity = String(detail.deliveryCity || '').trim();
    const deliveryDistrict = String(detail.deliveryDistrict || '').trim();
    const deliveryAddress = String(detail.deliveryAddress || '').trim();
    const deliveryMapLink = String(detail.deliveryMapLink || '').trim();
    const orderDetails = String(detail.orderDetails || '').trim();
    const deliveryNotes = String(detail.deliveryNotes || '').trim();
    const giftDetails = String(detail.giftDetails || '').trim();
    const shippingCarrier = String(detail.shippingCarrier || '').trim();
    const trackingNumber = String(detail.trackingNumber || '').trim();
    const deliveryDate = String(detail.deliveryDate || '').trim();
    const coverageStatus = String(detail.coverageStatus || 'pending');
    if (!shippingStatuses.has(shippingStatus)) throw Object.assign(new Error('حالة الشحن غير صالحة.'), { status: 400 });
    if (!visitStatuses.has(visitStatus)) throw Object.assign(new Error('حالة الزيارة غير صالحة.'), { status: 400 });
    if (!['pending', 'completed', 'not_completed'].includes(coverageStatus)) throw Object.assign(new Error('حالة التغطية غير صالحة.'), { status: 400 });
    if (visitTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(visitTime)) throw Object.assign(new Error('وقت الزيارة غير صالح.'), { status: 400 });
    if (executionType === 'delivery' && recipientName.split(' ').filter(Boolean).length < 2) throw Object.assign(new Error('اسم المستلم مطلوب ويتكون من اسمين على الأقل.'), { status: 400 });
    if (executionType === 'delivery' && recipientPhone && normalizePhoneDigits(recipientPhone).length < 7) throw Object.assign(new Error('رقم هاتف المستلم غير صالح.'), { status: 400 });
    const lengths = [
      [visitCity,100], [visitBranch,150], [visitLocation,500], [visitAddress,500], [visitNotes,2000], [coverageNotes,2000],
      [recipientName,150], [recipientPhone,40], [courierContact,150], [deliveryCity,100],
      [deliveryDistrict,120], [deliveryAddress,500], [deliveryMapLink,1000], [orderDetails,2000],
      [deliveryNotes,2000], [giftDetails,2000], [shippingCarrier,100], [trackingNumber,150]
    ];
    if (visitStatusReason.length > 500 || lengths.some(([value, max]) => value.length > max)) {
      throw Object.assign(new Error('أحد تفاصيل الزيارة أو التوصيل يتجاوز الحد المسموح.'), { status: 400 });
    }
    if (deliveryMapLink) {
      let mapUrl;
      try { mapUrl = new URL(deliveryMapLink); } catch {}
      if (!mapUrl || !['http:', 'https:'].includes(mapUrl.protocol)) throw Object.assign(new Error('رابط الموقع يجب أن يبدأ بـ HTTPS أو HTTP.'), { status: 400 });
    }
    if (executionType === 'visit') {
      if (visitTime && !visitDate) {
        throw Object.assign(new Error('حدد تاريخ الزيارة قبل إدخال وقتها.'), { status: 400 });
      }
      if (visitDate) {
        const visitTimestamp = Date.parse(`${visitDate}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(visitDate) || !Number.isFinite(visitTimestamp)
          || new Date(visitTimestamp).toISOString().slice(0, 10) !== visitDate
          || (startDate && visitDate < startDate) || (endDate && visitDate > endDate)) {
          throw Object.assign(new Error('تاريخ الزيارة غير صالح أو خارج فترة الحملة.'), { status: 400 });
        }
      }
    } else if (deliveryDate) {
      const deliveryTimestamp = Date.parse(`${deliveryDate}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate) || !Number.isFinite(deliveryTimestamp) || new Date(deliveryTimestamp).toISOString().slice(0, 10) !== deliveryDate) {
        throw Object.assign(new Error('تاريخ التوصيل غير صالح.'), { status: 400 });
      }
    }
    return {
      id,
      executionType,
      visitDate: executionType === 'visit' ? visitDate : '',
      visitTime: executionType === 'visit' ? visitTime : '',
      visitCity: executionType === 'visit' ? visitCity : '',
      visitBranch: executionType === 'visit' ? visitBranch : '',
      visitLocation: executionType === 'visit' ? visitLocation : '',
      visitAddress: executionType === 'visit' ? visitAddress : '',
      visitStatus: executionType === 'visit' ? visitStatus : '',
      visitStatusReason: executionType === 'visit' ? visitStatusReason : '',
      visitNotes: executionType === 'visit' ? visitNotes : '',
      coverageNotes,
      shippingStatus: executionType === 'delivery' ? shippingStatus : '',
      recipientName: executionType === 'delivery' ? recipientName : '',
      recipientPhone: executionType === 'delivery' ? recipientPhone : '',
      courierContact: executionType === 'delivery' ? courierContact : '',
      deliveryCity: executionType === 'delivery' ? deliveryCity : '',
      deliveryDistrict: executionType === 'delivery' ? deliveryDistrict : '',
      deliveryAddress: executionType === 'delivery' ? deliveryAddress : '',
      deliveryMapLink: executionType === 'delivery' ? deliveryMapLink : '',
      orderDetails: executionType === 'delivery' ? orderDetails : '',
      deliveryNotes: executionType === 'delivery' ? deliveryNotes : '',
      giftDetails: executionType === 'delivery' ? giftDetails : '',
      shippingCarrier: executionType === 'delivery' ? shippingCarrier : '',
      trackingNumber: executionType === 'delivery' ? trackingNumber : '',
      deliveryDate: executionType === 'delivery' ? deliveryDate : '',
      coverageStatus
    };
  });
  return targets;
}

function validateCampaignDetails(body) {
  const campaignName = String(body.campaignName || '').trim();
  const companyName = String(body.companyName || '').trim();
  const campaignType = String(body.campaignType || '').trim();
  const serviceType = String(body.serviceType || 'influencer').trim();
  let startDate = String(body.startDate || '').trim();
  let endDate = String(body.endDate || '').trim();
  const schedules = Array.isArray(body.schedules) ? body.schedules : [];
  const normalizedSchedules = schedules.map((value) => {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
    return new Date(value).toISOString();
  });
  if (schedules.length > 100 || normalizedSchedules.includes(null)) {
    throw Object.assign(new Error('توجد مواعيد غير صالحة أو أكثر من 100 موعد.'), { status: 400 });
  }
  if ((!startDate || !endDate) && normalizedSchedules.length && !normalizedSchedules.includes(null)) {
    const days = normalizedSchedules.map((value) => value.slice(0, 10)).sort();
    startDate ||= days[0];
    endDate ||= days.at(-1);
  }
  if (!campaignName || campaignName.length > 150 || !companyName || companyName.length > 150) {
    throw Object.assign(new Error('أدخل اسم الكامبين واسم الشركة (بحد أقصى 150 حرفًا لكل منهما).'), { status: 400 });
  }
  if (!['visit', 'delivery', 'mix'].includes(campaignType)) throw Object.assign(new Error('اختر نوع التنفيذ: زيارة أو توصيل أو ميكس.'), { status: 400 });
  if (!['ugc', 'influencer', 'mix'].includes(serviceType)) throw Object.assign(new Error('اختر نوع الخدمة: UGC أو مؤثر أو مزيج.'), { status: 400 });
  const validDate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
  };
  if ((startDate && !validDate(startDate)) || (endDate && !validDate(endDate))
    || (startDate && endDate && startDate > endDate)) {
    throw Object.assign(new Error('أدخل تاريخ بداية ونهاية صحيحين للحملة.'), { status: 400 });
  }
  const optionalCount = (value, label, maximum, allowZero) => {
    if (value === undefined || value === null || value === '') return null;
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < (allowZero ? 0 : 1) || count > maximum) {
      throw Object.assign(new Error(`${label} غير صالح.`), { status: 400 });
    }
    return count;
  };
  const agreedVisits = optionalCount(body.agreedVisits, 'إجمالي الزيارات المتفق عليها', 1000000, true);
  const weeklyVisitTarget = optionalCount(body.weeklyVisitTarget, 'الهدف الأسبوعي للزيارات', 100000, false);
  const fieldVisibility = campaignType === 'mix'
    ? {
      ...validateCampaignVisibility(body.fieldVisibility, 'visit'),
      ...validateCampaignVisibility(body.fieldVisibility, 'delivery')
    }
    : validateCampaignVisibility(body.fieldVisibility, campaignType);
  const qrEnabled = body.qrEnabled === undefined ? false : asBoolean(body.qrEnabled, null);
  if (qrEnabled === null) throw Object.assign(new Error('إعداد رمز QR غير صالح.'), { status: 400 });
  return {
    campaignName, companyName, campaignType,
    storedCampaignType: campaignType === 'delivery' ? 'delivery' : 'visit',
    serviceType, startDate: startDate || null, endDate: endDate || null, schedules: normalizedSchedules,
    agreedVisits, weeklyVisitTarget, fieldVisibility, qrEnabled
  };
}

function recordCampaignVisitStatusChange({
  campaignId, influencerId, oldStatus, newStatus, source, actor, createdAt, reason = ''
}) {
  if (oldStatus === newStatus) return;
  database.prepare(`INSERT INTO campaign_visit_status_history
    (id, campaign_id, influencer_id, old_status, new_status, source, actor_user_id, actor_username, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomBytes(16).toString('hex'), campaignId, influencerId, oldStatus || null,
      newStatus, source, actor?.id || null, actor?.username || '', reason, createdAt);
}

function saveInfluencer(id, record, { deriveMainUsername = true, includeMainUsernameChange = false } = {}) {
  const existing = database.prepare('SELECT record_json FROM influencers WHERE id = ?').get(id);
  const fallback = existing ? JSON.parse(existing.record_json || '{}') : null;
  const derivation = deriveMainUsername
    ? deriveMainAccountFields(record, fallback, { includeChange: true })
    : { record, change: null };
  if (!existing) {
    const accountConflict = findChangedSocialAccountConflict(record);
    if (accountConflict) {
      throw Object.assign(new Error(
        `حساب ${accountConflict.platform} مرتبط بالفعل بالمؤثر: ${accountConflict.influencerNames.join('، ') || accountConflict.influencerIds.join('، ')}؛ لم يتم تغيير الملكية.`
      ), { status: 409 });
    }
  }
  const phoneKey = normalizePhone(record);
  if (!existing && influencerQrSchemaReady) {
    const credentials = newPublicVisitCheckinCredentials();
    if (credentials) {
      const qrId = randomBytes(16).toString('hex');
      const qrUrl = `/visit-checkin/${decryptLinkToken(credentials.linkCiphertext)}`;
      database.prepare(`
        INSERT INTO influencers
          (id, record_json, phone_key, qr_token_hash, qr_link_ciphertext, qr_id, qr_url, qr_enabled, qr_issued_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(id, JSON.stringify(record), phoneKey, credentials.tokenHash,
        credentials.linkCiphertext, qrId, qrUrl, new Date().toISOString());
    } else {
      database.prepare(`
        INSERT INTO influencers (id, record_json, phone_key) VALUES (?, ?, ?)
      `).run(id, JSON.stringify(record), phoneKey);
    }
  } else {
    database.prepare(`
      INSERT INTO influencers (id, record_json, phone_key) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json, phone_key = excluded.phone_key
    `).run(id, JSON.stringify(record), phoneKey);
  }
  const savedRecord = { ...record, id };
  return includeMainUsernameChange
    ? { record: savedRecord, mainUsernameChange: derivation.change?.changed ? derivation.change : null }
    : savedRecord;
}

function platformAccountKey(record, field) {
  const value = record?.[field.username]
    || field.aliases.map((alias) => record?.[alias]).find((item) => String(item || '').trim());
  const username = normalizedImportUsername(value);
  return username ? `${field.platform}\0${username}` : '';
}

function findChangedSocialAccountConflict(record, excludedId = '', previousRecord = null) {
  const previousKeys = new Set(previousRecord
    ? influencerImportAccountFields.map((field) => platformAccountKey(previousRecord, field)).filter(Boolean)
    : []);
  const requested = new Map();
  for (const field of influencerImportAccountFields) {
    const key = platformAccountKey(record, field);
    if (key && !previousKeys.has(key)) requested.set(key, field.platform);
  }
  if (!requested.size) return null;

  const conflicts = new Map();
  const existingRecords = database.prepare('SELECT id, record_json FROM influencers WHERE id != ?').all(excludedId);
  for (const row of existingRecords) {
    const existing = JSON.parse(row.record_json || '{}');
    for (const field of influencerImportAccountFields) {
      const candidates = [existing[field.username], ...field.aliases.map((alias) => existing[alias])];
      for (const candidate of candidates) {
        const handle = normalizedImportUsername(candidate);
        if (!handle) continue;
        const key = `${field.platform}\0${handle}`;
        if (!requested.has(key)) continue;
        const owners = conflicts.get(key) || new Map();
        owners.set(row.id, String(existing.Name || '').trim());
        conflicts.set(key, owners);
      }
    }
  }
  const conflict = [...conflicts].find(([, owners]) => owners.size);
  return conflict
    ? {
      platform: requested.get(conflict[0]),
      influencerIds: [...conflict[1].keys()],
      influencerNames: [...new Set([...conflict[1].values()].filter(Boolean))]
    }
    : null;
}

function loginLimit(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return { allowed: true };
  if (entry.lockedUntil > Date.now()) return { allowed: false, seconds: Math.ceil((entry.lockedUntil - Date.now()) / 1000) };
  if (entry.lockedUntil) loginAttempts.delete(ip);
  return { allowed: true };
}

function recordLoginFailure(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= loginMaxAttempts) entry.lockedUntil = Date.now() + loginLockoutMinutes * 60 * 1000;
  loginAttempts.set(ip, entry);
  return entry;
}

function clearLoginFailures(ip) { loginAttempts.delete(ip); }

function logLoginAttempt(channel, outcome, address, details = {}) {
  console.warn(JSON.stringify({ event: 'auth.login', channel, outcome, address, ...details }));
}

function loginLockedMessage(seconds) {
  return `تم قفل الدخول. حاول مرة أخرى خلال ${Math.max(1, Math.ceil(seconds / 60))} دقيقة.`;
}

function allowResetAttempt(ip, action, limit, windowMs) {
  const key = `${action}:${ip}`;
  const now = Date.now();
  const entry = resetAttempts.get(key);
  if (!entry || entry.expiresAt <= now) {
    resetAttempts.set(key, { count: 1, expiresAt: now + windowMs });
    return { allowed: true };
  }
  if (entry.count >= limit) return { allowed: false, seconds: Math.ceil((entry.expiresAt - now) / 1000) };
  entry.count += 1;
  return { allowed: true };
}

async function handleApi(request, response, url) {
  const pathname = url.pathname;
  const method = request.method || 'GET';
  if (/^\/api\/client-(?:accounts|portal)(?:\/|$)/.test(pathname)
    || pathname === '/api/client-portal-templates' || pathname.startsWith('/api/client-portal-templates/')) {
    json(response, 410, { error: 'واجهات حسابات العملاء القديمة لم تعد متاحة. استخدم روابط العروض العامة المستقلة.' });
    return;
  }
  const usersCount = database.prepare('SELECT COUNT(*) AS count FROM users').get().count;

  if (pathname === '/api/app-info' && method === 'GET') {
    json(response, 200, {
      version: appVersion,
      commit: appCommit,
      demoMode: process.env.FIKRATAK_DEMO_MODE === '1'
    });
    return;
  }

  if (method !== 'GET' && !verifySameOrigin(request)) {
    json(response, 403, { error: 'تم رفض الطلب لمصدر غير موثوق. تأكد أن FIKRATAK_ALLOWED_ORIGINS يطابق عنوان HTTPS في المتصفح تمامًا، بما في ذلك www إن وُجدت، ثم أعد تشغيل الخدمة.' });
    return;
  }

  const presentationLogoMatch = pathname.match(/^\/api\/campaign-presentations\/([A-Za-z0-9_-]{40,60})\/client-logo$/);
  if (presentationLogoMatch && (method === 'GET' || method === 'HEAD')) {
    const logo = database.prepare(`SELECT logo.mime_type AS mimeType, logo.file_data AS fileData
      FROM campaign_presentations p
      JOIN campaign_presentation_client_logos logo ON logo.presentation_id = p.id
      JOIN campaigns c ON c.id = p.campaign_id AND c.execution_mode IN ('visit', 'delivery', 'mix')
        AND (c.active = 1 OR p.presentation_mode = 'visits')
      WHERE p.token_hash = ? AND p.active = 1 AND p.link_status = 'active'`)
      .get(tokenHash(presentationLogoMatch[1]));
    if (!logo) { json(response, 404, { error: 'شعار العميل غير متاح.' }); return; }
    response.writeHead(200, {
      'Content-Type': logo.mimeType,
      'Content-Length': logo.fileData.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(method === 'HEAD' ? undefined : logo.fileData);
    return;
  }

  const publicVisitScheduleMatch = pathname.match(/^\/api\/public-visit-schedules\/([A-Za-z0-9_-]{40,60})$/);
  if (publicVisitScheduleMatch && method === 'GET') {
    const schedule = publicVisitSchedule(publicVisitScheduleMatch[1]);
    if (!schedule) { json(response, 404, { error: 'هذا الرابط غير متاح حالياً' }); return; }
    json(response, 200, schedule);
    return;
  }

  const publicVisitCheckinMatch = pathname.match(/^\/api\/public-visit-checkin\/([A-Za-z0-9_-]{40,60})$/);
  if (publicVisitCheckinMatch && method === 'POST') {
    const token = publicVisitCheckinMatch[1];
    if (!visitQrSchemaReady) {
      json(response, 200, { status: 'invalid' });
      return;
    }
    let target = database.prepare(`SELECT v.id, v.visit_date AS visitDate,
        v.start_time AS visitTime, v.end_time AS visitEndTime,
        v.branch_name AS visitBranch, s.title AS placeName,
        s.client_name AS clientName, s.client_company AS clientCompany,
        c.company_name AS companyName,
        v.status_override AS statusOverride, v.confirmed_at AS confirmedAt,
        v.qr_enabled AS qrEnabled, i.record_json AS recordJson,
        s.active AS scheduleActive, s.status AS scheduleStatus
      FROM public_visits v
      JOIN public_visit_schedules s ON s.id = v.schedule_id
      LEFT JOIN campaigns c ON c.id = s.campaign_id
      JOIN influencers i ON i.id = v.influencer_id
      WHERE v.qr_token_hash = ? AND i.archived_at IS NULL`)
      .get(tokenHash(token));
    if (!target && influencerQrSchemaReady) {
      const influencer = database.prepare(`SELECT id, record_json AS recordJson, qr_enabled AS qrEnabled
        FROM influencers
        WHERE qr_token_hash = ? AND archived_at IS NULL`)
        .get(tokenHash(token));
      if (influencer) {
        const now = riyadhClock();
        const appointment = publicInfluencerQrAppointments(influencer.id, now)[0];
        if (appointment) {
          target = {
            id: appointment.visitId,
            offerVisitId: appointment.offerVisitId || '',
            visitDate: appointment.visitDate,
            visitTime: appointment.visitTime,
            visitEndTime: appointment.visitEndTime,
            visitBranch: appointment.branchName,
            placeName: appointment.placeName,
            brandName: appointment.brandName,
            city: appointment.city,
            statusOverride: appointment.statusOverride || null,
            confirmedAt: appointment.confirmedAt || null,
            qrEnabled: Boolean(influencer.qrEnabled),
            recordJson: influencer.recordJson,
            scheduleActive: 1,
            scheduleStatus: 'published',
            permanentInfluencerId: influencer.id
          };
        } else {
          target = {
            id: '', visitDate: now.date, statusOverride: null, confirmedAt: null,
            qrEnabled: Boolean(influencer.qrEnabled), recordJson: influencer.recordJson,
            scheduleActive: 1, scheduleStatus: 'published', permanentNoVisit: true,
            permanentInfluencerId: influencer.id
          };
        }
      }
    }
    const address = requestAddress(request);
    const allowed = addPublicVisitCheckinAttempt(address);
    if (!allowed) {
      if (target) {
        const attemptedAt = new Date().toISOString();
        if (target.permanentNoVisit) {
          database.prepare(`INSERT INTO influencer_qr_scan_attempts
            (id, influencer_id, outcome, reason, attempted_at, device_type)
            VALUES (?, ?, 'rate_limited', 'rate_limited', ?, ?)`)
            .run(randomBytes(16).toString('hex'), target.permanentInfluencerId,
              attemptedAt, visitDeviceType(request.headers['user-agent']));
        } else {
        database.prepare(`INSERT INTO public_visit_scan_attempts
          (id, visit_id, outcome, reason, attempted_at, geolocation_status, device_type)
          VALUES (?, ?, 'rejected', 'rate_limited', ?, 'unavailable', ?)`)
          .run(randomBytes(16).toString('hex'), target.id, attemptedAt,
            visitDeviceType(request.headers['user-agent']));
        }
      }
      json(response, 200, { status: 'invalid' });
      return;
    }
    if (!target) {
      json(response, 200, { status: 'invalid' });
      return;
    }
    if (target.permanentNoVisit) {
      const attemptedAt = new Date().toISOString();
      database.prepare(`INSERT INTO influencer_qr_scan_attempts
        (id, influencer_id, outcome, reason, attempted_at, device_type)
        VALUES (?, ?, 'no_visit', 'no_visit_today', ?, ?)`)
        .run(randomBytes(16).toString('hex'), target.permanentInfluencerId,
          attemptedAt, visitDeviceType(request.headers['user-agent']));
      json(response, 200, { status: 'no_visit', message: 'لا توجد زيارة مؤهلة اليوم' });
      return;
    }
    if (target.permanentInfluencerId) {
      let body = {};
      try { body = await readJson(request); } catch {}
      const attemptedAt = new Date().toISOString();
      const latitude = Number(body.latitude);
      const longitude = Number(body.longitude);
      const accuracy = Number(body.accuracy);
      const validGeo = body.locationAvailable === true
        && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
        && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
        && Number.isFinite(accuracy) && accuracy >= 0;
      const record = JSON.parse(target.recordJson || '{}');
      const deviceType = visitDeviceType(request.headers['user-agent']);
      if (!target.qrEnabled || !target.scheduleActive || target.scheduleStatus !== 'published') {
        database.prepare(`INSERT INTO influencer_qr_scan_attempts
          (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type, latitude, longitude, accuracy)
          VALUES (?, ?, ?, 'invalid', 'code_disabled', ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
            attemptedAt, deviceType, validGeo ? latitude : null, validGeo ? longitude : null,
            validGeo ? accuracy : null);
        json(response, 200, { status: 'invalid', message: 'الكود غير صالح أو موقوف' });
        return;
      }
      if (target.statusOverride === 'cancelled') {
        database.prepare(`INSERT INTO influencer_qr_scan_attempts
          (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type, latitude, longitude, accuracy)
          VALUES (?, ?, ?, 'cancelled', 'cancelled', ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
            attemptedAt, deviceType, validGeo ? latitude : null, validGeo ? longitude : null,
            validGeo ? accuracy : null);
        json(response, 200, { status: 'cancelled', message: 'الزيارة ملغاة' });
        return;
      }
      if (target.confirmedAt || target.statusOverride === 'completed') {
        database.prepare(`INSERT INTO influencer_qr_scan_attempts
          (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type)
          VALUES (?, ?, ?, 'already_confirmed', 'already_confirmed', ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
            attemptedAt, deviceType);
        json(response, 200, {
          status: 'already_confirmed',
          message: 'تم التأكيد مسبقاً',
          influencerName: String(record.Name || ''),
          restaurantName: String(target.placeName || target.visitBranch || ''),
          branchName: String(target.visitBranch || ''),
          visitDate: String(target.visitDate || ''),
          visitTime: String(target.visitTime || '')
        });
        return;
      }
      database.exec('BEGIN IMMEDIATE');
      let confirmed = false;
      try {
        if (target.offerVisitId) {
          const update = database.prepare(`UPDATE client_offer_visits SET confirmed_at = ?,
            confirmation_source = 'qr', status_override = 'completed',
            updated_at = ? WHERE id = ? AND confirmed_at IS NULL
            AND COALESCE(status_override, '') != 'cancelled'`);
          confirmed = update.run(attemptedAt, attemptedAt, target.offerVisitId).changes > 0;
        } else if (target.id && !target.id.includes(':')) {
          const update = database.prepare(`UPDATE public_visits SET confirmed_at = ?,
            confirmation_source = 'qr', confirmation_actor_username = 'QR',
            updated_at = ? WHERE id = ? AND confirmed_at IS NULL
            AND COALESCE(status_override, '') != 'cancelled'`);
          confirmed = update.run(attemptedAt, attemptedAt, target.id).changes > 0;
        } else if (target.id && target.id.includes(':')) {
          const [campaignId, influencerId] = target.id.split(':');
          const update = database.prepare(`UPDATE campaign_targets SET visit_status = 'completed',
            visited_at = COALESCE(visited_at, ?), confirmation_source = 'qr',
            confirmation_actor_username = 'QR', updated_at = ? WHERE campaign_id = ? AND influencer_id = ?
            AND COALESCE(visit_status, '') != 'cancelled' AND COALESCE(visit_status, '') != 'completed'`);
          confirmed = update.run(attemptedAt, attemptedAt, campaignId, influencerId).changes > 0;
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      if (!confirmed) {
        database.prepare(`INSERT INTO influencer_qr_scan_attempts
          (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type)
          VALUES (?, ?, ?, 'already_confirmed', 'already_confirmed', ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
            attemptedAt, deviceType);
        json(response, 200, { status: 'already_confirmed', message: 'تم التأكيد مسبقاً' });
        return;
      }
      database.prepare(`INSERT INTO influencer_qr_scan_attempts
        (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type, latitude, longitude, accuracy)
        VALUES (?, ?, ?, 'confirmed', 'scan_registered', ?, ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
          attemptedAt, deviceType, validGeo ? latitude : null, validGeo ? longitude : null,
          validGeo ? accuracy : null);
      if (target.offerVisitId) {
        database.prepare(`INSERT INTO client_offer_visit_attempts
          (id, visit_id, influencer_id, outcome, reason, attempted_at, latitude, longitude, accuracy, device_type)
          VALUES (?, ?, ?, 'confirmed', 'scan_registered', ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.offerVisitId, target.permanentInfluencerId,
            attemptedAt, validGeo ? latitude : null, validGeo ? longitude : null,
            validGeo ? accuracy : null, deviceType);
      }
      json(response, 200, {
        status: 'confirmed',
        message: 'تم تأكيد الزيارة',
        influencerName: String(record.Name || ''),
        influencerImage: profileImageSourceUrl(record) || '',
        brandName: String(target.brandName || defaultBrandSettings.fkretk.nameAr),
        restaurantName: String(target.placeName || target.scheduleTitle || target.clientCompany || target.clientName || target.visitBranch || ''),
        branchName: String(target.visitBranch || ''),
        city: String(target.city || ''),
        visitDate: String(target.visitDate || ''),
        visitTime: String(target.visitTime || ''),
        visitEndTime: String(target.visitEndTime || '')
      });
      return;
    }
    let body;
    try { body = await readJson(request); }
    catch {
      const attemptedAt = new Date().toISOString();
      database.prepare(`INSERT INTO public_visit_scan_attempts
        (id, visit_id, outcome, reason, attempted_at, geolocation_status, device_type)
        VALUES (?, ?, 'rejected', 'invalid_payload', ?, 'unavailable', ?)`)
        .run(randomBytes(16).toString('hex'), target.id, attemptedAt,
          visitDeviceType(request.headers['user-agent']));
      json(response, 200, { status: 'invalid' });
      return;
    }

    const attemptedAt = new Date().toISOString();
    if (!target.qrEnabled || !target.scheduleActive || target.scheduleStatus !== 'published') {
      database.prepare(`INSERT INTO public_visit_scan_attempts
        (id, visit_id, outcome, reason, attempted_at, geolocation_status, device_type)
        VALUES (?, ?, 'rejected', 'code_disabled', ?, 'unavailable', ?)`)
        .run(randomBytes(16).toString('hex'), target.id, attemptedAt,
          visitDeviceType(request.headers['user-agent']));
      json(response, 200, { status: 'invalid', message: 'الكود غير صالح أو موقوف' });
      return;
    }
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    const accuracy = Number(body.accuracy);
    const geoTimestamp = Number(body.geoTimestamp);
    const validGeo = body.locationAvailable === true
      && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
      && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
      && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 100000
      && Number.isFinite(geoTimestamp)
      && geoTimestamp >= Date.now() - 10 * 60 * 1000
      && geoTimestamp <= Date.now() + 30 * 1000;
    const deviceType = visitDeviceType(request.headers['user-agent']);
    const scanLocation = validGeo ? {
      latitude, longitude, accuracy, geolocationAt: new Date(geoTimestamp).toISOString()
    } : { latitude: null, longitude: null, accuracy: null, geolocationAt: null };
    const insertAttempt = (outcome, reason = '') => {
      database.prepare(`INSERT INTO public_visit_scan_attempts
        (id, visit_id, outcome, reason, attempted_at, latitude, longitude, accuracy,
         geolocation_at, geolocation_status, device_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), target.id, outcome, reason, attemptedAt,
          scanLocation.latitude, scanLocation.longitude, scanLocation.accuracy,
          scanLocation.geolocationAt, validGeo ? 'available' : 'unavailable', deviceType);
      if (target.permanentInfluencerId) {
        const permanentOutcome = outcome === 'accepted' ? 'confirmed'
          : outcome === 'already_confirmed' ? 'already_confirmed'
          : reason === 'cancelled' ? 'cancelled' : 'invalid';
        database.prepare(`INSERT INTO influencer_qr_scan_attempts
          (id, influencer_id, visit_id, outcome, reason, attempted_at, device_type, latitude, longitude, accuracy)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), target.permanentInfluencerId, target.id,
            permanentOutcome, reason, attemptedAt, deviceType,
            scanLocation.latitude, scanLocation.longitude, scanLocation.accuracy);
      }
    };

    if (target.statusOverride === 'cancelled') {
      insertAttempt('rejected', 'cancelled');
      json(response, 200, { status: 'cancelled', message: 'الزيارة ملغاة' });
      return;
    }
    if (!isVisitDateTodayInRiyadh(target.visitDate)) {
      insertAttempt('rejected', 'wrong_visit_day');
      json(response, 200, { status: 'wrong_day', message: 'الزيارة خارج تاريخها المحدد' });
      return;
    }
    if (target.confirmedAt || target.statusOverride === 'completed') {
      insertAttempt('already_confirmed', 'already_confirmed');
      json(response, 200, { status: 'already_confirmed', message: 'تم تأكيد الزيارة مسبقاً' });
      return;
    }

    const influencerName = String(JSON.parse(target.recordJson || '{}').Name || '').slice(0, 150);
    database.prepare(`UPDATE public_visits SET confirmed_at = ?, confirmation_source = 'qr',
      confirmation_actor_user_id = NULL, confirmation_actor_username = 'QR',
      confirmation_reason = '', status_override = CASE WHEN status_override = 'not_done' THEN NULL ELSE status_override END,
      status_override_updated_at = CASE WHEN status_override = 'not_done' THEN NULL ELSE status_override_updated_at END,
      updated_at = ? WHERE id = ? AND confirmed_at IS NULL AND COALESCE(status_override, '') != 'cancelled'`)
      .run(attemptedAt, attemptedAt, target.id);
    const changed = database.prepare('SELECT changes() AS count').get().count;
    if (!changed) {
      insertAttempt('already_confirmed', 'already_confirmed');
      json(response, 200, { status: 'already_confirmed', message: 'تم تأكيد الزيارة مسبقاً' });
      return;
    }
    insertAttempt('accepted');
    recordPublicVisitChange({
      visitId: target.id, eventType: 'qr_confirm', eventAt: attemptedAt
    });
    const record = JSON.parse(target.recordJson || '{}');
    json(response, 200, {
      status: 'confirmed',
      message: 'تم تأكيد الزيارة',
      influencerName,
      influencerImage: profileImageSourceUrl(record) || '',
      brandName: String(target.brandName || target.companyName || target.clientCompany || target.clientName || defaultBrandSettings.fkretk.nameAr),
      restaurantName: String(target.placeName || target.scheduleTitle || target.clientCompany || target.clientName || target.visitBranch || ''),
      branchName: String(target.visitBranch || ''),
      city: String(target.city || ''),
      visitDate: String(target.visitDate || ''),
      visitTime: String(target.visitTime || ''),
      visitEndTime: String(target.visitEndTime || '')
    });
    return;
  }

  const publicPresentationMatch = pathname.match(/^\/api\/campaign-presentations\/([A-Za-z0-9_-]{40,60})$/);
  if (publicPresentationMatch && method === 'GET') {
    const presentation = readPresentation(publicPresentationMatch[1]);
    if (!presentation) { json(response, 404, { error: 'هذا الرابط غير متاح حالياً' }); return; }
    json(response, 200, presentation);
    return;
  }

  const publicUnifiedOfferMatch = pathname.match(/^\/api\/public\/offers\/([A-Za-z0-9_-]{40,60})$/);
  if (publicUnifiedOfferMatch && method === 'GET') {
    const token = publicUnifiedOfferMatch[1];
    const result = publicCatalog(token, { logAccess: true });
    let catalog = result?.catalog || null;
    if (!catalog) {
      const schedule = publicVisitSchedule(token);
      if (schedule) {
        const influencers = new Map();
        for (const visit of schedule.visits) {
          let influencer = influencers.get(visit.influencerId);
          if (!influencer) {
            influencer = {
              influencerId: visit.influencerId,
              name: visit.name || '',
              profileImage: visit.profileImage || '',
              placeholderImage: visit.placeholderImage || '',
              mainUsername: visit.username || '',
              instagramUsername: visit.instagramUsername || '',
              instagramFollowers: visit.instagramFollowers || '',
              tiktokUsername: visit.tiktokUsername || '',
              tiktokFollowers: visit.tiktokFollowers || '',
              snapchatUsername: visit.snapchatUsername || '',
              snapchatFollowers: visit.snapchatFollowers || '',
              details: visit.details || {},
              visits: []
            };
            influencers.set(visit.influencerId, influencer);
          }
          influencer.visits.push({
            visitDate: visit.date,
            startTime: visit.startTime,
            endTime: visit.endTime,
            placeName: schedule.title,
            branch: visit.branchName || '',
            city: String(visit.details?.City || ''),
            status: visit.status,
            confirmedAt: visit.confirmedAt || ''
          });
        }
        catalog = {
          offerType: 'visits',
          clientName: schedule.clientName || '',
          offerName: schedule.title || schedule.clientCompany || '',
          companyName: schedule.clientCompany || '',
          brand: { id: 'fkretk', nameAr: 'فكرتك الرقمية', nameEn: 'Fikratak Digital' },
          companyWorkVideos: [],
          coverageVideos: [],
          influencers: [...influencers.values()]
        };
      }
    }
    if (!catalog) {
      const legacy = readPresentation(token);
      if (legacy) {
        const mode = legacy.presentation?.mode;
        catalog = {
          offerType: mode === 'visits' ? 'visits' : mode === 'delivery' ? 'delivery' : 'prospective',
          clientName: legacy.campaign?.clientName || legacy.campaign?.company || '',
          offerName: legacy.presentation?.title || legacy.campaign?.name || '',
          companyName: legacy.campaign?.company || '',
          brand: legacy.brand,
          companyWorkVideos: legacy.companyWorkVideos || [],
          coverageVideos: legacy.videoReferences || [],
          influencers: (legacy.targets || []).map((target) => {
            const details = target.creatorDetails || {};
            const social = Object.fromEntries((target.socialAccounts || []).map((account) => [account.platform, account]));
            return {
              influencerId: target.influencerId,
              name: target.name || '',
              profileImage: target.profileImage || '',
              placeholderImage: target.placeholderImage || '',
              mainUsername: target.username || '',
              instagramUsername: social.Instagram?.username || '',
              tiktokUsername: social.TikTok?.username || '',
              snapchatUsername: social.Snapchat?.username || '',
              instagramFollowers: social.Instagram?.followers || '',
              tiktokFollowers: social.TikTok?.followers || '',
              snapchatFollowers: social.Snapchat?.followers || '',
              details: {
                Country: details.country || '',
                City: details.city || '',
                Verified: details.verified ? 'Yes' : 'No',
                Mawthouq: details.mawthouq ? 'Yes' : 'No'
              },
              decision: 'pending',
              visits: [{
                visitDate: target.visitDate || '',
                startTime: target.visitTime || '',
                placeName: target.visitCity || '',
                branch: target.visitBranch || '',
                city: target.visitCity || '',
                status: target.visitStatus || 'upcoming',
                confirmedAt: target.visitCompletedAt || ''
              }],
              delivery: mode === 'delivery' ? {
                recipientName: target.recipientName || '',
                contactPhone: target.courierContact || target.recipientPhone || '',
                mapUrl: target.deliveryMapLink || '',
                nationalAddress: target.deliveryAddress || '',
                street: target.deliveryDistrict || '',
                city: target.deliveryCity || '',
                orderDetails: target.orderDetails || '',
                gift: target.giftDetails || ''
              } : null
            };
          })
        };
      }
    }
    if (!catalog) {
      json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' });
      return;
    }
    const influencers = (catalog.influencers || []).map((item) => {
      const publicItem = {
        influencerId: item.influencerId,
        name: item.name,
        profileImage: item.profileImage,
        placeholderImage: item.placeholderImage,
        mainUsername: item.mainUsername,
        instagramUsername: item.instagramUsername,
        tiktokUsername: item.tiktokUsername,
        snapchatUsername: item.snapchatUsername,
        instagramFollowers: item.instagramFollowers,
        tiktokFollowers: item.tiktokFollowers,
        snapchatFollowers: item.snapchatFollowers,
        details: item.details,
        decision: catalog.offerType === 'prospective' ? item.decision : undefined
      };
      if (catalog.offerType === 'visits') publicItem.visits = (item.visits || []).map((visit) => ({
        visitDate: visit.visitDate, startTime: visit.startTime, endTime: visit.endTime,
        placeName: visit.placeName, branch: visit.branch, city: visit.city,
        status: visit.status || 'upcoming', confirmedAt: visit.confirmedAt || ''
      }));
      if (catalog.offerType === 'delivery') publicItem.delivery = item.delivery ? {
        recipientName: item.delivery.recipientName || '',
        contactPhone: item.delivery.contactPhone || '',
        mapUrl: item.delivery.mapUrl || '',
        nationalAddress: item.delivery.nationalAddress || '',
        street: item.delivery.street || '',
        city: item.delivery.city || '',
        orderDetails: item.delivery.orderDetails || '',
        gift: item.delivery.gift || ''
      } : null;
      return publicItem;
    });
    const publicVideos = (videos) => (Array.isArray(videos) ? videos : [])
      .map((video) => {
        const videoId = String(video.videoId || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
        return {
          title: String(video.title || ''),
          image: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          videoId
        };
      })
      .filter(Boolean);
    json(response, 200, {
      offerType: catalog.offerType,
      clientName: catalog.clientName,
      offerName: catalog.offerName,
      companyName: catalog.companyName,
      brand: catalog.brand,
      companyWorkVideos: publicVideos(catalog.companyWorkVideos),
      coverageVideos: publicVideos(catalog.coverageVideos),
      influencers
    });
    return;
  }

  const publicUnifiedDecisionMatch = pathname.match(/^\/api\/public\/offers\/([A-Za-z0-9_-]{40,60})\/decisions$/);
  if (publicUnifiedDecisionMatch && method === 'POST') {
    const token = publicUnifiedDecisionMatch[1];
    const result = publicCatalog(token);
    if (!result?.catalog) {
      json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' });
      return;
    }
    if (result.catalog.offerType !== 'prospective') {
      json(response, 409, { error: 'قرارات العميل متاحة لعروض العميل المحتمل فقط.' });
      return;
    }
    const body = await readJson(request);
    const decisions = Array.isArray(body.decisions)
      ? body.decisions
      : body.influencerId && body.decision
        ? [{ influencerId: body.influencerId, decision: body.decision }]
        : [];
    if (!decisions.length || decisions.length > 5000) {
      json(response, 400, { error: 'قائمة الاختيارات غير صالحة.' });
      return;
    }
    const catalogRow = database.prepare(`SELECT id FROM client_catalogs
      WHERE token_hash = ? AND active = 1 AND link_status = 'active'`)
      .get(tokenHash(token));
    if (!catalogRow) {
      json(response, 404, { error: 'رابط العرض غير متاح.' });
      return;
    }
    const memberIds = new Set(database.prepare('SELECT influencer_id AS id FROM client_catalog_items WHERE catalog_id = ?')
      .all(catalogRow.id).map((row) => row.id));
    if (decisions.some((item) => !memberIds.has(String(item.influencerId)) ||
      !['accepted', 'rejected', 'pending', 'reverted'].includes(String(item.decision)))) {
      json(response, 400, { error: 'تتضمن الاختيارات معلنًا أو قرارًا غير صالح.' });
      return;
    }
    database.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      for (const item of decisions) {
        const influencerId = String(item.influencerId);
        const decision = String(item.decision);
        const previous = database.prepare('SELECT decision FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
          .get(catalogRow.id, influencerId);
        if (decision === 'pending' || decision === 'reverted') {
          database.prepare('DELETE FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
            .run(catalogRow.id, influencerId);
        } else {
          database.prepare(`INSERT INTO client_catalog_decisions
            (catalog_id, influencer_id, decision, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(catalog_id, influencer_id) DO UPDATE SET
              decision = excluded.decision, updated_at = excluded.updated_at`)
            .run(catalogRow.id, influencerId, decision, now, now);
        }
        database.prepare(`INSERT INTO client_catalog_decision_history
          (id, catalog_id, influencer_id, actor_label, event_type, previous_decision, decision, created_at)
          VALUES (?, ?, ?, 'public unified offer', ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), catalogRow.id, influencerId,
            decision === 'reverted' ? 'reverted' : decision,
            previous?.decision || null,
            decision === 'reverted' ? null : decision,
            now);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { saved: decisions.length });
    return;
  }

  const publicCatalogMatch = pathname.match(/^\/api\/client-catalog\/([A-Za-z0-9_-]{40,60})$/);
  if (publicCatalogMatch && method === 'GET') {
    const result = publicCatalog(publicCatalogMatch[1], { logAccess: true });
    if (!result?.catalog) {
      json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' });
      return;
    }
    json(response, 200, result.catalog);
    return;
  }

  const publicDecisionsMatch = pathname.match(/^\/api\/client-catalog\/([A-Za-z0-9_-]{40,60})\/decisions$/);
  if (publicDecisionsMatch && method === 'POST') {
    const result = publicCatalog(publicDecisionsMatch[1]);
    if (!result?.catalog) { json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' }); return; }
    if (result.catalog.decisionsEnabled !== true) {
      json(response, 409, { error: 'قرارات العميل متاحة لعروض العميل المحتمل فقط.' }); return;
    }
    const catalogRow = database.prepare(`SELECT id FROM client_catalogs
      WHERE token_hash = ? AND active = 1 AND link_status = 'active'`)
      .get(tokenHash(publicDecisionsMatch[1]));
    const body = await readJson(request);
    if (!Array.isArray(body.decisions) || !body.decisions.length || body.decisions.length > 5000) {
      json(response, 400, { error: 'قائمة الاختيارات غير صالحة.' });
      return;
    }
    const decisions = body.decisions.map((item) => ({
      influencerId: typeof item?.influencerId === 'string' ? item.influencerId : '',
      decision: String(item?.decision || '')
    }));
    const ids = decisions.map((item) => item.influencerId);
    if (ids.some((id) => !/^[a-f0-9]{32}$/i.test(id)) || new Set(ids).size !== ids.length
      || decisions.some((item) => !['accepted', 'rejected', 'reverted'].includes(item.decision))) {
      json(response, 400, { error: 'تتضمن الاختيارات قيمة غير صالحة أو مؤثرًا مكررًا.' });
      return;
    }
    const placeholders = ids.map(() => '?').join(', ');
    const selectedIds = new Set(database.prepare(`SELECT influencer_id FROM client_catalog_items
      WHERE catalog_id = ? AND influencer_id IN (${placeholders})`).all(catalogRow.id, ...ids)
      .map((row) => row.influencer_id));
    if (selectedIds.size !== ids.length) {
      json(response, 400, { error: 'تتضمن الاختيارات مؤثرًا غير موجود في هذا العرض.' });
      return;
    }
    const priorRows = database.prepare(`SELECT influencer_id, decision, created_at FROM client_catalog_decisions
      WHERE catalog_id = ? AND influencer_id IN (${placeholders})`).all(catalogRow.id, ...ids);
    const priorById = new Map(priorRows.map((row) => [row.influencer_id, row]));
    if (decisions.some((item) => item.decision === 'reverted' && !priorById.has(item.influencerId))) {
      json(response, 409, { error: 'لا يوجد قرار سابق للتراجع عنه.' });
      return;
    }
    const now = new Date().toISOString();
    const savedDecisions = [];
    for (const item of decisions) {
      const previous = priorById.get(item.influencerId);
      if (item.decision !== 'reverted' && previous?.decision === item.decision) {
        savedDecisions.push({
          influencerId: item.influencerId,
          decision: previous.decision,
          createdAt: previous.created_at,
          unchanged: true
        });
        continue;
      }
      if (item.decision === 'reverted') {
        database.prepare('DELETE FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
          .run(catalogRow.id, item.influencerId);
      } else {
        database.prepare(`INSERT INTO client_catalog_decisions (id, catalog_id, influencer_id, decision, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(catalog_id, influencer_id) DO UPDATE SET decision = excluded.decision, created_at = excluded.created_at`)
          .run(randomBytes(16).toString('hex'), catalogRow.id, item.influencerId, item.decision, now);
      }
      database.prepare(`INSERT INTO client_catalog_decision_history
        (id, catalog_id, influencer_id, actor_label, event_type, previous_decision, decision, created_at)
        VALUES (?, ?, ?, 'legacy share link', ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), catalogRow.id, item.influencerId,
          item.decision === 'reverted' ? 'reverted' : item.decision,
          previous?.decision || null, item.decision === 'reverted' ? null : item.decision, now);
      savedDecisions.push({
        influencerId: item.influencerId,
        decision: item.decision === 'reverted' ? 'pending' : item.decision,
        createdAt: item.decision === 'reverted' ? null : now,
        unchanged: false
      });
    }
    json(response, 200, { ok: true, savedAt: now, decisions: savedDecisions });
    return;
  }

  const publicInquiryMatch = pathname.match(/^\/api\/client-catalog\/([A-Za-z0-9_-]{40,60})\/inquiries$/);
  if (publicInquiryMatch && method === 'POST') {
    const result = publicCatalog(publicInquiryMatch[1]);
    if (!result?.catalog) { json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' }); return; }
    const body = await readJson(request);
    const customerName = String(body.customerName || '').trim();
    const customerContact = String(body.customerContact || '').trim();
    const influencerId = typeof body.influencerId === 'string' ? body.influencerId : '';
    if (customerName.length < 2 || customerName.length > 100 || customerContact.length < 5 || customerContact.length > 100) {
      json(response, 400, { error: 'أدخل الاسم ووسيلة تواصل صحيحة.' });
      return;
    }
    const catalogRow = database.prepare(`SELECT id FROM client_catalogs
      WHERE token_hash = ? AND active = 1 AND link_status = 'active'`).get(tokenHash(publicInquiryMatch[1]));
    if (!catalogRow) { json(response, 404, { error: 'رابط العرض غير متاح.' }); return; }
    const selectedInfluencer = database.prepare(`
      SELECT i.id FROM client_catalog_items ci
      JOIN influencers i ON i.id = ci.influencer_id
      WHERE ci.catalog_id = ? AND i.id = ?
    `).get(catalogRow.id, influencerId);
    if (!selectedInfluencer) { json(response, 400, { error: 'المؤثر المحدد غير موجود في العرض.' }); return; }
    database.prepare(`
      INSERT INTO client_inquiries (id, catalog_id, influencer_id, customer_name, customer_contact, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomBytes(16).toString('hex'), catalogRow.id, selectedInfluencer.id, customerName, customerContact, new Date().toISOString());
    json(response, 201, { ok: true });
    return;
  }

  const publicDecisionMatch = pathname.match(/^\/api\/client-catalog\/([A-Za-z0-9_-]{40,60})\/decision$/);
  if (publicDecisionMatch && method === 'POST') {
    const result = publicCatalog(publicDecisionMatch[1]);
    if (!result?.catalog) { json(response, result?.expired ? 410 : 404, { error: 'رابط العرض غير متاح.' }); return; }
    if (result.catalog.decisionsEnabled !== true) {
      json(response, 409, { error: 'قرارات العميل متاحة لعروض العميل المحتمل فقط.' }); return;
    }
    const body = await readJson(request);
    const influencerId = typeof body.influencerId === 'string' ? body.influencerId : '';
    const decision = String(body.decision || '').trim();
    if (!['accepted', 'rejected', 'reverted'].includes(decision)) {
      json(response, 400, { error: 'اختيار الموافقة أو الرفض غير صالح.' });
      return;
    }
    const catalogRow = database.prepare(`SELECT id FROM client_catalogs
      WHERE token_hash = ? AND active = 1 AND link_status = 'active'`).get(tokenHash(publicDecisionMatch[1]));
    if (!catalogRow) { json(response, 404, { error: 'رابط العرض غير متاح.' }); return; }
    const selectedInfluencer = database.prepare(`
      SELECT i.id
      FROM client_catalog_items ci
      JOIN influencers i ON i.id = ci.influencer_id
      WHERE ci.catalog_id = ? AND i.id = ?
    `).get(catalogRow.id, influencerId);
    if (!selectedInfluencer) { json(response, 400, { error: 'المؤثر المحدد غير موجود في العرض.' }); return; }
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      const previous = database.prepare(`SELECT decision FROM client_catalog_decisions
        WHERE catalog_id = ? AND influencer_id = ?`).get(catalogRow.id, selectedInfluencer.id)?.decision || null;
      if (decision === 'reverted' && !previous) {
        database.exec('ROLLBACK');
        json(response, 409, { error: 'لا يوجد قرار سابق للتراجع عنه.' });
        return;
      }
      if (decision !== 'reverted' && previous === decision) {
        database.exec('COMMIT');
        json(response, 200, { ok: true, decision, unchanged: true });
        return;
      }
      if (decision === 'reverted') {
        database.prepare('DELETE FROM client_catalog_decisions WHERE catalog_id = ? AND influencer_id = ?')
          .run(catalogRow.id, selectedInfluencer.id);
      } else {
        database.prepare(`INSERT INTO client_catalog_decisions (id, catalog_id, influencer_id, decision, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(catalog_id, influencer_id) DO UPDATE SET decision = excluded.decision, created_at = excluded.created_at`)
          .run(randomBytes(16).toString('hex'), catalogRow.id, selectedInfluencer.id, decision, now);
      }
      database.prepare(`INSERT INTO client_catalog_decision_history
        (id, catalog_id, influencer_id, actor_label, event_type, previous_decision, decision, created_at)
        VALUES (?, ?, ?, 'legacy share link', ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), catalogRow.id, selectedInfluencer.id,
          decision, previous, decision === 'reverted' ? null : decision, now);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { ok: true, decision: decision === 'reverted' ? 'pending' : decision });
    return;
  }

  const followerHistoryMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/follower-(history|updates)$/);
  if (followerHistoryMatch && ['GET', 'POST'].includes(method)) {
    const user = getSessionUser(request);
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, user ? 403 : 401, { error: 'تحديث سجل المتابعين متاح للمدير والمحرر فقط.' });
      return;
    }
    let influencerId;
    try { influencerId = decodeURIComponent(followerHistoryMatch[1]); }
    catch { json(response, 400, { error: 'معرّف السجل غير صالح.' }); return; }
    const body = method === 'POST' ? await readJson(request) : {};
    const platform = String(method === 'GET' ? url.searchParams.get('platform') || '' : body.platform || '').trim();
    const platformFields = followerPlatformFields[platform];
    if (!platformFields) {
      json(response, 400, { error: 'منصة المتابعين غير صالحة.' });
      return;
    }
    const influencerRow = database.prepare('SELECT id, record_json FROM influencers WHERE id = ?').get(influencerId);
    if (!influencerRow) { json(response, 404, { error: 'السجل غير موجود.' }); return; }
    if (method === 'GET') {
      const record = JSON.parse(influencerRow.record_json || '{}');
      const history = database.prepare(`SELECT followers_count AS followersCount,
          previous_count AS previousCount, source, actor_username AS actorUsername, recorded_at AS recordedAt
        FROM influencer_follower_history WHERE influencer_id = ? AND platform = ?
        ORDER BY recorded_at DESC, rowid DESC LIMIT 50`).all(influencerId, platform);
      json(response, 200, {
        influencerId,
        name: String(record.Name || ''),
        platform,
        username: String(record[platformFields.username] || ''),
        currentCount: parseFollowerValue(record[platformFields.followers]),
        history
      });
      return;
    }
    const followersCount = parseManualFollowerCount(body.followersCount);
    if (followersCount === null) {
      json(response, 400, { error: 'أدخل عددًا صحيحًا غير سالب للمتابعين.' });
      return;
    }
    const recordedAt = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      const currentRow = database.prepare('SELECT record_json FROM influencers WHERE id = ?').get(influencerId);
      if (!currentRow) {
        database.exec('ROLLBACK');
        json(response, 404, { error: 'السجل غير موجود.' });
        return;
      }
      const record = JSON.parse(currentRow.record_json || '{}');
      const latest = database.prepare(`SELECT followers_count AS followersCount
        FROM influencer_follower_history WHERE influencer_id = ? AND platform = ?
        ORDER BY recorded_at DESC, rowid DESC LIMIT 1`).get(influencerId, platform);
      const previousCount = latest?.followersCount ?? parseFollowerValue(record[platformFields.followers]);
      const delta = previousCount === null ? null : followersCount - previousCount;
      record[platformFields.followers] = String(followersCount);
      deriveInfluencerFields(record);
      const saved = saveInfluencer(influencerId, record, { includeMainUsernameChange: true });
      database.prepare(`INSERT INTO influencer_follower_history
        (id, influencer_id, platform, followers_count, previous_count, source, actor_username, recorded_at)
        VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`)
        .run(randomBytes(16).toString('hex'), influencerId, platform, followersCount,
          previousCount, user.username, recordedAt);
      database.exec('COMMIT');
      const history = database.prepare(`SELECT followers_count AS followersCount,
          previous_count AS previousCount, source, actor_username AS actorUsername, recorded_at AS recordedAt
        FROM influencer_follower_history WHERE influencer_id = ? AND platform = ?
        ORDER BY recorded_at DESC, rowid DESC LIMIT 50`).all(influencerId, platform);
      json(response, 200, {
        ok: true,
        influencerId,
        platform,
        followersCount,
        previousCount,
        delta,
        growthPercent: previousCount > 0 ? (delta / previousCount) * 100 : null,
        recordedAt,
        record: saved.record,
        ...(saved.mainUsernameChange ? { mainUsernameChange: saved.mainUsernameChange } : {}),
        history
      });
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return;
  }

  const campaignCheckinMatch = pathname.match(/^\/api\/campaign-checkin\/([A-Za-z0-9_-]{24,48})$/);
  if (campaignCheckinMatch && method === 'POST') {
    const user = getSessionUser(request);
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, user ? 403 : 401, { error: 'يلزم تسجيل الدخول بحساب إدارة لتأكيد الحضور.' }); return;
    }
    const body = await readJson(request);
    const actionType = String(body.action || 'visit');
    if (!['visit', 'coverage'].includes(actionType)) { json(response, 400, { error: 'نوع تأكيد QR غير صالح.' }); return; }
    const checkedAt = new Date().toISOString();
    const target = database.prepare(`SELECT c.id AS campaignId, c.campaign_name AS campaignName,
        c.qr_enabled AS qrEnabled, i.id AS influencerId, i.record_json AS recordJson,
        ct.visit_date AS visitDate, ct.visited_at AS visitedAt,
        ct.visit_status AS visitStatus, ct.coverage_status AS coverageStatus
      FROM campaign_targets ct JOIN campaigns c ON c.id = ct.campaign_id
      JOIN influencers i ON i.id = ct.influencer_id
      WHERE ct.checkin_token = ? AND ct.execution_type = 'visit'`)
      .get(campaignCheckinMatch[1]);
    if (!target || !target.qrEnabled) { json(response, 404, { error: 'رمز QR غير صالح أو غير مفعّل.' }); return; }
    database.exec('BEGIN IMMEDIATE');
    try {
      const previous = database.prepare(`SELECT id FROM campaign_checkin_history
        WHERE campaign_id = ? AND influencer_id = ? AND action_type = ?`)
        .get(target.campaignId, target.influencerId, actionType);
      if (previous || (actionType === 'visit' && target.visitedAt)
        || (actionType === 'coverage' && target.coverageStatus === 'completed')) {
        database.exec('ROLLBACK');
        json(response, 409, { error: 'تم تسجيل هذا الإجراء مسبقًا.' });
        return;
      }
      if (actionType === 'visit') {
        database.prepare(`UPDATE campaign_targets SET visited_at = ?, visit_status = 'completed'
          WHERE campaign_id = ? AND influencer_id = ? AND execution_type = 'visit'`)
          .run(checkedAt, target.campaignId, target.influencerId);
      } else {
        database.prepare(`UPDATE campaign_targets SET coverage_status = 'completed'
          WHERE campaign_id = ? AND influencer_id = ? AND execution_type = 'visit'`)
          .run(target.campaignId, target.influencerId);
      }
      database.prepare(`INSERT INTO campaign_checkin_history
        (id, campaign_id, influencer_id, action_type, actor_user_id, actor_username, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), target.campaignId, target.influencerId,
          actionType, user.id, user.username, checkedAt);
      if (actionType === 'visit') {
        recordCampaignVisitStatusChange({
          campaignId: target.campaignId, influencerId: target.influencerId,
          oldStatus: target.visitStatus, newStatus: 'completed', source: 'qr',
          actor: user, createdAt: checkedAt, reason: 'تم تسجيل الزيارة بمسح رمز QR.'
        });
        updateCampaignCollaborationStatus(target.campaignId, target.influencerId, checkedAt);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, {
      ok: true, action: actionType, campaignName: target.campaignName,
      influencerName: String(JSON.parse(target.recordJson).Name || ''),
      visitDate: target.visitDate, visitedAt: actionType === 'visit' ? checkedAt : target.visitedAt
    });
    return;
  }

  if (pathname === '/api/session' && method === 'GET') {
    const user = getSessionUser(request);
    json(response, 200, {
      setupRequired: usersCount === 0,
      setupTokenRequired: isProduction,
      user: user ? userView(user) : null
    });
    return;
  }

  if (pathname === '/api/setup' && method === 'POST') {
    if (!isProduction && !isLoopbackRequest(request)) { json(response, 403, { error: 'الإعداد الأولي مسموح من هذا الجهاز فقط.' }); return; }
    if (usersCount !== 0) { json(response, 409, { error: 'تم إعداد المدير بالفعل.' }); return; }
    const setupAddress = requestAddress(request);
    const setupAttempt = allowResetAttempt(setupAddress, 'initial-setup', 5, 15 * 60 * 1000);
    if (!setupAttempt.allowed) {
      json(response, 429, { error: 'تجاوزت عدد محاولات الإعداد المسموح. حاول بعد انتهاء المهلة.', retryAfter: setupAttempt.seconds });
      return;
    }
    const body = await readJson(request);
    if (isProduction && !matchesSetupToken(body.setupToken)) {
      json(response, 403, { error: 'رمز الإعداد غير صالح أو انتهت صلاحيته. اضبط FIKRATAK_SETUP_TOKEN في إعدادات الاستضافة، أعد تشغيل الخدمة، ثم أدخل الرمز خلال 30 دقيقة.' });
      return;
    }
    resetAttempts.delete(`initial-setup:${setupAddress}`);
    const username = normalizeUsername(body.username);
    if (!validateUsername(username)) { json(response, 400, { error: 'اكتب اسم مستخدم من 3 إلى 32 حرفًا، باستخدام الحروف أو الأرقام أو المسافات أو إحدى العلامات: . _ -' }); return; }
    if (!validatePassword(body.password)) { json(response, 400, { error: `كلمة المرور يجب أن تكون بين ${passwordMinLength} و${passwordMaxLength} أحرف.` }); return; }
    const credentials = await hashPassword(body.password);
    const user = { id: randomBytes(16).toString('hex'), username, role: 'admin', active: 1 };
    database.exec('BEGIN IMMEDIATE');
    try {
      if (database.prepare('SELECT COUNT(*) AS count FROM users').get().count !== 0) {
        database.exec('ROLLBACK');
        json(response, 409, { error: 'تم إعداد المدير بالفعل.' });
        return;
      }
      database.prepare('INSERT INTO users (id, username, salt, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
        .run(user.id, user.username, credentials.salt, credentials.hash, user.role, new Date().toISOString());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 201, { user: issueSession(response, user) });
    return;
  }

  if (pathname === '/api/login' && method === 'POST') {
    if (usersCount === 0) {
      logLoginAttempt('internal', 'no_users', requestAddress(request));
      json(response, 409, { code: 'SETUP_REQUIRED', error: 'لا يوجد مستخدمون بعد، شغّل الإعداد الأولي.' });
      return;
    }
    const ip = requestAddress(request);
    const limit = loginLimit(ip);
    if (!limit.allowed) {
      logLoginAttempt('internal', 'locked', ip, { retryAfter: limit.seconds });
      json(response, 429, { code: 'LOGIN_LOCKED', error: loginLockedMessage(limit.seconds), retryAfter: limit.seconds });
      return;
    }
    const body = await readJson(request);
    const username = normalizeUsername(body.username);
    const user = database.prepare('SELECT id, username, salt, password_hash, role, active FROM users WHERE username = ? COLLATE NOCASE').get(username);
    const password = typeof body.password === 'string' ? body.password : '';
    const valid = validateLoginPassword(password) && await checkPassword(password, user);
    if (!valid || !user.active) {
      const failure = recordLoginFailure(ip);
      logLoginAttempt('internal', 'bad_credentials', ip, {
        attempts: failure.count, maxAttempts: loginMaxAttempts
      });
      json(response, 401, { error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
      return;
    }
    clearLoginFailures(ip);
    json(response, 200, { user: issueSession(response, user) });
    return;
  }

  if (pathname === '/api/password-reset-request' && method === 'POST') {
    if (isProduction) {
      json(response, 503, { error: 'استعادة كلمة المرور غير مفعّلة في الإنتاج؛ تواصل مع المدير لإعادة تعيينها.' });
      return;
    }
    const rate = allowResetAttempt(requestAddress(request), 'request', 3, 10 * 60 * 1000);
    if (!rate.allowed) { json(response, 429, { error: 'تجاوزت عدد طلبات الاستعادة المسموح. حاول مرة أخرى لاحقًا.', retryAfter: rate.seconds }); return; }
    const body = await readJson(request);
    const identifier = normalizeUsername(body.username || body.email || '');
    const user = database.prepare('SELECT id, username, email, active FROM users WHERE active = 1 AND (username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE) LIMIT 1').get(identifier, identifier);
    if (!user) {
      json(response, 200, { ok: true, message: 'إذا كان الحساب موجودًا، تم إنشاء رمز التحقق.' });
      return;
    }
    const code = makeResetCode();
    const expiresAt = new Date(Date.now() + passwordResetExpiryMs).toISOString();
    database.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(user.id);
    database.prepare('INSERT INTO password_reset_tokens (id, user_id, code_hash, expires_at, used, created_at) VALUES (?, ?, ?, ?, 0, ?)')
      .run(randomBytes(16).toString('hex'), user.id, hashResetCode(code), expiresAt, new Date().toISOString());
    const outcome = prepareResetResponse(code);
    json(response, 200, {
      ok: true,
      message: outcome.message,
      code: outcome.localCode || null,
      localMode: true
    });
    return;
  }

  if (pathname === '/api/password-reset-confirm' && method === 'POST') {
    if (isProduction) {
      json(response, 503, { error: 'استعادة كلمة المرور غير مفعّلة في الإنتاج؛ تواصل مع المدير لإعادة تعيينها.' });
      return;
    }
    const rate = allowResetAttempt(requestAddress(request), 'confirm', 10, 10 * 60 * 1000);
    if (!rate.allowed) { json(response, 429, { error: 'تجاوزت عدد محاولات رمز الاستعادة المسموح. حاول مرة أخرى لاحقًا.', retryAfter: rate.seconds }); return; }
    const body = await readJson(request);
    const username = normalizeUsername(body.username);
    const code = String(body.code || '').trim();
    const password = String(body.password || '');
    if (!validateUsername(username)) { json(response, 400, { error: 'اسم المستخدم غير صالح.' }); return; }
    if (!/^\d{6}$/.test(code)) { json(response, 400, { error: 'رمز التحقق غير صالح.' }); return; }
    if (!validatePassword(password)) { json(response, 400, { error: `كلمة المرور الجديدة يجب أن تكون بين ${passwordMinLength} و${passwordMaxLength} أحرف.` }); return; }
    const user = database.prepare('SELECT id, username, active FROM users WHERE username = ? COLLATE NOCASE').get(username);
    if (!user || !user.active) { json(response, 400, { error: 'اسم المستخدم غير موجود أو غير نشط.' }); return; }
    const validReset = database.prepare('SELECT id, code_hash, expires_at FROM password_reset_tokens WHERE user_id = ? AND used = 0 ORDER BY created_at DESC LIMIT 1').get(user.id);
    if (!validReset) { json(response, 400, { error: 'رمز الاستعادة غير موجود أو تم استخدامه بالفعل.' }); return; }
    if (new Date(validReset.expires_at).getTime() <= Date.now()) {
      database.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(user.id);
      json(response, 400, { error: 'انتهت صلاحية رمز التحقق، اطلب رمزًا جديدًا.' });
      return;
    }
    if (validReset.code_hash !== hashResetCode(code)) {
      json(response, 400, { error: 'رمز التحقق غير صحيح.' });
      return;
    }
    const credentials = await hashPassword(password);
    database.prepare('UPDATE users SET salt = ?, password_hash = ? WHERE id = ?').run(credentials.salt, credentials.hash, user.id);
    database.prepare('UPDATE password_reset_tokens SET used = 1 WHERE id = ?').run(validReset.id);
    for (const [token, session] of sessions) if (session.userId === user.id) sessions.delete(token);
    json(response, 200, { ok: true, message: 'تمت إعادة تعيين كلمة المرور بنجاح.' });
    return;
  }

  if (pathname === '/api/logout' && method === 'POST') {
    const token = requestCookie(request, 'sid');
    sessions.delete(token);
    json(response, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader() });
    return;
  }

  const user = getSessionUser(request);
  if (!user) { json(response, 401, { error: 'يلزم تسجيل الدخول للمتابعة.' }); return; }

  if (pathname === '/api/link-key-status' && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'حالة مفتاح الروابط متاحة للمدير والمحرر فقط.' }); return; }
    json(response, 200, {
      configured: Boolean(linkEncryptionKey),
      message: linkEncryptionKey ? '' : linkEncryptionUnavailableMessage
    });
    return;
  }

  const catalogPreviewMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})\/client-preview$/);
  if (catalogPreviewMatch && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, 403, { error: 'معاينة عرض العميل متاحة للفريق فقط.' });
      return;
    }
    const catalog = database.prepare(`SELECT id, client_name, company_name, offer_name, offer_status,
        show_city, show_category, show_details, show_company_work, brand_id AS brandId,
          brand_snapshot_json AS brandSnapshotJson,
          (SELECT campaign_id FROM client_catalog_campaign_links link WHERE link.catalog_id = client_catalogs.id) AS campaignId
      FROM client_catalogs WHERE id = ?`).get(catalogPreviewMatch[1]);
    if (!catalog) { json(response, 404, { error: 'عرض العميل غير موجود.' }); return; }
    const presentation = catalogClientPresentation(catalog);
    json(response, 200, { ...presentation, decisionsEnabled: false, previewMode: true });
    return;
  }

  if (pathname === '/api/system-identity' && method === 'GET') {
    const identity = database.prepare('SELECT value FROM app_settings WHERE key = ?').get('company_identity');
    let value = companyIdentity;
    if (identity) {
      try { value = JSON.parse(identity.value); }
      catch { throw new Error('Company identity settings are invalid.'); }
    }
    json(response, 200, { identity: value });
    return;
  }

  if (pathname === '/api/system-identity' && method === 'PUT') {
    if (!canManageData(user)) { json(response, 403, { error: 'تعديل هوية النظام متاح للمدير والمحرر.' }); return; }
    const body = await readJson(request);
    const nameAr = String(body.nameAr || '').trim();
    const nameEn = String(body.nameEn || '').trim();
    const email = normalizeEmail(body.email);
    if (!nameAr || nameAr.length > 100 || !nameEn || nameEn.length > 100 || !validateEmail(email)) {
      json(response, 400, { error: 'تحقق من اسم الشركة والبريد الإلكتروني.' }); return;
    }
    const value = { nameAr, nameEn, email };
    database.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run('company_identity', JSON.stringify(value), new Date().toISOString());
    json(response, 200, { identity: value });
    return;
  }

  if (pathname === '/api/brands' && method === 'GET') {
    const brands = database.prepare(`SELECT brand_id AS id, configuration_json AS configurationJson
      FROM company_brand_settings ORDER BY brand_id`).all().map((row) => {
      try { return JSON.parse(row.configurationJson); }
      catch { throw new Error(`Brand settings are invalid for ${row.id}.`); }
    });
    json(response, 200, { brands });
    return;
  }

  const brandMatch = pathname.match(/^\/api\/brands\/(fkretk|ryfaq)$/);
  if (brandMatch && method === 'PUT') {
    if (!canManageData(user)) { json(response, 403, { error: 'تعديل الهوية التجارية متاح للمدير والمحرر.' }); return; }
    const brandId = brandMatch[1];
    const current = getBrandSettings(brandId);
    const body = await readJson(request);
    const next = {
      ...current,
      nameAr: body.nameAr === undefined ? current.nameAr : String(body.nameAr).trim(),
      nameEn: body.nameEn === undefined ? current.nameEn : String(body.nameEn).trim(),
      primaryColor: body.primaryColor === undefined ? current.primaryColor : String(body.primaryColor),
      secondaryColor: body.secondaryColor === undefined ? current.secondaryColor : String(body.secondaryColor),
      accentColor: body.accentColor === undefined ? current.accentColor : String(body.accentColor),
      logoPath: body.logoPath === undefined ? current.logoPath : String(body.logoPath),
      contactEmail: brandId === 'ryfaq' ? '' : body.contactEmail === undefined ? current.contactEmail : normalizeEmail(body.contactEmail)
    };
    if (!next.nameAr || next.nameAr.length > 100 || !next.nameEn || next.nameEn.length > 100
      || !/^#[0-9a-f]{6}$/i.test(next.primaryColor) || !/^#[0-9a-f]{6}$/i.test(next.secondaryColor)
      || !/^#[0-9a-f]{6}$/i.test(next.accentColor)
      || (next.logoPath && !/^\/assets\/[a-z0-9._-]+$/i.test(next.logoPath))
      || (next.contactEmail && !validateEmail(next.contactEmail))) {
      json(response, 400, { error: 'إعدادات الهوية التجارية غير صالحة.' }); return;
    }
    database.prepare(`UPDATE company_brand_settings SET configuration_json = ?, updated_at = ? WHERE brand_id = ?`)
      .run(JSON.stringify(next), new Date().toISOString(), brandId);
    json(response, 200, { brand: next });
    return;
  }

  if (pathname === '/api/audit' && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'سجل العمليات متاح للمدير والمحرر.' }); return; }
    const params = url.searchParams;
    const clauses = [];
    const values = [];
    for (const [parameter, column] of [['user', 'actor_username'], ['action', 'action'], ['section', 'section']]) {
      const value = String(params.get(parameter) || '').trim().slice(0, 100);
      if (value) {
        clauses.push(`${column} LIKE ?`);
        values.push(`%${value.replace(/[\\%_]/g, '\\$&')}%`);
      }
    }
    const from = String(params.get('from') || '');
    const to = String(params.get('to') || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { clauses.push('occurred_at >= ?'); values.push(`${from}T00:00:00.000Z`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const exclusiveEnd = new Date(`${to}T00:00:00.000Z`);
      exclusiveEnd.setUTCDate(exclusiveEnd.getUTCDate() + 1);
      clauses.push('occurred_at < ?');
      values.push(exclusiveEnd.toISOString());
    }
    const query = String(params.get('q') || '').trim().slice(0, 150);
    if (query) {
      clauses.push('(entity_label LIKE ? OR entity_id LIKE ?)');
      values.push(`%${query}%`, `%${query}%`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(database.prepare(`SELECT COUNT(*) AS count FROM audit_events ${where}`).get(...values).count);
    const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(params.get('pageSize') || '50', 10) || 50));
    const rows = database.prepare(`SELECT id, actor_username AS username, actor_role AS role,
        action, section, entity_type AS entityType, entity_id AS entityId,
        entity_label AS entityLabel, outcome, http_status AS status,
        old_values_json AS oldValuesJson, new_values_json AS newValuesJson, occurred_at AS occurredAt
      FROM audit_events ${where} ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...values, pageSize, (page - 1) * pageSize).map(row => ({
        ...row,
        oldValues: row.oldValuesJson ? JSON.parse(row.oldValuesJson) : null,
        newValues: row.newValuesJson ? JSON.parse(row.newValuesJson) : null
      }));
    json(response, 200, { rows, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) });
    return;
  }

  const auditEventMatch = pathname.match(/^\/api\/audit\/([a-f0-9]{32})$/);
  if (auditEventMatch && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'تفاصيل سجل العمليات متاحة للمدير والمحرر.' }); return; }
    const row = database.prepare(`SELECT id, actor_username AS username, actor_role AS role,
        action, section, entity_type AS entityType, entity_id AS entityId,
        entity_label AS entityLabel, outcome, http_status AS status,
        old_values_json AS oldValuesJson, new_values_json AS newValuesJson, occurred_at AS occurredAt
      FROM audit_events WHERE id = ?`).get(auditEventMatch[1]);
    if (!row) { json(response, 404, { error: 'عملية السجل غير موجودة.' }); return; }
    json(response, 200, { event: { ...row,
      oldValues: row.oldValuesJson ? JSON.parse(row.oldValuesJson) : null,
      newValues: row.newValuesJson ? JSON.parse(row.newValuesJson) : null } });
    return;
  }

  const companyWorkVideoMatch = pathname.match(/^\/api\/company-work-videos(?:\/([a-f0-9]{32}))?$/);
  if (companyWorkVideoMatch) {
    const videoId = companyWorkVideoMatch[1] || '';
    if (method === 'GET' && !videoId) {
      json(response, 200, { videos: companyWorkVideoList() });
      return;
    }
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, 403, { error: 'إدارة مكتبة أعمال فكرتك متاحة للمدير والمحرر.' });
      return;
    }
    if (!videoId && method === 'POST') {
      const body = await readJson(request);
      const parsed = parseYouTubeVideoUrl(body.url);
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!parsed || typeof body.title !== 'string' || title.length > 200) {
        json(response, 400, { error: 'أدخل رابط YouTube صالحًا وعنوانًا لا يتجاوز 200 حرفًا.' }); return;
      }
      if (database.prepare('SELECT 1 FROM company_work_videos WHERE youtube_video_id = ?').get(parsed.videoId)) {
        json(response, 409, { error: 'هذا الفيديو موجود بالفعل في مكتبة أعمال فكرتك.' }); return;
      }
      const id = randomBytes(16).toString('hex');
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO company_work_videos
        (id, youtube_video_id, video_url, title, active, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(id, parsed.videoId, parsed.url, title, user.id, now, now);
      json(response, 201, { video: companyWorkVideoList().find((video) => video.id === id) });
      return;
    }
    const video = videoId ? database.prepare(`SELECT id, youtube_video_id AS videoId,
        video_url AS url, title, active FROM company_work_videos WHERE id = ?`).get(videoId) : null;
    if (videoId && !video) { json(response, 404, { error: 'الفيديو غير موجود في مكتبة أعمال فكرتك.' }); return; }
    if (videoId && method === 'PATCH') {
      const body = await readJson(request);
      let videoUrl = video.url;
      let youtubeVideoId = video.videoId;
      if (body.url !== undefined) {
        const parsed = parseYouTubeVideoUrl(body.url);
        if (!parsed) { json(response, 400, { error: 'رابط YouTube غير صالح.' }); return; }
        videoUrl = parsed.url;
        youtubeVideoId = parsed.videoId;
        const duplicate = database.prepare('SELECT id FROM company_work_videos WHERE youtube_video_id = ? AND id <> ?')
          .get(youtubeVideoId, videoId);
        if (duplicate) { json(response, 409, { error: 'هذا الفيديو موجود بالفعل في مكتبة أعمال فكرتك.' }); return; }
      }
      const title = body.title === undefined ? video.title : body.title;
      if (typeof title !== 'string' || title.trim().length > 200
        || (body.active !== undefined && typeof body.active !== 'boolean')) {
        json(response, 400, { error: 'تحقق من عنوان الفيديو وحالته.' }); return;
      }
      database.prepare(`UPDATE company_work_videos SET youtube_video_id = ?, video_url = ?, title = ?,
        active = ?, updated_at = ? WHERE id = ?`)
        .run(youtubeVideoId, videoUrl, title.trim(), body.active === undefined ? video.active : Number(body.active),
          new Date().toISOString(), videoId);
      json(response, 200, { video: companyWorkVideoList().find((item) => item.id === videoId) });
      return;
    }
    if (videoId && method === 'DELETE') {
      if (!canManageData(user)) {
        json(response, 403, { error: 'حذف فيديوهات مكتبة أعمال فكرتك متاح للمدير والمحرر.' }); return;
      }
      database.prepare('DELETE FROM company_work_videos WHERE id = ?').run(videoId);
      json(response, 200, { ok: true });
      return;
    }
    json(response, 405, { error: 'العملية غير مدعومة.' });
    return;
  }

  const coverageVideoMatch = pathname.match(/^\/api\/coverage(?:\/([a-f0-9]{32}))?$/);
  if (coverageVideoMatch) {
    const videoId = coverageVideoMatch[1] || '';
    if (method === 'GET' && !videoId) {
      const params = new URL(request.url, 'http://127.0.0.1').searchParams;
      const query = String(params.get('q') || '').trim().slice(0, 150);
      const campaignId = String(params.get('campaignId') || '');
      const influencerId = String(params.get('influencerId') || '');
      const page = Math.max(1, Math.min(100000, Number(params.get('page')) || 1));
      const pageSize = Math.max(1, Math.min(100, Number(params.get('pageSize')) || 50));
      if ((campaignId && !/^[a-f0-9]{32}$/i.test(campaignId))
        || (influencerId && !/^[a-f0-9]{32}$/i.test(influencerId))) {
        json(response, 400, { error: 'مرشح المؤثر أو الحملة غير صالح.' }); return;
      }
      json(response, 200, coverageVideoList({ query, campaignId, influencerId, page, pageSize }));
      return;
    }
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, 403, { error: 'إضافة وتعديل فيديوهات Coverage متاحان للمدير والمحرر.' });
      return;
    }
    if (!videoId && method === 'POST') {
      const body = await readJson(request);
      const parsed = parseYouTubeVideoUrl(body.url);
      const title = body.title === undefined ? '' : typeof body.title === 'string' ? body.title.trim() : null;
      const description = body.description === undefined ? '' : typeof body.description === 'string' ? body.description.trim() : null;
      if (!parsed || title === null || title.length > 200
        || description === null || description.length > 2000
        || (!title && !description)) {
        json(response, 400, { error: 'أدخل رابط YouTube صالحًا وعنوانًا أو وصفًا ضمن الحدود المسموحة.' }); return;
      }
      let references;
      try { references = coverageReferenceIds(body); }
      catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      const id = randomBytes(16).toString('hex');
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO coverage_videos
        (id, youtube_video_id, video_url, title, description, influencer_id, campaign_id, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, parsed.videoId, parsed.url, title, description,
          references.influencerId, references.campaignId, user.id, now, now);
      json(response, 201, { video: coverageVideoById(id) });
      return;
    }
    const video = videoId ? database.prepare(`SELECT id, youtube_video_id AS videoId,
        video_url AS url, title, description, active, influencer_id AS influencerId,
        campaign_id AS campaignId FROM coverage_videos WHERE id = ?`).get(videoId) : null;
    if (videoId && !video) { json(response, 404, { error: 'فيديو Coverage غير موجود.' }); return; }
    if (videoId && method === 'PATCH') {
      const body = await readJson(request);
      if (body.active !== undefined && typeof body.active !== 'boolean') {
        json(response, 400, { error: 'حالة فيديو Coverage غير صالحة.' }); return;
      }
      const parsed = body.url === undefined ? { videoId: video.videoId, url: video.url } : parseYouTubeVideoUrl(body.url);
      const title = body.title === undefined ? video.title : body.title;
      const description = body.description === undefined ? video.description : body.description;
      if (!parsed || typeof title !== 'string' || title.trim().length > 200
        || typeof description !== 'string' || description.trim().length > 2000
        || (!title.trim() && !description.trim())) {
        json(response, 400, { error: 'تحقق من رابط الفيديو والعنوان والوصف.' }); return;
      }
      let references;
      try { references = coverageReferenceIds(body, video); }
      catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      database.prepare(`UPDATE coverage_videos SET youtube_video_id = ?, video_url = ?, title = ?,
        description = ?, active = ?, influencer_id = ?, campaign_id = ?, updated_at = ? WHERE id = ?`)
        .run(parsed.videoId, parsed.url, title.trim(), description.trim(),
          Number(body.active === undefined ? Boolean(video.active) : body.active),
          references.influencerId, references.campaignId, new Date().toISOString(), videoId);
      json(response, 200, { video: coverageVideoById(videoId) });
      return;
    }
    if (videoId && method === 'DELETE') {
      if (!canManageData(user)) {
        json(response, 403, { error: 'حذف فيديوهات Coverage متاح للمدير والمحرر.' }); return;
      }
      database.prepare('DELETE FROM coverage_videos WHERE id = ?').run(videoId);
      json(response, 200, { ok: true });
      return;
    }
    json(response, 405, { error: 'العملية غير مدعومة.' });
    return;
  }

  if (pathname === '/api/settings/follower-tiers' && method === 'GET') {
    json(response, 200, {
      tiers: followerTiers,
      thresholds: [...followerTierRules.thresholds],
      minimumFollowers: followerTierRules.minimumFollowers
    });
    return;
  }

  if (pathname === '/api/settings/follower-tiers' && method === 'PUT') {
    if (!canManageData(user)) { json(response, 403, { error: 'Forbidden.' }); return; }
    json(response, 409, { error: 'Follower tier boundaries are fixed product rules.' });
    return;
  }

  if (pathname === '/api/backups' && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'عرض النسخ الاحتياطية متاح للمدير والمحرر.' }); return; }
    json(response, 200, {
      ...await getBackupSummary(),
      influencerExcel: await getInfluencerExcelSummary()
    });
    return;
  }

  if (pathname === '/api/backups/create' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const result = await createBackup(true);
    json(response, 201, { ok: true, file: result.file });
    return;
  }

  if (pathname === '/api/backups/influencers/create' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const result = await createInfluencerExcelBackup(true, auditResponseContexts.get(response));
    json(response, 200, {
      ok: true,
      created: result.created,
      path: result.path,
      recordCount: result.recordCount,
      lastSuccessAt: influencerExcelStatus.lastSuccessAt
    });
    return;
  }

  if (pathname === '/api/legacy-export' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    if (!Number.isSafeInteger(body.recordCount) || body.recordCount < 1 || body.recordCount > 100000) {
      json(response, 400, { error: 'عدد السجلات المطلوب تصديرها غير صالح.' });
      return;
    }
    json(response, 200, { ok: true });
    return;
  }

  if (pathname === '/api/influencers/meta' && method === 'GET') {
    json(response, 200, { stats: getInfluencerStats() });
    return;
  }

  const influencerStatusHistoryMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/status-history$/);
  if (influencerStatusHistoryMatch && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'سجل الحالة متاح للمدير والمحرر فقط.' }); return; }
    const id = decodeURIComponent(influencerStatusHistoryMatch[1]);
    if (!database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(id)) {
      json(response, 404, { error: 'السجل غير موجود.' }); return;
    }
    const history = database.prepare(`SELECT previous_status AS previousStatus, status, reason,
        actor_username AS actorUsername, changed_at AS changedAt
      FROM influencer_status_history WHERE influencer_id = ? ORDER BY changed_at DESC, id DESC`).all(id);
    json(response, 200, { history });
    return;
  }

  const influencerStatusMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/status$/);
  if (influencerStatusMatch && method === 'PATCH') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'تغيير الحالة متاح للمدير والمحرر فقط.' }); return; }
    const id = decodeURIComponent(influencerStatusMatch[1]);
    const body = await readJson(request);
    const nextStatus = body.status;
    if (!['Active', 'Inactive'].includes(nextStatus)) {
      json(response, 400, { error: 'حالة المعلن غير صالحة.' }); return;
    }
    const reason = String(body.reason || '').trim();
    if (nextStatus === 'Inactive' && !reason) {
      json(response, 400, { error: 'سبب تحويل المعلن إلى Inactive مطلوب.' }); return;
    }
    if (reason.length > 2000) { json(response, 400, { error: 'سبب الحالة يتجاوز 2000 حرف.' }); return; }
    const existing = database.prepare('SELECT record_json, archived_at FROM influencers WHERE id = ?').get(id);
    if (!existing) { json(response, 404, { error: 'السجل غير موجود.' }); return; }
    if (existing.archived_at) { json(response, 409, { error: 'أعد السجل من الأرشيف قبل تغيير حالته.' }); return; }
    const record = JSON.parse(existing.record_json);
    const previousStatus = record['Influencer Status'] === 'Inactive' ? 'Inactive' : 'Active';
    if (previousStatus === nextStatus) { json(response, 409, { error: 'الحالة الحالية مطابقة للحالة المطلوبة.' }); return; }
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      record['Influencer Status'] = nextStatus;
      saveInfluencer(id, record, { deriveMainUsername: false });
      database.prepare(`INSERT INTO influencer_status_history
        (id, influencer_id, previous_status, status, reason, actor_user_id, actor_username, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomBytes(16).toString('hex'), id, previousStatus, nextStatus, nextStatus === 'Inactive' ? reason : '',
          user.id, user.username, now);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { record: { ...record, id }, changedAt: now });
    return;
  }

  const influencerNotesMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/advertiser-notes(?:\/([^/]+))?$/);
  if (influencerNotesMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'ملاحظات المعلن متاحة للمدير والمحرر فقط.' }); return; }
    const [, rawInfluencerId, noteId] = influencerNotesMatch;
    const influencerId = decodeURIComponent(rawInfluencerId);
    if (!database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(influencerId)) {
      json(response, 404, { error: 'السجل غير موجود.' }); return;
    }
    if (method === 'GET' && !noteId) {
      const notes = database.prepare(`SELECT id, note_text AS noteText, created_by_username AS createdBy,
          created_at AS createdAt, updated_by_username AS updatedBy, updated_at AS updatedAt
        FROM influencer_advertiser_notes WHERE influencer_id = ? AND deleted_at IS NULL
        ORDER BY created_at DESC, id DESC`).all(influencerId);
      const history = database.prepare(`SELECT note_id AS noteId, action, previous_text AS previousText,
          note_text AS noteText, actor_username AS actorUsername, changed_at AS changedAt
        FROM influencer_advertiser_note_history WHERE influencer_id = ? ORDER BY changed_at DESC, id DESC`).all(influencerId);
      json(response, 200, { notes, history });
      return;
    }
    if (method === 'POST' && !noteId) {
      const body = await readJson(request);
      const noteText = String(body.noteText || '').trim();
      if (!noteText || noteText.length > 5000) { json(response, 400, { error: 'اكتب ملاحظة من 1 إلى 5000 حرف.' }); return; }
      const id = randomBytes(16).toString('hex');
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO influencer_advertiser_notes
          (id, influencer_id, note_text, created_by_user_id, created_by_username, created_at,
           updated_by_user_id, updated_by_username, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, influencerId, noteText, user.id, user.username, now, user.id, user.username, now);
        database.prepare(`INSERT INTO influencer_advertiser_note_history
          (id, note_id, influencer_id, action, previous_text, note_text, actor_user_id, actor_username, changed_at)
          VALUES (?, ?, ?, 'created', '', ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), id, influencerId, noteText, user.id, user.username, now);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      json(response, 201, { note: {
        id, noteText, createdBy: user.username, createdAt: now, updatedBy: user.username, updatedAt: now
      } });
      return;
    }
    if (noteId && ['PUT', 'DELETE'].includes(method)) {
      if (method === 'DELETE' && !canManageData(user)) {
        json(response, 403, { error: 'حذف الملاحظات متاح للمدير والمحرر.' }); return;
      }
      const existing = database.prepare(`SELECT id, note_text FROM influencer_advertiser_notes
        WHERE id = ? AND influencer_id = ? AND deleted_at IS NULL`).get(noteId, influencerId);
      if (!existing) { json(response, 404, { error: 'الملاحظة غير موجودة.' }); return; }
      const now = new Date().toISOString();
      const noteText = method === 'PUT' ? String((await readJson(request)).noteText || '').trim() : '';
      if (method === 'PUT' && (!noteText || noteText.length > 5000)) {
        json(response, 400, { error: 'اكتب ملاحظة من 1 إلى 5000 حرف.' }); return;
      }
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO influencer_advertiser_note_history
          (id, note_id, influencer_id, action, previous_text, note_text, actor_user_id, actor_username, changed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), noteId, influencerId, method === 'PUT' ? 'updated' : 'deleted',
            existing.note_text, noteText, user.id, user.username, now);
        if (method === 'PUT') {
          database.prepare(`UPDATE influencer_advertiser_notes SET note_text = ?, updated_by_user_id = ?,
            updated_by_username = ?, updated_at = ? WHERE id = ? AND influencer_id = ? AND deleted_at IS NULL`)
            .run(noteText, user.id, user.username, now, noteId, influencerId);
        } else {
          database.prepare(`UPDATE influencer_advertiser_notes SET deleted_at = ?, deleted_by_user_id = ?
            WHERE id = ? AND influencer_id = ? AND deleted_at IS NULL`)
            .run(now, user.id, noteId, influencerId);
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      json(response, 200, { ok: true, ...(method === 'PUT' ? { note: {
        id: noteId, noteText, updatedBy: user.username, updatedAt: now
      } } : {}) });
      return;
    }
  }

  const influencerRelationshipsMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/relationships$/);
  if (influencerRelationshipsMatch && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'مراجعة ارتباطات السجل متاحة للمدير والمحرر.' }); return; }
    const id = decodeURIComponent(influencerRelationshipsMatch[1]);
    if (!database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(id)) {
      json(response, 404, { error: 'السجل غير موجود.' }); return;
    }
    const counts = {
      campaigns: Number(database.prepare('SELECT COUNT(*) AS count FROM campaign_targets WHERE influencer_id = ?').get(id).count),
      offers: Number(database.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE influencer_id = ?').get(id).count),
      visits: Number(database.prepare('SELECT COUNT(*) AS count FROM client_visits WHERE influencer_id = ?').get(id).count),
      clientDecisions: Number(database.prepare('SELECT COUNT(*) AS count FROM client_decision_history WHERE influencer_id = ?').get(id).count),
      inquiries: Number(database.prepare('SELECT COUNT(*) AS count FROM client_inquiries WHERE influencer_id = ?').get(id).count),
      followerHistory: Number(database.prepare('SELECT COUNT(*) AS count FROM influencer_follower_history WHERE influencer_id = ?').get(id).count),
      advertiserNotes: Number(database.prepare('SELECT COUNT(*) AS count FROM influencer_advertiser_notes WHERE influencer_id = ? AND deleted_at IS NULL').get(id).count)
    };
    json(response, 200, { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) });
    return;
  }

  const influencerCollaborationsMatch = pathname.match(/^\/api\/influencers\/([a-f0-9]{32})\/collaborations$/);
  const influencerCollaborationMatch = pathname.match(/^\/api\/influencers\/([a-f0-9]{32})\/collaborations\/([a-f0-9]{32})$/);
  if ((influencerCollaborationsMatch && method === 'GET') || (influencerCollaborationMatch && method === 'PATCH')) {
    if (!requireCollaborationSchema(response)) return;
    const influencerId = influencerCollaborationsMatch?.[1] || influencerCollaborationMatch[1];
    if (!database.prepare('SELECT 1 FROM influencers WHERE id = ?').get(influencerId)) {
      json(response, 404, { error: 'المؤثر غير موجود.' });
      return;
    }
    if (method === 'GET') {
      const collaborations = database.prepare(`SELECT id, campaign_id AS campaignId,
          campaign_name AS campaignName, client_name AS clientName, added_at AS addedAt,
          added_at_is_approximate AS addedAtIsApproximate, legacy_migrated AS legacyMigrated,
          participation_type AS participationType, status, internal_note AS internalNote,
          removed_at AS removedAt, campaign_deleted_at AS campaignDeletedAt
        FROM influencer_collaborations WHERE influencer_id = ?
        ORDER BY (added_at IS NULL), added_at DESC, campaign_name COLLATE NOCASE`)
        .all(influencerId)
        .map((row) => ({
          ...row,
          addedAtIsApproximate: Boolean(row.addedAtIsApproximate),
          legacyMigrated: Boolean(row.legacyMigrated),
          campaignDeleted: Boolean(row.campaignDeletedAt)
        }));
      json(response, 200, { collaborations });
      return;
    }
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, 403, { error: 'تعديل سجل التعاون متاح للمدير والمحرر فقط.' });
      return;
    }
    const campaignId = influencerCollaborationMatch[2];
    const existing = database.prepare(`SELECT id FROM influencer_collaborations
      WHERE influencer_id = ? AND campaign_id = ?`).get(influencerId, campaignId);
    if (!existing) { json(response, 404, { error: 'سجل التعاون غير موجود.' }); return; }
    const body = await readJson(request);
    const allowedKeys = new Set(['participationType', 'internalNote']);
    if (Object.keys(body).some((key) => !allowedKeys.has(key))
      || !Object.keys(body).length) {
      json(response, 400, { error: 'حقول تعديل سجل التعاون غير صالحة.' });
      return;
    }
    const participationType = body.participationType === undefined
      ? null
      : String(body.participationType);
    const internalNote = body.internalNote === undefined ? null
      : typeof body.internalNote === 'string' ? body.internalNote.trim() : null;
    if (participationType !== null && !['visit', 'ugc', 'coverage', 'other'].includes(participationType)) {
      json(response, 400, { error: 'نوع المشاركة غير صالح.' });
      return;
    }
    if (body.internalNote !== undefined && (internalNote === null || internalNote.length > 5000)) {
      json(response, 400, { error: 'الملاحظة الداخلية يجب ألا تتجاوز 5000 حرف.' });
      return;
    }
    const updatedAt = new Date().toISOString();
    database.prepare(`UPDATE influencer_collaborations SET
      participation_type = COALESCE(?, participation_type),
      internal_note = COALESCE(?, internal_note), updated_at = ?
      WHERE influencer_id = ? AND campaign_id = ?`)
      .run(participationType, internalNote, updatedAt, influencerId, campaignId);
    const collaboration = database.prepare(`SELECT id, campaign_id AS campaignId,
        campaign_name AS campaignName, client_name AS clientName, added_at AS addedAt,
        added_at_is_approximate AS addedAtIsApproximate, legacy_migrated AS legacyMigrated,
        participation_type AS participationType, status, internal_note AS internalNote,
        removed_at AS removedAt, campaign_deleted_at AS campaignDeletedAt
      FROM influencer_collaborations WHERE influencer_id = ? AND campaign_id = ?`)
      .get(influencerId, campaignId);
    json(response, 200, { collaboration: {
      ...collaboration,
      addedAtIsApproximate: Boolean(collaboration.addedAtIsApproximate),
      legacyMigrated: Boolean(collaboration.legacyMigrated),
      campaignDeleted: Boolean(collaboration.campaignDeletedAt)
    } });
    return;
  }

  if (pathname === '/api/influencers/filter-options' && method === 'GET') {
    json(response, 200, { filters: getInfluencerFilterOptions() });
    return;
  }

  if (pathname === '/api/interests' && method === 'GET') {
    json(response, 200, {
      interests: database.prepare('SELECT id, name FROM interest_catalog ORDER BY name COLLATE NOCASE').all()
    });
    return;
  }

  if (pathname === '/api/interests' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إضافة الاهتمامات متاحة للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request);
    const { name, normalizedName } = validateInterestName(body.name);
    if (database.prepare('SELECT 1 FROM interest_catalog WHERE normalized_name = ?').get(normalizedName)) {
      json(response, 409, { error: 'هذا الاهتمام موجود بالفعل.' });
      return;
    }
    const id = randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    database.prepare('INSERT INTO interest_catalog (id, name, normalized_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, normalizedName, now, now);
    refreshInterestNames(database.prepare('SELECT name FROM interest_catalog ORDER BY name COLLATE NOCASE').all().map((row) => row.name));
    json(response, 201, { interest: { id, name } });
    return;
  }

  const interestMatch = pathname.match(/^\/api\/interests\/([a-f0-9]{32})$/);
  if (interestMatch && method === 'PUT') {
    if (!canManageData(user)) { json(response, 403, { error: 'تعديل اسم اهتمام مركزي متاح للمدير والمحرر.' }); return; }
    const body = await readJson(request);
    const { name, normalizedName } = validateInterestName(body.name);
    const interest = renameInterest(interestMatch[1], name, normalizedName);
    json(response, 200, { interest });
    return;
  }

  if (pathname === '/api/influencers/by-ids' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) {
      json(response, 403, { error: 'الوصول الجماعي إلى سجلات المعلنين متاح للمدير والمحرر فقط.' });
      return;
    }
    const body = await readJson(request);
    const maxIds = canManageData(user) ? 5000 : 50;
    if (!Array.isArray(body.ids) || body.ids.length > maxIds) {
      json(response, 400, { error: `قائمة المعرّفات غير صالحة أو تتجاوز ${maxIds} سجلًا في الطلب الواحد.` });
      return;
    }
    json(response, 200, getInfluencersByIds(body.ids));
    return;
  }

  if (pathname === '/api/influencers' && method === 'GET') {
    const scope = ['catalog', 'campaign', 'lookup'].includes(url.searchParams.get('scope'))
      ? url.searchParams.get('scope')
      : 'database';
    const previousCollaboration = url.searchParams.get('previousCollaboration') || '';
    if (previousCollaboration && (!collaborationSchemaReady || scope !== 'database')) {
      json(response, 503, { error: 'تصفية سجل التعاون غير متاحة قبل تطبيق ترحيل سجل التعاون.' });
      return;
    }
    const params = new URLSearchParams(url.searchParams);
    if (params.get('status') === 'Archived' && !canManageData(user)) params.set('status', '');
    const result = getInfluencerPage(params, scope, {
      defaultPageSize: scope === 'lookup' ? 20 : 50,
      maxPageSize: scope === 'lookup' ? 50 : 100
    });
    const { collaborationSummaries, ...metadata } = getInfluencerPageMetadata(
      result.rows, ['admin', 'editor'].includes(user.role)
    );
    Object.assign(result, metadata, { collaborationsEnabled: collaborationSchemaReady });
    if (collaborationSchemaReady) {
      result.rows = result.rows.map((row) => ({
        ...row,
        collaborationSummary: collaborationSummaries[row.id] || {
          campaignCount: 0, confirmedVisits: 0, lastCampaignName: ''
        }
      }));
    }
    json(response, 200, result);
    return;
  }

  if (pathname === '/api/influencers/export' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const where = buildInfluencerWhere(url.searchParams);
    const rows = database.prepare(`SELECT i.id, i.record_json FROM influencers i ${where.sql}
      ORDER BY ${influencerSortOrder(url.searchParams.get('sort') || 'recent')}
    `).all(...where.values).map((row) => ({
      ...JSON.parse(row.record_json || '{}'),
      id: row.id
    }));
    json(response, 200, { rows });
    return;
  }

  if (pathname === '/api/campaigns' && method === 'GET') {
    const summaries = campaignSummaries();
    json(response, 200, {
      campaigns: user.role === 'viewer'
        ? summaries.map((campaign) => ({ ...campaign, targets: campaign.targets.map((target) => ({
          ...target, recipientPhone: '', courierContact: '',
          deliveryAddress: '', deliveryMapLink: '', price: '', note: '', campaignPrice: '',
          operationsNotes: '', afterConfirmation: '', campaignInfluencerNote: '',
          contactStatus: '', participationStatus: ''
        })) }))
        : summaries
    });
    return;
  }

  const campaignInfluencerNoteMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/influencer-notes\/([a-f0-9]{32})$/);
  if (campaignInfluencerNoteMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'الملاحظات الداخلية متاحة للمدير والمحرر فقط.' }); return; }
    const [, campaignId, influencerId] = campaignInfluencerNoteMatch;
    const target = database.prepare('SELECT 1 FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?').get(campaignId, influencerId);
    if (!target) { json(response, 404, { error: 'المؤثر غير مرتبط بهذه الحملة.' }); return; }
    if (method === 'PUT') {
      const body = await readJson(request);
      if (typeof body.noteText !== 'string' || body.noteText.length > 2000) {
        json(response, 400, { error: 'الملاحظة مطلوبة ويجب ألا تتجاوز 2000 حرف.' }); return;
      }
      const updatedAt = new Date().toISOString();
      database.prepare(`INSERT INTO campaign_influencer_notes (campaign_id, influencer_id, note_text, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(campaign_id, influencer_id) DO UPDATE SET
        note_text = excluded.note_text, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(campaignId, influencerId, body.noteText, user.id, updatedAt);
      json(response, 200, { note: { campaignId, influencerId, noteText: body.noteText, updatedAt } }); return;
    }
    if (method === 'DELETE') {
      database.prepare('DELETE FROM campaign_influencer_notes WHERE campaign_id = ? AND influencer_id = ?').run(campaignId, influencerId);
      json(response, 200, { ok: true }); return;
    }
    json(response, 405, { error: 'Method not allowed.' }); return;
  }

  const advertiserNotesMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/advertiser-notes(?:\/([a-f0-9]{32}))?$/);
  if (advertiserNotesMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'ملاحظات المعلنين متاحة للمدير والمحرر فقط.' }); return; }
    const [, campaignId, noteId] = advertiserNotesMatch;
    const campaign = database.prepare('SELECT id, company_name AS companyName FROM campaigns WHERE id = ?').get(campaignId);
    if (!campaign) { json(response, 404, { error: 'Campaign not found.' }); return; }
    if (method === 'GET' && !noteId) {
      const notes = database.prepare(`SELECT n.id, n.advertiser_name AS advertiserName,
        n.note_text AS noteText, n.updated_at AS updatedAt
        FROM campaign_advertiser_notes n WHERE n.campaign_id = ? ORDER BY n.advertiser_name`).all(campaignId);
      const advertisers = [...new Set([campaign.companyName, ...notes.map((note) => note.advertiserName)].filter(Boolean))]
        .map((name) => ({ clientName: name, companyName: name }));
      json(response, 200, { advertisers, notes, campaignName: campaign.companyName }); return;
    }
    if (method === 'POST' && !noteId) {
      const body = await readJson(request);
      const noteText = String(body.noteText || '');
      const advertiserName = String(body.advertiserName || '').trim() || campaign.companyName;
      if (noteText.length > 20000) { json(response, 400, { error: 'ملاحظات المعلن تتجاوز 20000 حرف.' }); return; }
      if (advertiserName.length > 150) { json(response, 400, { error: 'اسم المعلن يتجاوز 150 حرفًا.' }); return; }
      const advertiserKey = advertiserName === campaign.companyName
        ? 'campaign' : `name:${advertiserName.toLocaleLowerCase()}`;
      const existing = database.prepare(`SELECT id FROM campaign_advertiser_notes WHERE campaign_id = ? AND advertiser_key = ?`).get(campaignId, advertiserKey);
      const updatedAt = new Date().toISOString();
      if (existing) {
        database.prepare(`UPDATE campaign_advertiser_notes SET note_text = ?, updated_by = ?, updated_at = ? WHERE id = ? AND campaign_id = ?`)
          .run(noteText, user.id, updatedAt, existing.id, campaignId);
        json(response, 200, { note: { id: existing.id, advertiserName, noteText, updatedAt } }); return;
      }
      const id = randomBytes(16).toString('hex');
      database.prepare(`INSERT INTO campaign_advertiser_notes
        (id, campaign_id, client_account_id, advertiser_key, advertiser_name, note_text, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, campaignId, null, advertiserKey, advertiserName, noteText, user.id, updatedAt);
      json(response, 201, { note: { id, advertiserName, noteText, updatedAt } }); return;
    }
    const savedNote = noteId ? database.prepare(`SELECT id, advertiser_name AS advertiserName,
      note_text AS noteText, updated_at AS updatedAt FROM campaign_advertiser_notes
      WHERE id = ? AND campaign_id = ?`).get(noteId, campaignId) : null;
    if (noteId && !savedNote) { json(response, 404, { error: 'Advertiser note not found.' }); return; }
    if (method === 'PATCH' && savedNote) {
      const body = await readJson(request); const noteText = String(body.noteText || '');
      if (noteText.length > 20000) { json(response, 400, { error: 'ملاحظات المعلن تتجاوز 20000 حرف.' }); return; }
      const updatedAt = new Date().toISOString();
      database.prepare(`UPDATE campaign_advertiser_notes SET note_text = ?, updated_by = ?, updated_at = ? WHERE id = ? AND campaign_id = ?`)
        .run(noteText, user.id, updatedAt, noteId, campaignId);
      json(response, 200, { note: { ...savedNote, noteText, updatedAt } }); return;
    }
    json(response, 405, { error: 'Method not allowed.' }); return;
  }

  const briefMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/briefs(?:\/([a-f0-9]{32}))?$/);
  if (briefMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'Briefs are available to administrators and editors only.' }); return; }
    const [, campaignId, briefId] = briefMatch;
    const campaign = database.prepare('SELECT id, company_name AS companyName FROM campaigns WHERE id = ?').get(campaignId);
    if (!campaign) { json(response, 404, { error: 'Campaign not found.' }); return; }
    if (method === 'GET' && !briefId) {
      const now = new Date().toISOString();
      const insert = database.prepare(`INSERT INTO campaign_briefs (id, campaign_id, client_account_id, advertiser_name, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const legacy = database.prepare('SELECT content_json AS contentJson FROM campaign_workspaces WHERE campaign_id = ?').get(campaignId);
      const old = legacy ? JSON.parse(legacy.contentJson) : {};
      const oldText = [old.briefAr, old.briefEn, old.creatorBriefAr, old.creatorBriefEn, old.instructionsAr, old.instructionsEn].filter(Boolean).join('\n\n');
      if (oldText && !database.prepare('SELECT 1 FROM campaign_briefs WHERE campaign_id = ? AND advertiser_name = ?').get(campaignId, `${campaign.companyName} · Legacy brief`)) {
        insert.run(randomBytes(16).toString('hex'), campaignId, null, `${campaign.companyName} · Legacy brief`, JSON.stringify({
          _legacyContent: old, instructions: old.instructionsAr || old.instructionsEn || '', script: [old.briefAr, old.briefEn, old.creatorBriefAr, old.creatorBriefEn].filter(Boolean).join('\n\n')
        }), now, now);
      }
      const briefRows = database.prepare(`SELECT id, advertiser_name AS advertiserName,
        content_json AS contentJson, created_at AS createdAt, updated_at AS updatedAt FROM campaign_briefs WHERE campaign_id = ? AND archived = 0 ORDER BY created_at, advertiser_name`).all(campaignId);
      let briefs = briefRows.map((row) => {
        const content = JSON.parse(row.contentJson);
        if (!Object.prototype.hasOwnProperty.call(content, 'body')) {
          const legacyLines = Object.entries(content)
            .filter(([key, value]) => key !== '_legacyContent' && value !== null && value !== undefined && value !== '')
            .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
          if (!legacyLines.length && content._legacyContent) legacyLines.push(JSON.stringify(content._legacyContent, null, 2));
          content.body = legacyLines.join('\n\n');
          const updatedAt = new Date().toISOString();
          database.prepare('UPDATE campaign_briefs SET content_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(content), updatedAt, row.id);
          row.updatedAt = updatedAt;
        }
        return { ...row, content };
      });
      if (!briefs.length && !database.prepare('SELECT 1 FROM campaign_briefs WHERE campaign_id = ?').get(campaignId)) {
        const id = randomBytes(16).toString('hex');
        database.prepare(`INSERT INTO campaign_briefs (id, campaign_id, advertiser_name, content_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)`)
          .run(id, campaignId, campaign.companyName, now, now);
        briefs = [{ id, advertiserName: campaign.companyName, content: {}, createdAt: now, updatedAt: now }];
      }
      json(response, 200, { briefs }); return;
    }
    if (method === 'POST' && !briefId) {
      const body = await readJson(request); const advertiserName = String(body.advertiserName || '').trim() || 'بريف جديد';
      if (advertiserName.length > 150) { json(response, 400, { error: 'Brief title must be 150 characters or fewer.' }); return; }
      const now = new Date().toISOString(); const id = randomBytes(16).toString('hex');
      database.prepare(`INSERT INTO campaign_briefs (id, campaign_id, client_account_id, advertiser_name, content_json, created_at, updated_at) VALUES (?, ?, ?, ?, '{"body":""}', ?, ?)`)
        .run(id, campaignId, null, advertiserName, now, now);
      json(response, 201, { brief: { id, advertiserName, content: { body: '' }, updatedAt: now } }); return;
    }
    const brief = briefId ? database.prepare(`SELECT id, advertiser_name AS advertiserName,
      content_json AS contentJson FROM campaign_briefs WHERE id = ? AND campaign_id = ? AND archived = 0`).get(briefId, campaignId) : null;
    if (briefId && !brief) { json(response, 404, { error: 'Brief not found.' }); return; }
    if (method === 'PATCH' && brief) {
      const body = await readJson(request); const updates = body.content === undefined ? {} : body.content;
      if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length > 40) { json(response, 400, { error: 'Invalid brief content.' }); return; }
      const advertiserName = body.advertiserName === undefined ? brief.advertiserName : String(body.advertiserName).trim();
      if (advertiserName.length > 150) { json(response, 400, { error: 'Brief title must be 150 characters or fewer.' }); return; }
      for (const [key, value] of Object.entries(updates)) {
        const maximum = key === 'body' ? 1_200_000 : 30000;
        if (!/^[a-zA-Z][\w-]{0,50}$/.test(key) || typeof value !== 'string' || value.length > maximum) { json(response, 400, { error: `Brief fields must be text up to ${maximum} characters.` }); return; }
        if (key === 'googleMapsLink' && value) { let url; try { url = new URL(value); } catch {} if (!url || !['http:', 'https:'].includes(url.protocol)) { json(response, 400, { error: 'Google Maps link must be a valid HTTP or HTTPS URL.' }); return; } }
      }
      const content = { ...JSON.parse(brief.contentJson), ...updates };
      const updatedAt = new Date().toISOString();
      database.prepare('UPDATE campaign_briefs SET advertiser_name = ?, content_json = ?, updated_at = ? WHERE id = ? AND campaign_id = ?')
        .run(advertiserName, JSON.stringify(content), updatedAt, briefId, campaignId);
      json(response, 200, { brief: { id: brief.id, advertiserName, content, updatedAt } }); return;
    }
    if (method === 'DELETE' && brief) { database.prepare('UPDATE campaign_briefs SET archived = 1, updated_at = ? WHERE id = ? AND campaign_id = ?').run(new Date().toISOString(), briefId, campaignId); json(response, 200, { ok: true }); return; }
    json(response, 405, { error: 'Method not allowed.' }); return;
  }

  const workspaceMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/workspace(?:\/(files|evidence)(?:\/([a-f0-9]{32}))?)?$/);
  if (workspaceMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'مساحة الحملة متاحة للمدير والمحرر فقط.' }); return; }
    const [, campaignId, collection, fileId] = workspaceMatch;
    const campaign = database.prepare('SELECT id FROM campaigns WHERE id = ?').get(campaignId);
    if (!campaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    const fileKind = collection === 'evidence' ? 'evidence' : 'attachment';
    if (fileId && method === 'GET') {
      const file = database.prepare(`SELECT file_name, mime_type, file_data FROM campaign_internal_files
        WHERE id = ? AND campaign_id = ? AND kind = ?`).get(fileId, campaignId, fileKind);
      if (!file) { json(response, 404, { error: 'الملف غير موجود.' }); return; }
      const data = Buffer.from(file.file_data);
      response.writeHead(200, { 'Content-Type': file.mime_type, 'Content-Length': data.length,
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.file_name)}`, 'X-Content-Type-Options': 'nosniff' });
      response.end(data);
      return;
    }
    if (fileId && method === 'DELETE') {
      const deleted = database.prepare('DELETE FROM campaign_internal_files WHERE id = ? AND campaign_id = ? AND kind = ?').run(fileId, campaignId, fileKind);
      if (!deleted.changes) { json(response, 404, { error: 'الملف غير موجود.' }); return; }
      json(response, 200, { ok: true });
      return;
    }
    if (!collection && method === 'GET') {
      const saved = database.prepare('SELECT content_json AS contentJson, updated_at AS updatedAt FROM campaign_workspaces WHERE campaign_id = ?').get(campaignId);
      const files = database.prepare(`SELECT id, campaign_id, kind, platform, phase, capture_date, note,
        file_name, mime_type, created_at FROM campaign_internal_files WHERE campaign_id = ? ORDER BY created_at DESC`).all(campaignId);
      const content = saved ? JSON.parse(saved.contentJson) : {};
      let migrated = false;
      if (!Array.isArray(content.invitationCards)) {
        const invitationParts = [
          ['عنوان الدعوة', content.invitationTitle], ['نص الدعوة', content.invitationBody],
          ['تفاصيل التعاون', content.invitationDetails], ['ملاحظات إضافية', content.invitationNotes],
          ['الدعوة بالعربية', content.invitationAr], ['Invitation in English', content.invitationEn]
        ].filter(([, value]) => typeof value === 'string' && value.length);
        content.invitationCards = invitationParts.length ? [{
          id: randomBytes(16).toString('hex'), title: content.invitationTitle || 'الدعوة السابقة',
          body: invitationParts.map(([label, value]) => `${label}:\n${value}`).join('\n\n')
        }] : [];
        migrated = true;
      }
      if (!Array.isArray(content.afterConfirmationCards)) {
        const instructionParts = [
          ['تعليمات ما بعد التأكيد بالعربية', content.afterConfirmationAr],
          ['After Confirmation instructions', content.afterConfirmationEn],
          ['التعليمات السابقة', content.instructionsAr], ['Previous instructions', content.instructionsEn]
        ].filter(([, value]) => typeof value === 'string' && value.length);
        const cards = instructionParts.length ? [{
          id: randomBytes(16).toString('hex'), title: 'التعليمات العامة السابقة',
          body: instructionParts.map(([label, value]) => `${label}:\n${value}`).join('\n\n')
        }] : [];
        const legacyTargets = database.prepare(`SELECT ct.influencer_id AS influencerId, ct.after_confirmation AS body,
          json_extract(i.record_json, '$.Name') AS name
          FROM campaign_targets ct JOIN influencers i ON i.id = ct.influencer_id
          WHERE ct.campaign_id = ? AND ct.after_confirmation <> '' ORDER BY ct.position`).all(campaignId);
        for (const target of legacyTargets) cards.push({
          id: randomBytes(16).toString('hex'), title: target.name || 'تعليمات مؤثر سابقة', body: target.body
        });
        content.afterConfirmationCards = cards;
        migrated = true;
      }
      let updatedAt = saved?.updatedAt || '';
      if (migrated) {
        updatedAt = new Date().toISOString();
        database.prepare(`INSERT INTO campaign_workspaces (campaign_id, content_json, updated_by, updated_at)
          VALUES (?, ?, ?, ?) ON CONFLICT(campaign_id) DO UPDATE SET content_json = excluded.content_json,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
          .run(campaignId, JSON.stringify(content), user.id, updatedAt);
      }
      json(response, 200, { content, updatedAt, files: files.map(presentationFileInfo) });
      return;
    }
    if (!collection && method === 'PATCH') {
      const body = await readJson(request);
      const keys = ['briefAr', 'briefEn', 'invitationAr', 'invitationEn', 'creatorBriefAr', 'creatorBriefEn', 'afterConfirmationAr', 'afterConfirmationEn', 'instructionsAr', 'instructionsEn', 'invitationTitle', 'invitationBody', 'invitationDetails', 'invitationNotes'];
      const existing = database.prepare('SELECT content_json AS contentJson FROM campaign_workspaces WHERE campaign_id = ?').get(campaignId);
      const content = existing ? JSON.parse(existing.contentJson) : {};
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(body.content || {}, key)) continue;
        const value = String(body.content?.[key] || '');
        if (value.length > 20000) { json(response, 400, { error: 'النصوص يجب ألا تتجاوز 20000 حرف لكل حقل.' }); return; }
        content[key] = value;
      }
      for (const key of ['invitationCards', 'afterConfirmationCards']) {
        if (!Object.prototype.hasOwnProperty.call(body.content || {}, key)) continue;
        const incoming = body.content[key];
        if (!Array.isArray(incoming)) { json(response, 400, { error: 'قائمة البطاقات غير صالحة.' }); return; }
        const ids = new Set();
        const cards = [];
        for (const card of incoming) {
          if (!card || typeof card !== 'object' || Array.isArray(card)
            || typeof card.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(card.id) || ids.has(card.id)
            || typeof card.title !== 'string' || card.title.length > 150
            || typeof card.body !== 'string' || card.body.length > 100000) {
            json(response, 400, { error: 'عنوان البطاقة يجب ألا يتجاوز 150 حرفًا ونصها 100000 حرف.' }); return;
          }
          ids.add(card.id);
          cards.push({ id: card.id, title: card.title, body: card.body });
        }
        content[key] = cards;
      }
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO campaign_workspaces (campaign_id, content_json, updated_by, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(campaign_id) DO UPDATE SET content_json = excluded.content_json,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(campaignId, JSON.stringify(content), user.id, now);
      json(response, 200, { content, updatedAt: now });
      return;
    }
    if (collection && method === 'POST' && !fileId) {
      const body = await readJson(request);
      const fileName = String(body.fileName || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').slice(0, 180);
      const mimeType = String(body.mimeType || '').toLowerCase();
      const encoded = String(body.dataBase64 || '');
      if (!fileName || encoded.length > 4_200_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
        json(response, 400, { error: 'الملف غير صالح أو يتجاوز 3 ميجابايت.' }); return;
      }
      const bytes = Buffer.from(encoded, 'base64');
      const signature = bytes.subarray(0, 12).toString('hex');
      const validImage = (mimeType === 'image/png' && signature.startsWith('89504e47'))
        || (mimeType === 'image/jpeg' && signature.startsWith('ffd8ff'))
        || (mimeType === 'image/webp' && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP');
      const validPdf = mimeType === 'application/pdf' && bytes.subarray(0, 5).toString() === '%PDF-';
      if (!bytes.length || bytes.length > 3 * 1024 * 1024 || !(validImage || (fileKind === 'attachment' && validPdf))) {
        json(response, 400, { error: 'يسمح بصور PNG أو JPG أو WebP، وبملفات PDF للمرفقات فقط، حتى 3 ميجابايت.' }); return;
      }
      const platform = String(body.platform || '');
      const phase = String(body.phase || '');
      const captureDate = String(body.captureDate || '');
      const note = String(body.note || '').slice(0, 2000);
      const captureTimestamp = Date.parse(`${captureDate}T00:00:00Z`);
      if (fileKind === 'evidence' && (!['Instagram', 'TikTok'].includes(platform) || !['before', 'after'].includes(phase)
          || (captureDate && (!/^\d{4}-\d{2}-\d{2}$/.test(captureDate) || !Number.isFinite(captureTimestamp)
            || new Date(captureTimestamp).toISOString().slice(0, 10) !== captureDate)))) {
        json(response, 400, { error: 'بيانات صورة Before/After غير صالحة.' }); return;
      }
      const id = randomBytes(16).toString('hex');
      const createdAt = new Date().toISOString();
      database.prepare(`INSERT INTO campaign_internal_files
        (id, campaign_id, kind, platform, phase, capture_date, note, file_name, mime_type, file_data, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, campaignId, fileKind, fileKind === 'evidence' ? platform : null,
          fileKind === 'evidence' ? phase : null, captureDate || null, note, fileName, mimeType, bytes, user.id, createdAt);
      json(response, 201, { file: presentationFileInfo({ id, campaign_id: campaignId, kind: fileKind,
        platform, phase, capture_date: captureDate, note, file_name: fileName, mime_type: mimeType, created_at: createdAt }) });
      return;
    }
    json(response, 405, { error: 'العملية غير مدعومة.' });
    return;
  }

  if (pathname === '/api/visit-schedules' && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'جداول الزيارات متاحة للمدير والمحرر فقط.' }); return; }
    const schedules = database.prepare(`SELECT s.id, s.title,
        s.client_name AS clientName, s.client_company AS clientCompany,
        s.campaign_id AS campaignId, s.client_note AS clientNote, s.status, s.active,
        ${publicVisitScheduleQrColumnSql()}
        s.link_ciphertext AS linkCiphertext, s.created_at AS createdAt, s.updated_at AS updatedAt,
        c.campaign_name AS campaignName
      FROM public_visit_schedules s
      LEFT JOIN campaigns c ON c.id = s.campaign_id
      ORDER BY s.updated_at DESC, s.created_at DESC`).all().map(publicVisitScheduleAdminSummary);
    const campaigns = database.prepare(`SELECT id, campaign_name AS name FROM campaigns
      WHERE active = 1 ORDER BY campaign_name COLLATE NOCASE`).all();
    json(response, 200, {
      schedules, campaigns, keyConfigured: Boolean(linkEncryptionKey),
      visitQrEnabled: visitQrSchemaReady
    });
    return;
  }

  if (pathname === '/api/visit-schedules' && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'إنشاء جدول زيارات متاح للمدير والمحرر.' }); return; }
    const body = await readJson(request);
    const title = String(body.title || '').trim();
    const clientName = String(body.clientName || '').trim();
    const clientCompany = String(body.clientCompany || body.companyName || '').trim();
    const campaignId = String(body.campaignId || '').trim() || null;
    const clientNote = String(body.clientNote || '').trim();
    if (!title || title.length > 150 || clientName.length > 100 || clientCompany.length > 150 || clientNote.length > 2000) {
      json(response, 400, { error: 'أدخل عنوانًا صالحًا، واسم عميل وشركة ضمن الحدود، وملاحظة لا تتجاوز 2000 حرف.' }); return;
    }
    if (campaignId && !database.prepare('SELECT id FROM campaigns WHERE id = ?').get(campaignId)) {
      json(response, 400, { error: 'الحملة المحددة غير موجودة.' }); return;
    }
    const campaignCompany = campaignId
      ? database.prepare('SELECT company_name AS companyName FROM campaigns WHERE id = ?').get(campaignId)?.companyName || ''
      : '';
    const id = randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO public_visit_schedules
      (id, client_name, client_company, campaign_id, title, client_note, status, active, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?)`)
      .run(id, clientName || campaignCompany, clientCompany || campaignCompany,
        campaignId, title, clientNote, user.id, now, now);
    const schedule = database.prepare(`SELECT s.id, s.title,
        s.client_name AS clientName, s.client_company AS clientCompany,
        s.campaign_id AS campaignId, s.client_note AS clientNote, s.status, s.active,
        ${publicVisitScheduleQrColumnSql()}
        s.link_ciphertext AS linkCiphertext, s.created_at AS createdAt, s.updated_at AS updatedAt,
        c.campaign_name AS campaignName
      FROM public_visit_schedules s
      LEFT JOIN campaigns c ON c.id = s.campaign_id WHERE s.id = ?`).get(id);
    json(response, 201, { schedule: publicVisitScheduleAdminSummary(schedule) });
    return;
  }

  if (pathname === '/api/visit-schedules/import-confirm' && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'تأكيد استيراد جدول الزيارات متاح للمدير والمحرر.' }); return; }
    const body = await readJson(request);
    const previewId = String(body.previewId || '');
    const preview = publicVisitImportPreviews.get(previewId);
    if (!preview || preview.expiresAt <= Date.now() || preview.userId !== user.id) {
      json(response, 410, { error: 'انتهت صلاحية المعاينة؛ أعد رفع الملف.' }); return;
    }
    if (!database.prepare('SELECT id FROM public_visit_schedules WHERE id = ?').get(preview.scheduleId)) {
      publicVisitImportPreviews.delete(previewId);
      json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return;
    }
    const rows = preview.rows.filter((row) => row.status === 'matched');
    if (!rows.length) { json(response, 400, { error: 'لا توجد مطابقة صالحة للإضافة؛ راجع الصفوف غير الموجودة أو الملتبسة.' }); return; }
    const ids = [...new Set(rows.map((row) => row.influencerId))];
    const availableIds = new Set(database.prepare(`SELECT id FROM influencers
      WHERE archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((row) => row.id));
    if (availableIds.size !== ids.length) {
      json(response, 409, { error: 'تغيّرت بعض السجلات منذ المعاينة؛ أعد رفع الملف لمراجعتها.' }); return;
    }
    const now = new Date().toISOString();
    let added = 0;
    let codesMissing = 0;
    for (const row of rows) {
      const result = insertPublicVisit({
        id: randomBytes(16).toString('hex'), scheduleId: preview.scheduleId,
        influencerId: row.influencerId, date: row.date || null,
        startTime: row.startTime || null, endTime: row.endTime || null, now
      });
      if (result.inserted) added += 1;
      if (result.inserted && result.codeRequired && !result.qrIssued) codesMissing += 1;
    }
    database.prepare('UPDATE public_visit_schedules SET updated_at = ? WHERE id = ?').run(now, preview.scheduleId);
    publicVisitImportPreviews.delete(previewId);
    json(response, 200, { added, alreadyScheduled: rows.length - added, codesMissing });
    return;
  }

  const scheduleSearchMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/influencer-search$/);
  if (scheduleSearchMatch && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'البحث لمؤثري الزيارات متاح للمدير والمحرر فقط.' }); return; }
    const scheduleId = scheduleSearchMatch[1];
    if (!database.prepare('SELECT id FROM public_visit_schedules WHERE id = ?').get(scheduleId)) {
      json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return;
    }
    const query = String(url.searchParams.get('q') || '').trim().toLocaleLowerCase();
    const candidates = database.prepare(`SELECT id, record_json AS recordJson FROM influencers
      WHERE archived_at IS NULL ORDER BY rowid DESC LIMIT 5000`).all()
      .map((row) => {
        const record = JSON.parse(row.recordJson || '{}');
        return { id: row.id, ...visitInfluencerIdentity(record), search: JSON.stringify(record).toLocaleLowerCase() };
      })
      .filter((record) => !query || record.search.includes(query))
      .slice(0, 40)
      .map(({ search, ...record }) => record);
    json(response, 200, { candidates });
    return;
  }

  const scheduleImportMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/import-preview$/);
  if (scheduleImportMatch && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'معاينة شيت الزيارات متاحة للمدير والمحرر فقط.' }); return; }
    const scheduleId = scheduleImportMatch[1];
    if (!database.prepare('SELECT id FROM public_visit_schedules WHERE id = ?').get(scheduleId)) {
      json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return;
    }
    const body = await readJson(request);
    let sourceSheet;
    try { sourceSheet = readPublicVisitScheduleSheet(body.fileName, body.fileBase64); }
    catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    const rows = matchPublicVisitScheduleRows(sourceSheet.rows, scheduleId);
    const counts = Object.fromEntries(['matched', 'duplicate', 'unmatched', 'ambiguous', 'invalid', 'already-in-schedule']
      .map((status) => [status, rows.filter((row) => row.status === status).length]));
    const previewId = savePublicVisitImportPreview({ userId: user.id, scheduleId, rows });
    json(response, 200, {
      previewId, rows, counts, usernameColumn: sourceSheet.usernameColumn,
      ignoredColumns: sourceSheet.ignoredColumns, expiresInSeconds: 600
    });
    return;
  }

  const scheduleVisitsMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/visits$/);
  if (scheduleVisitsMatch && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'إضافة الزيارات متاحة للمدير والمحرر.' }); return; }
    const scheduleId = scheduleVisitsMatch[1];
    if (!database.prepare('SELECT id FROM public_visit_schedules WHERE id = ?').get(scheduleId)) {
      json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return;
    }
    const body = await readJson(request);
    if (!Array.isArray(body.visits) || !body.visits.length || body.visits.length > 500) {
      json(response, 400, { error: 'اختر من مؤثر واحد إلى 500 مؤثر.' }); return;
    }
    const visits = [];
    for (const row of body.visits) {
      if (!/^[a-f0-9]{32}$/i.test(String(row?.influencerId || ''))) {
        json(response, 400, { error: 'تضمن الاختيار مؤثرًا غير صالح.' }); return;
      }
      let normalized;
      try { normalized = normalizePublicVisitInput(row); }
      catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      const branchName = String(row.branchName || '').trim();
      const internalNotes = String(row.internalNotes || '').trim();
      if (branchName.length > 200 || internalNotes.length > 2000) {
        json(response, 400, { error: 'اسم الفرع يجب ألا يتجاوز 200 حرفًا والملاحظة الداخلية 2000 حرف.' }); return;
      }
      visits.push({ influencerId: String(row.influencerId), ...normalized, branchName, internalNotes });
    }
    const ids = [...new Set(visits.map((visit) => visit.influencerId))];
    if (ids.length !== visits.length) { json(response, 400, { error: 'تضمن الاختيار مؤثرًا مكررًا.' }); return; }
    const availableIds = new Set(database.prepare(`SELECT id FROM influencers
      WHERE archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((row) => row.id));
    if (availableIds.size !== ids.length) { json(response, 400, { error: 'بعض المؤثرين غير موجودين أو مؤرشفون.' }); return; }
    const now = new Date().toISOString();
    let added = 0;
    let codesMissing = 0;
    for (const visit of visits) {
      const result = insertPublicVisit({
        id: randomBytes(16).toString('hex'), scheduleId, influencerId: visit.influencerId,
        date: visit.date, startTime: visit.startTime, endTime: visit.endTime,
        branchName: visit.branchName, internalNotes: visit.internalNotes, now
      });
      if (result.inserted) added += 1;
      if (result.inserted && result.codeRequired && !result.qrIssued) codesMissing += 1;
    }
    database.prepare('UPDATE public_visit_schedules SET updated_at = ? WHERE id = ?').run(now, scheduleId);
    json(response, 200, { added, alreadyScheduled: visits.length - added, codesMissing });
    return;
  }

  const scheduleVisitItemMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/visits\/([a-f0-9]{32})$/);
  if (scheduleVisitItemMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!canManageData(user)) { json(response, 403, { error: 'تعديل الزيارات متاح للمدير والمحرر.' }); return; }
    const [, scheduleId, visitId] = scheduleVisitItemMatch;
    const privateColumns = visitQrSchemaReady
      ? `, branch_name AS branchName, internal_notes AS internalNotes,
        confirmed_at AS confirmedAt, qr_token_hash AS qrTokenHash,
        qr_link_ciphertext AS qrLinkCiphertext`
      : '';
    const visit = database.prepare(`SELECT id, visit_date AS date, start_time AS startTime,
      end_time AS endTime, status_override AS statusOverride,
      status_override_updated_at AS statusOverrideUpdatedAt${privateColumns} FROM public_visits
      WHERE id = ? AND schedule_id = ?`).get(visitId, scheduleId);
    if (!visit) { json(response, 404, { error: 'الزيارة غير موجودة.' }); return; }
    if (method === 'DELETE') {
      database.prepare('DELETE FROM public_visits WHERE id = ? AND schedule_id = ?').run(visitId, scheduleId);
      database.prepare('UPDATE public_visit_schedules SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), scheduleId);
      json(response, 200, { ok: true });
      return;
    }
    const body = await readJson(request);
    let normalized;
    try {
      normalized = normalizePublicVisitInput({
        date: body.date === undefined ? visit.date : body.date,
        startTime: body.startTime === undefined ? visit.startTime : body.startTime,
        endTime: body.endTime === undefined ? visit.endTime : body.endTime
      });
    } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    let statusOverride = visit.statusOverride;
    if (body.statusOverride !== undefined) {
      statusOverride = String(body.statusOverride || '');
      if (!['', 'completed', 'not_done', 'cancelled'].includes(statusOverride)) {
        json(response, 400, { error: 'حالة الزيارة غير صالحة.' }); return;
      }
      statusOverride = statusOverride || null;
    }
    const statusChanged = statusOverride !== visit.statusOverride;
    const reason = String(body.reason || '').trim();
    if (statusChanged && statusOverride && (!reason || reason.length > 1000)) {
      json(response, 400, { error: 'اكتب سببًا داخليًا للحالة اليدوية لا يتجاوز 1000 حرف.' }); return;
    }
    const branchName = body.branchName === undefined ? visit.branchName || '' : String(body.branchName || '').trim();
    const internalNotes = body.internalNotes === undefined ? visit.internalNotes || '' : String(body.internalNotes || '').trim();
    if (branchName.length > 200 || internalNotes.length > 2000) {
      json(response, 400, { error: 'اسم الفرع يجب ألا يتجاوز 200 حرفًا والملاحظة الداخلية 2000 حرف.' }); return;
    }
    const now = new Date().toISOString();
    if (visitQrSchemaReady) {
      const newQr = normalized.date && normalized.startTime && !visit.qrTokenHash
        ? newPublicVisitCheckinCredentials()
        : null;
      database.prepare(`UPDATE public_visits SET visit_date = ?, start_time = ?, end_time = ?,
        branch_name = ?, internal_notes = ?, status_override = ?,
        status_override_updated_at = ?, updated_at = ?,
        qr_token_hash = COALESCE(qr_token_hash, ?),
        qr_link_ciphertext = COALESCE(qr_link_ciphertext, ?),
        qr_enabled = CASE WHEN qr_token_hash IS NULL AND ? IS NOT NULL THEN 1 ELSE qr_enabled END,
        confirmed_at = CASE WHEN ? = 'completed' THEN COALESCE(confirmed_at, ?) ELSE confirmed_at END,
        confirmation_source = CASE WHEN ? = 'completed' THEN COALESCE(confirmation_source, 'manual') ELSE confirmation_source END,
        confirmation_actor_user_id = CASE WHEN ? = 'completed' AND confirmed_at IS NULL THEN ? ELSE confirmation_actor_user_id END,
        confirmation_actor_username = CASE WHEN ? = 'completed' AND confirmed_at IS NULL THEN ? ELSE confirmation_actor_username END,
        confirmation_reason = CASE WHEN ? = 'completed' AND confirmed_at IS NULL THEN ? ELSE confirmation_reason END
        WHERE id = ? AND schedule_id = ?`)
        .run(normalized.date, normalized.startTime, normalized.endTime, branchName, internalNotes,
          statusOverride, statusChanged ? (statusOverride ? now : null) : visit.statusOverrideUpdatedAt || null,
          now, newQr?.tokenHash || null, newQr?.linkCiphertext || null, newQr?.tokenHash || null,
          statusOverride, now, statusOverride, statusOverride, user.id,
          statusOverride, user.username, statusOverride, reason, visitId, scheduleId);
    } else {
      database.prepare(`UPDATE public_visits SET visit_date = ?, start_time = ?, end_time = ?,
        status_override = ?, status_override_updated_at = ?, updated_at = ?
        WHERE id = ? AND schedule_id = ?`)
        .run(normalized.date, normalized.startTime, normalized.endTime, statusOverride,
          statusChanged ? (statusOverride ? now : null) : visit.statusOverrideUpdatedAt || null,
          now, visitId, scheduleId);
    }
    const appointmentChanged = normalized.date !== visit.date
      || normalized.startTime !== visit.startTime || normalized.endTime !== visit.endTime;
    if (visitQrSchemaReady && appointmentChanged) {
      recordPublicVisitChange({
        visitId, eventType: 'appointment_updated', eventAt: now, user,
        oldVisit: visit, newVisit: normalized
      });
    }
    if (visitQrSchemaReady && statusChanged) {
      recordPublicVisitChange({
        visitId, eventType: 'status_updated', eventAt: now, user, reason,
        oldStatus: visit.statusOverride || publicVisitState({
          visit_date: visit.date, start_time: visit.startTime, end_time: visit.endTime,
          status_override: visit.statusOverride, confirmed_at: visit.confirmedAt
        }),
        newStatus: statusOverride || publicVisitState({
          visit_date: normalized.date, start_time: normalized.startTime, end_time: normalized.endTime,
          status_override: null, confirmed_at: statusOverride === 'completed' ? now : visit.confirmedAt
        })
      });
    }
    database.prepare('UPDATE public_visit_schedules SET updated_at = ? WHERE id = ?').run(now, scheduleId);
    json(response, 200, { ok: true });
    return;
  }

  const visitQrActionMatch = pathname.match(
    /^\/api\/visit-schedules\/([a-f0-9]{32})\/visits\/([a-f0-9]{32})\/(checkin-link|qr\.svg|qr\.png|qr\/reissue|qr\/disable|qr\/enable|attempts|confirm)$/
  );
  if (visitQrActionMatch) {
    if (!canManageData(user)) { json(response, 403, { error: 'إدارة تأكيدات الزيارات متاحة للمدير والمحرر.' }); return; }
    if (!visitQrSchemaReady) { json(response, 503, { error: 'فعّل ترحيل QR بعد النسخة الاحتياطية قبل إدارة أكواد الزيارات.' }); return; }
    const [, scheduleId, visitId, action] = visitQrActionMatch;
    const visit = database.prepare(`SELECT v.id, v.visit_date AS date, v.start_time AS startTime,
        v.end_time AS endTime, v.status_override AS statusOverride,
        v.qr_token_hash AS qrTokenHash, v.qr_link_ciphertext AS qrLinkCiphertext,
        v.qr_enabled AS qrEnabled, v.confirmed_at AS confirmedAt
      FROM public_visits v WHERE v.id = ? AND v.schedule_id = ?`).get(visitId, scheduleId);
    if (!visit) { json(response, 404, { error: 'الزيارة غير موجودة.' }); return; }

    if (action === 'checkin-link' && method === 'GET') {
      if (!visit.qrEnabled || !visit.qrLinkCiphertext) {
        json(response, 409, { error: 'كود الزيارة غير متاح أو موقوف.' }); return;
      }
      const token = decryptLinkToken(visit.qrLinkCiphertext);
      json(response, 200, { checkinPath: publicLink(`/visit-checkin/${token}`) });
      return;
    }

    if ((action === 'qr.svg' || action === 'qr.png') && method === 'GET') {
      if (!visit.qrEnabled || !visit.qrLinkCiphertext) {
        json(response, 409, { error: 'كود الزيارة غير متاح أو موقوف.' }); return;
      }
      const token = decryptLinkToken(visit.qrLinkCiphertext);
      const checkinUrl = publicVisitCheckinUrl(request, token);
      const svg = action === 'qr.svg';
      const image = svg ? createQrSvg(checkinUrl) : createQrPng(checkinUrl);
      response.writeHead(200, {
        'Content-Type': svg ? 'image/svg+xml; charset=utf-8' : 'image/png',
        'Content-Length': image.length,
        'Content-Disposition': `${url.searchParams.get('download') === '1' ? 'attachment' : 'inline'}; filename="visit-${visitId}-qr.${svg ? 'svg' : 'png'}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow, noarchive'
      });
      response.end(image);
      return;
    }

    if (action === 'attempts' && method === 'GET') {
      const attempts = database.prepare(`SELECT outcome, reason, attempted_at AS attemptedAt,
          latitude, longitude, accuracy, geolocation_at AS geolocationAt,
          geolocation_status AS geolocationStatus, device_type AS deviceType
        FROM public_visit_scan_attempts WHERE visit_id = ?
        ORDER BY attempted_at DESC LIMIT 200`).all(visitId).map((attempt) => ({
        ...attempt,
        mapUrl: attempt.latitude !== null && attempt.longitude !== null
          ? `https://maps.google.com/?q=${encodeURIComponent(`${attempt.latitude},${attempt.longitude}`)}`
          : ''
      }));
      const changes = database.prepare(`SELECT event_type AS eventType, old_date AS oldDate,
          old_start_time AS oldStartTime, old_end_time AS oldEndTime,
          new_date AS newDate, new_start_time AS newStartTime, new_end_time AS newEndTime,
          old_status AS oldStatus, new_status AS newStatus, reason,
          actor_username AS actorUsername, event_at AS eventAt
        FROM public_visit_change_history WHERE visit_id = ?
        ORDER BY event_at DESC LIMIT 200`).all(visitId);
      json(response, 200, { attempts, changes });
      return;
    }

    if (action === 'confirm' && method === 'POST') {
      const body = await readJson(request);
      const reason = String(body.reason || '').trim();
      const localTime = String(body.confirmedAt || '');
      const match = localTime.match(/^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/);
      const parsedAt = match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:00+03:00`) : NaN;
      if (!reason || reason.length > 1000) {
        json(response, 400, { error: 'سبب التأكيد اليدوي إلزامي وبحد أقصى 1000 حرف.' }); return;
      }
      if (!match || !Number.isFinite(parsedAt)) {
        json(response, 400, { error: 'حدد تاريخ ووقت التأكيد بتوقيت الرياض.' }); return;
      }
      if (visit.statusOverride === 'cancelled') {
        json(response, 409, { error: 'لا يمكن تأكيد زيارة ملغاة.' }); return;
      }
      if (visit.confirmedAt || visit.statusOverride === 'completed') {
        json(response, 409, { error: 'الزيارة مؤكدة بالفعل.' }); return;
      }
      const confirmedAt = new Date(parsedAt).toISOString();
      const updated = database.prepare(`UPDATE public_visits SET confirmed_at = ?,
        confirmation_source = 'manual', confirmation_actor_user_id = ?,
        confirmation_actor_username = ?, confirmation_reason = ?,
        status_override = CASE WHEN status_override = 'not_done' THEN NULL ELSE status_override END,
        status_override_updated_at = CASE WHEN status_override = 'not_done' THEN NULL ELSE status_override_updated_at END,
        updated_at = ? WHERE id = ? AND confirmed_at IS NULL
          AND COALESCE(status_override, '') != 'cancelled'`)
        .run(confirmedAt, user.id, user.username, reason, new Date().toISOString(), visitId);
      if (!updated.changes) { json(response, 409, { error: 'تغيرت حالة الزيارة؛ حدّث الصفحة ثم أعد المحاولة.' }); return; }
      recordPublicVisitChange({
        visitId, eventType: 'manual_confirm', eventAt: confirmedAt, user, reason
      });
      json(response, 200, { ok: true, confirmedAt });
      return;
    }

    if (action === 'qr/reissue' && method === 'POST') {
      const credentials = newPublicVisitCheckinCredentials();
      if (!credentials) { json(response, 503, { error: linkEncryptionUnavailableMessage }); return; }
      const updatedAt = new Date().toISOString();
      database.prepare(`UPDATE public_visits SET qr_token_hash = ?, qr_link_ciphertext = ?,
        qr_enabled = 1, updated_at = ? WHERE id = ? AND schedule_id = ?`)
        .run(credentials.tokenHash, credentials.linkCiphertext, updatedAt, visitId, scheduleId);
      recordPublicVisitChange({ visitId, eventType: 'qr_reissued', eventAt: updatedAt, user });
      json(response, 200, { checkinPath: publicLink(`/visit-checkin/${decryptLinkToken(credentials.linkCiphertext)}`) });
      return;
    }

    if (action === 'qr/disable' && method === 'POST') {
      const updatedAt = new Date().toISOString();
      database.prepare(`UPDATE public_visits SET qr_enabled = 0, updated_at = ?
        WHERE id = ? AND schedule_id = ?`).run(updatedAt, visitId, scheduleId);
      recordPublicVisitChange({ visitId, eventType: 'qr_disabled', eventAt: updatedAt, user });
      json(response, 200, { ok: true, qrEnabled: false });
      return;
    }

    if (action === 'qr/enable' && method === 'POST') {
      if (!visit.qrTokenHash || !visit.qrLinkCiphertext) {
        json(response, 409, { error: 'أعد إصدار الكود أولاً قبل تفعيله.' }); return;
      }
      const updatedAt = new Date().toISOString();
      database.prepare(`UPDATE public_visits SET qr_enabled = 1, updated_at = ?
        WHERE id = ? AND schedule_id = ?`).run(updatedAt, visitId, scheduleId);
      json(response, 200, { ok: true, qrEnabled: true });
      return;
    }
  }

  const visitQrBundleMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/qr-bundle\.zip$/);
  if (visitQrBundleMatch && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'تنزيل أكواد الزيارات متاح للمدير والمحرر.' }); return; }
    if (!visitQrSchemaReady) { json(response, 503, { error: 'فعّل ترحيل QR بعد النسخة الاحتياطية قبل تنزيل الأكواد.' }); return; }
    const scheduleId = visitQrBundleMatch[1];
    const schedule = database.prepare(`SELECT s.id, s.title, s.client_name AS clientName
      FROM public_visit_schedules s
      WHERE s.id = ?`).get(scheduleId);
    if (!schedule) { json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return; }
    const visits = database.prepare(`SELECT v.id, v.visit_date AS date, v.start_time AS startTime,
        v.end_time AS endTime, v.branch_name AS branchName,
        v.qr_token_hash AS qrTokenHash, v.qr_link_ciphertext AS qrLinkCiphertext,
        v.qr_enabled AS qrEnabled, i.record_json AS recordJson
      FROM public_visits v JOIN influencers i ON i.id = v.influencer_id
      WHERE v.schedule_id = ? AND v.visit_date IS NOT NULL AND v.start_time IS NOT NULL
      ORDER BY v.visit_date, v.start_time, i.rowid`).all(scheduleId);
    if (!visits.length) { json(response, 409, { error: 'لا توجد زيارات مجدولة لتنزيل أكوادها.' }); return; }
    if (visits.some((visit) => !visit.qrEnabled || !visit.qrTokenHash || !visit.qrLinkCiphertext)) {
      json(response, 409, { error: 'تأكد من إصدار وتفعيل كود لكل زيارة مجدولة قبل التنزيل.' }); return;
    }
    const files = visits.map((visit) => {
      const token = decryptLinkToken(visit.qrLinkCiphertext);
      const checkinUrl = publicVisitCheckinUrl(request, token);
      const identity = visitInfluencerIdentity(JSON.parse(visit.recordJson || '{}'));
      const label = schedule.clientName || visit.branchName || schedule.title;
      return {
        name: `visits/${visit.id}.svg`,
        data: visitQrCardSvg({ ...identity, ...visit }, label, checkinUrl)
      };
    });
    const archive = createZipArchive(files);
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': archive.length,
      'Content-Disposition': `attachment; filename="visit-qr-${scheduleId}.zip"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    response.end(archive);
    return;
  }

  const scheduleActionMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})\/(publish|reissue|link|draft)$/);
  if (scheduleActionMatch) {
    if (!canManageData(user)) { json(response, 403, { error: 'إدارة روابط الزيارات متاحة للمدير والمحرر.' }); return; }
    const [, scheduleId, action] = scheduleActionMatch;
    const schedule = database.prepare(`SELECT id, status, active, link_ciphertext AS linkCiphertext
      FROM public_visit_schedules WHERE id = ?`).get(scheduleId);
    if (!schedule) { json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return; }
    if (action === 'link' && method === 'GET') {
      if (!schedule.linkCiphertext) { json(response, 409, { error: 'لا يوجد رابط صادر لهذا الجدول؛ انشره بعد ضبط مفتاح الروابط.' }); return; }
      const token = decryptLinkToken(schedule.linkCiphertext);
      json(response, 200, { url: publicLink(`/visit-schedule/${token}`) });
      return;
    }
    if (action === 'draft' && method === 'POST') {
      database.prepare(`UPDATE public_visit_schedules SET status = 'draft', active = 0,
        token_hash = NULL, link_ciphertext = NULL, updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), scheduleId);
      json(response, 200, { ok: true });
      return;
    }
    if (action === 'publish' && method === 'POST' && schedule.status === 'published') {
      json(response, 409, { error: 'الجدول منشور بالفعل؛ استخدم إعادة إصدار الرابط لتغيير رابطه.' }); return;
    }
    if ((action === 'publish' || action === 'reissue') && method === 'POST') {
      const token = randomBytes(32).toString('base64url');
      const linkCiphertext = encryptLinkToken(token);
      database.prepare(`UPDATE public_visit_schedules SET status = 'published', active = 1,
        token_hash = ?, link_ciphertext = ?, updated_at = ? WHERE id = ?`)
        .run(tokenHash(token), linkCiphertext, new Date().toISOString(), scheduleId);
      json(response, 200, { url: publicLink(`/visit-schedule/${token}`) });
      return;
    }
  }

  const scheduleItemMatch = pathname.match(/^\/api\/visit-schedules\/([a-f0-9]{32})$/);
  if (scheduleItemMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!canManageData(user)) { json(response, 403, { error: 'إدارة جداول الزيارات متاحة للمدير والمحرر.' }); return; }
    const scheduleId = scheduleItemMatch[1];
    if (!database.prepare('SELECT id FROM public_visit_schedules WHERE id = ?').get(scheduleId)) {
      json(response, 404, { error: 'جدول الزيارات غير موجود.' }); return;
    }
    if (method === 'DELETE') {
      database.prepare('DELETE FROM public_visit_schedules WHERE id = ?').run(scheduleId);
      json(response, 200, { ok: true });
      return;
    }
    const body = await readJson(request);
    const updates = [];
    const values = [];
    if (body.title !== undefined) {
      const title = String(body.title || '').trim();
      if (!title || title.length > 150) { json(response, 400, { error: 'عنوان الجدول مطلوب وبحد أقصى 150 حرفًا.' }); return; }
      updates.push('title = ?'); values.push(title);
    }
    if (body.clientNote !== undefined) {
      const clientNote = String(body.clientNote || '').trim();
      if (clientNote.length > 2000) { json(response, 400, { error: 'ملاحظة العميل تتجاوز 2000 حرف.' }); return; }
      updates.push('client_note = ?'); values.push(clientNote);
    }
    for (const [field, column, table, label] of [
      ['clientAccountId', 'client_account_id', 'client_accounts', 'حساب العميل'],
      ['campaignId', 'campaign_id', 'campaigns', 'الحملة']
    ]) {
      if (body[field] === undefined) continue;
      const value = String(body[field] || '').trim() || null;
      if (value && !database.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(value)) {
        json(response, 400, { error: `${label} المحدد غير موجود.` }); return;
      }
      updates.push(`${column} = ?`); values.push(value);
    }
    if (body.active !== undefined) {
      const active = asBoolean(body.active, null);
      if (active === null) { json(response, 400, { error: 'حالة الرابط غير صالحة.' }); return; }
      updates.push('active = ?'); values.push(Number(active));
    }
    if (body.clientLatitude !== undefined || body.clientLongitude !== undefined) {
      if (!visitQrSchemaReady) {
        json(response, 503, { error: 'فعّل ترحيل QR قبل حفظ موقع العميل.' }); return;
      }
      const rawLatitude = String(body.clientLatitude ?? '').trim();
      const rawLongitude = String(body.clientLongitude ?? '').trim();
      if (Boolean(rawLatitude) !== Boolean(rawLongitude)) {
        json(response, 400, { error: 'أدخل إحداثيي العميل معًا أو اتركهما فارغين.' }); return;
      }
      const latitude = rawLatitude ? Number(rawLatitude) : null;
      const longitude = rawLongitude ? Number(rawLongitude) : null;
      if ((latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90))
        || (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
        json(response, 400, { error: 'إحداثيات موقع العميل غير صالحة.' }); return;
      }
      updates.push('client_latitude = ?'); values.push(latitude);
      updates.push('client_longitude = ?'); values.push(longitude);
    }
    if (!updates.length) { json(response, 400, { error: 'لا توجد تغييرات صالحة.' }); return; }
    updates.push('updated_at = ?'); values.push(new Date().toISOString());
    database.prepare(`UPDATE public_visit_schedules SET ${updates.join(', ')} WHERE id = ?`).run(...values, scheduleId);
    json(response, 200, { ok: true });
    return;
  }

  const presentationsMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/presentations(?:\/([a-f0-9]{32})(?:\/(reissue|link))?)?$/);
  if (presentationsMatch) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إدارة عروض مواعيد العميل متاحة للمدير والمحرر فقط.' }); return; }
    const [, campaignId, presentationId, action] = presentationsMatch;
    const campaign = database.prepare(`SELECT id, campaign_name AS campaignName,
      company_name AS companyName, execution_mode AS executionMode FROM campaigns WHERE id = ?`).get(campaignId);
    if (!campaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    if (!['visit', 'delivery', 'mix'].includes(campaign.executionMode)) { json(response, 409, { error: 'عرض العميل متاح لحملات الزيارة أو التوصيل أو الميكس فقط.' }); return; }
    if (!presentationId && method === 'GET') {
      const rows = database.prepare(`SELECT p.id, p.active,
          p.fields_json AS fieldsJson, p.created_at AS createdAt, p.updated_at AS updatedAt,
          p.brand_id AS brandId, p.brand_snapshot_json AS brandSnapshotJson,
          p.presentation_mode AS presentationMode, p.header_title AS headerTitle,
          p.header_tagline AS headerTagline, p.package_visits_count AS packageVisitsCount,
          p.client_name AS savedClientName, p.client_company AS savedClientCompany,
          p.link_ciphertext AS linkCiphertext, p.link_status AS linkStatus,
          EXISTS(SELECT 1 FROM campaign_presentation_client_logos logo
            WHERE logo.presentation_id = p.id) AS hasClientLogo,
          c.company_name AS campaignCompany
        FROM campaign_presentations p
        JOIN campaigns c ON c.id = p.campaign_id
        WHERE p.campaign_id = ? ORDER BY p.created_at DESC`).all(campaignId);
      json(response, 200, { presentations: rows.map((row) => ({ id: row.id,
        clientName: row.savedClientName || row.campaignCompany,
        clientCompany: row.savedClientCompany || row.campaignCompany,
        active: Boolean(row.active), linkStatus: row.linkStatus || '',
        brandId: row.brandId, brand: getBrandSnapshot(row),
        presentationMode: row.presentationMode, headerTitle: row.headerTitle,
        headerTagline: row.headerTagline, packageVisitsCount: row.packageVisitsCount,
        hasClientLogo: Boolean(row.hasClientLogo),
        linkNeedsReissue: !row.linkCiphertext,
        fields: JSON.parse(row.fieldsJson || '[]'), createdAt: row.createdAt, updatedAt: row.updatedAt,
        displayOptions: presentationDisplayOptions(row.id),
        companyWorkVideoIds: database.prepare('SELECT video_id AS id FROM campaign_presentation_work_videos WHERE presentation_id = ? ORDER BY position')
          .all(row.id).map((item) => item.id),
        videoReferences: presentationVideos(row.id).map((video) => ({ id: video.id, videoId: video.videoId, title: video.title, url: video.url })),
        influencerIds: database.prepare('SELECT influencer_id AS id FROM campaign_presentation_targets WHERE presentation_id = ? ORDER BY position').all(row.id).map((item) => item.id),
        influencerCount: Number(database.prepare('SELECT COUNT(*) AS count FROM campaign_presentation_targets WHERE presentation_id = ?').get(row.id).count) })) });
      return;
    }
    if (!presentationId && method === 'POST') {
      const body = await readJson(request);
      const brandId = String(body.brandId || '');
      const offerType = String(body.offerType || 'prospective');
      if (!['prospective', 'visits', 'delivery'].includes(offerType)) {
        json(response, 400, { error: 'نوع عرض العملاء غير صالح.' }); return;
      }
      const brand = getBrandSettings(brandId);
      if (!brand) { json(response, 400, { error: 'اختر هوية تجارية صالحة قبل إنشاء العرض.' }); return; }
      let settings;
      let clientLogo;
      try {
        settings = validatePresentationSettings(body);
        clientLogo = body.clientLogo === undefined ? undefined : validateClientLogo(body.clientLogo);
      } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      if (settings.mode === 'selecting' && body.packageVisitsCount !== undefined && body.packageVisitsCount !== null && body.packageVisitsCount !== '') {
        json(response, 400, { error: 'مؤشر الباقة متاح في وضع الزيارات فقط.' }); return;
      }
      const clientName = String(body.clientName || campaign.companyName).trim();
      const clientCompany = String(body.clientCompany || body.companyName || campaign.companyName).trim();
      if (!clientName || clientName.length > 100 || !clientCompany || clientCompany.length > 150) {
        json(response, 400, { error: 'اسم العميل والشركة مطلوبان ضمن الحدود المسموحة.' }); return;
      }
      const influencerIds = Array.isArray(body.influencerIds) ? [...new Set(body.influencerIds.filter((id) => typeof id === 'string'))] : [];
      const details = body.details && typeof body.details === 'object' ? body.details : {};
      if (!influencerIds.length || influencerIds.length > 500) { json(response, 400, { error: 'اختر من مؤثر واحد إلى 500 مؤثر للعرض.' }); return; }
      const fields = Array.isArray(body.fields) ? [...new Set(body.fields.filter((field) => presentationFieldKeys.has(field)))] : [];
      const requiredVisitField = settings.mode === 'visits'
        && fields.some((field) => ['visitDate', 'visitTime', 'visitCity', 'visitBranch', 'visitAddress'].includes(field));
      const requiredDeliveryField = settings.mode === 'delivery'
        && fields.some((field) => ['recipientName', 'recipientPhone', 'deliveryAddress', 'deliveryMapLink', 'giftDetails'].includes(field));
      if (!fields.includes('name') || (settings.mode === 'visits' && !requiredVisitField)
        || (settings.mode === 'delivery' && !requiredDeliveryField)) {
        json(response, 400, { error: 'يجب عرض اسم المؤثر وموعد زيارة واحد على الأقل.' }); return;
      }
      let videos;
      let displayOptions;
      let companyWorkVideoIds;
      try {
        videos = validatePresentationVideos(body.videoReferences ?? []);
        displayOptions = validatePresentationDisplayOptions(body.displayOptions);
        companyWorkVideoIds = validateCompanyWorkVideoIds(body.companyWorkVideoIds ?? []);
      }
      catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      if (brandId === 'ryfaq' && (videos.length || displayOptions.showCompanyWork || companyWorkVideoIds.length)) {
        json(response, 400, { error: 'مراجع وأعمال فكرتك غير متاحة في عروض رفاق.' }); return;
      }
      const executionType = settings.mode === 'delivery' ? 'delivery' : 'visit';
      const eligibleIds = new Set(database.prepare(`SELECT influencer_id FROM campaign_targets
        WHERE campaign_id = ? AND execution_type = ?`).all(campaignId, executionType).map((row) => row.influencer_id));
      if (settings.mode === 'selecting') {
        eligibleIds.clear();
        database.prepare(`SELECT influencer_id FROM campaign_targets WHERE campaign_id = ?`)
          .all(campaignId).forEach((row) => eligibleIds.add(row.influencer_id));
      }
      if (influencerIds.some((id) => !eligibleIds.has(id))) {
        json(response, 400, { error: `يحتوي الاختيار على مؤثر غير مضاف لمسار ${executionType === 'delivery' ? 'التوصيل' : 'الزيارة'} في هذه الحملة.` });
        return;
      }
      const id = randomBytes(16).toString('hex');
      const token = randomBytes(32).toString('base64url');
      const linkCiphertext = encryptLinkToken(token);
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO campaign_presentations
          (id, campaign_id, token_hash, link_ciphertext, fields_json, active, link_status,
           client_name, client_company, created_by, created_at, updated_at, brand_id, brand_snapshot_json,
           presentation_mode, header_title, header_tagline, package_visits_count)
          VALUES (?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` )
          .run(id, campaignId, tokenHash(token), linkCiphertext, JSON.stringify(fields),
            clientName, clientCompany, user.id, now, now, brandId, JSON.stringify(brand), settings.mode,
            settings.title, settings.tagline, settings.packageVisitsCount);
        const insert = database.prepare(`INSERT INTO campaign_presentation_targets
          (presentation_id, campaign_id, influencer_id, position) VALUES (?, ?, ?, ?)`);
        influencerIds.forEach((influencerId, position) => insert.run(id, campaignId, influencerId, position));
        savePresentationVideos(id, videos);
        savePresentationDisplayOptions(id, displayOptions);
        savePresentationCompanyWorkVideos(id, companyWorkVideoIds);
        savePresentationClientLogo(id, clientLogo, now);
        database.exec('COMMIT');
      } catch (error) { database.exec('ROLLBACK'); throw error; }
      json(response, 201, { id, token, linkStatus: 'active', url: publicLink(`/campaign-presentation/${token}`) });
      return;
    }
    const presentation = presentationId ? database.prepare(`SELECT id, active, link_status AS linkStatus,
        brand_id AS brandId, link_ciphertext AS linkCiphertext
      FROM campaign_presentations WHERE id = ? AND campaign_id = ?`).get(presentationId, campaignId) : null;
    if (presentationId && !presentation) { json(response, 404, { error: 'العرض غير موجود لهذه الكامبين.' }); return; }
    if (action === 'link' && method === 'GET') {
      if (!presentation.linkCiphertext || presentation.linkStatus === 'cancelled') {
        json(response, 409, { error: 'هذا رابط قديم لا يمكن نسخه بعد الترقية. أعد إصدار الرابط صراحةً؛ سيبقى الرابط الحالي صالحًا حتى نجاح الإصدار.' });
        return;
      }
      const token = decryptLinkToken(presentation.linkCiphertext);
      json(response, 200, { url: publicLink(`/campaign-presentation/${token}`), linkStatus: presentation.linkStatus || 'active' });
      return;
    }
    if (action === 'reissue' && method === 'POST') {
      const token = randomBytes(32).toString('base64url');
      const linkCiphertext = encryptLinkToken(token);
      database.prepare(`UPDATE campaign_presentations SET token_hash = ?, link_ciphertext = ?,
        active = 1, link_status = 'active', updated_at = ? WHERE id = ?`)
        .run(tokenHash(token), linkCiphertext, new Date().toISOString(), presentationId);
      json(response, 200, { id: presentationId, token, linkStatus: 'active', url: publicLink(`/campaign-presentation/${token}`) });
      return;
    }
    if (presentationId && method === 'PATCH') {
      const body = await readJson(request);
      if (body.linkStatus !== undefined) {
        const linkStatus = String(body.linkStatus || '');
        if (!['active', 'paused', 'cancelled'].includes(linkStatus)) {
          json(response, 400, { error: 'حالة الرابط غير صالحة.' }); return;
        }
        if (linkStatus === 'active' && (!presentation.linkCiphertext || presentation.linkStatus === 'cancelled')) {
          json(response, 409, { error: 'أصدر رابطًا جديدًا قبل إعادة التفعيل.' }); return;
        }
        if (linkStatus === 'paused' && !presentation.linkCiphertext) {
          json(response, 409, { error: 'لا يوجد رابط لإيقافه مؤقتًا.' }); return;
        }
        const revokedHash = linkStatus === 'cancelled' ? tokenHash(randomBytes(32).toString('base64url')) : null;
        database.prepare(`UPDATE campaign_presentations SET link_status = ?, active = ?,
          token_hash = COALESCE(?, token_hash),
          link_ciphertext = CASE WHEN ? = 'cancelled' THEN NULL ELSE link_ciphertext END,
          updated_at = ? WHERE id = ?`)
          .run(linkStatus, Number(linkStatus === 'active'), revokedHash, linkStatus,
            new Date().toISOString(), presentationId);
        json(response, 200, { id: presentationId, linkStatus, active: linkStatus === 'active' });
        return;
      }
      let videos;
      let displayOptions;
      let companyWorkVideoIds;
      let settings;
      let clientLogo;
      const currentCompanyWorkVideoIds = database.prepare(`SELECT video_id AS id
        FROM campaign_presentation_work_videos WHERE presentation_id = ? ORDER BY position`)
        .all(presentationId).map((row) => row.id);
      const current = database.prepare(`SELECT fields_json AS fieldsJson,
          client_name AS clientName, client_company AS clientCompany,
          link_status AS linkStatus, link_ciphertext AS linkCiphertext,
          presentation_mode AS presentationMode, header_title AS headerTitle,
          header_tagline AS headerTagline, package_visits_count AS packageVisitsCount
        FROM campaign_presentations WHERE id = ?`).get(presentationId);
      try {
        if (body.videoReferences !== undefined) videos = validatePresentationVideos(body.videoReferences);
        if (body.companyWorkVideoIds !== undefined) {
          companyWorkVideoIds = validateCompanyWorkVideoIds(body.companyWorkVideoIds, currentCompanyWorkVideoIds);
        }
        settings = validatePresentationSettings(body, current);
        if (body.clientLogo !== undefined) clientLogo = validateClientLogo(body.clientLogo);
      } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      if (settings.mode === 'selecting' && body.packageVisitsCount !== undefined && body.packageVisitsCount !== null && body.packageVisitsCount !== '') {
        json(response, 400, { error: 'مؤشر الباقة متاح في وضع الزيارات فقط.' }); return;
      }
      if (presentation.brandId === 'ryfaq' && (
        (videos?.length ?? 0) > 0 || (companyWorkVideoIds?.length ?? currentCompanyWorkVideoIds.length) > 0
        || body.displayOptions?.showCompanyWork === true
      )) {
        json(response, 400, { error: 'مراجع وأعمال فكرتك غير متاحة في عروض رفاق.' }); return;
      }
      try {
        displayOptions = validatePresentationDisplayOptions(body.displayOptions, presentationDisplayOptions(presentationId));
      } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      const updateTargets = body.fields !== undefined || body.influencerIds !== undefined
        || body.clientName !== undefined || body.clientCompany !== undefined;
      let fields = JSON.parse(current.fieldsJson || '[]');
      let influencerIds = database.prepare('SELECT influencer_id AS id FROM campaign_presentation_targets WHERE presentation_id = ? ORDER BY position').all(presentationId).map((row) => row.id);
      let nextClientName = current.clientName || '';
      let nextClientCompany = current.clientCompany || '';
      if (body.clientName !== undefined) {
        nextClientName = String(body.clientName || '').trim();
        if (!nextClientName || nextClientName.length > 100) {
          json(response, 400, { error: 'اسم العميل مطلوب وبحد أقصى 100 حرف.' }); return;
        }
      }
      if (body.clientCompany !== undefined) {
        nextClientCompany = String(body.clientCompany || '').trim();
        if (!nextClientCompany || nextClientCompany.length > 150) {
          json(response, 400, { error: 'اسم الشركة مطلوب وبحد أقصى 150 حرفًا.' }); return;
        }
      }
      if (updateTargets) {
        fields = body.fields === undefined ? fields : [...new Set((Array.isArray(body.fields) ? body.fields : []).filter((field) => presentationFieldKeys.has(field)))];
        influencerIds = body.influencerIds === undefined
          ? database.prepare('SELECT influencer_id AS id FROM campaign_presentation_targets WHERE presentation_id = ? ORDER BY position').all(presentationId).map((row) => row.id)
          : [...new Set((Array.isArray(body.influencerIds) ? body.influencerIds : []).filter((id) => typeof id === 'string'))];
        const requiredFields = settings.mode === 'visits'
          ? ['visitDate', 'visitTime', 'visitCity', 'visitBranch', 'visitAddress']
          : settings.mode === 'delivery'
            ? ['recipientName', 'recipientPhone', 'deliveryAddress', 'deliveryMapLink', 'giftDetails'] : [];
        const requiredFieldSelected = !requiredFields.length || fields.some((field) => requiredFields.includes(field));
        const executionType = settings.mode === 'delivery' ? 'delivery' : 'visit';
        const eligibleIds = new Set(database.prepare(`SELECT influencer_id FROM campaign_targets
          WHERE campaign_id = ?${settings.mode === 'selecting' ? '' : ' AND execution_type = ?'}`)
          .all(...(settings.mode === 'selecting' ? [campaignId] : [campaignId, executionType]))
          .map((row) => row.influencer_id));
        if (!fields.includes('name') || !requiredFieldSelected || !influencerIds.length || influencerIds.length > 500
          || influencerIds.some((id) => !eligibleIds.has(id))) {
          json(response, 400, { error: 'اختيارات العرض غير صالحة.' }); return;
        }
      }
      const nextActive = body.active === undefined ? null : body.active ? 1 : 0;
      if (nextActive !== null && current.linkStatus === 'cancelled') {
        json(response, 409, { error: 'الرابط ملغي؛ أعد إصداره قبل تغيير حالته.' }); return;
      }
      if (nextActive === 1 && !current.linkCiphertext) {
        json(response, 409, { error: 'أصدر رابطًا جديدًا قبل إعادة التفعيل.' }); return;
      }
      const nextLinkStatus = nextActive === null || !current.linkCiphertext
        ? null : nextActive ? 'active' : 'paused';
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`UPDATE campaign_presentations SET active = COALESCE(?, active),
          link_status = COALESCE(?, link_status), client_name = ?, client_company = ?,
          fields_json = ?, presentation_mode = ?, header_title = ?,
          header_tagline = ?, package_visits_count = ?, updated_at = ? WHERE id = ?`)
          .run(nextActive, nextLinkStatus,
            nextClientName, nextClientCompany,
            JSON.stringify(fields), settings.mode, settings.title, settings.tagline,
            settings.packageVisitsCount, now, presentationId);
        if (updateTargets) {
          database.prepare('DELETE FROM campaign_presentation_targets WHERE presentation_id = ?').run(presentationId);
          const insert = database.prepare('INSERT INTO campaign_presentation_targets (presentation_id, campaign_id, influencer_id, position) VALUES (?, ?, ?, ?)');
          influencerIds.forEach((influencerId, position) => insert.run(presentationId, campaignId, influencerId, position));
        }
        if (videos) savePresentationVideos(presentationId, videos);
        savePresentationDisplayOptions(presentationId, displayOptions);
        if (companyWorkVideoIds !== undefined) savePresentationCompanyWorkVideos(presentationId, companyWorkVideoIds);
        savePresentationClientLogo(presentationId, clientLogo, now);
        database.exec('COMMIT');
      } catch (error) { database.exec('ROLLBACK'); throw error; }
      const updatedLink = database.prepare('SELECT active, link_status AS linkStatus FROM campaign_presentations WHERE id = ?').get(presentationId);
      json(response, 200, { id: presentationId, active: Boolean(updatedLink.active), linkStatus: updatedLink.linkStatus || '' });
      return;
    }
    if (presentationId && method === 'DELETE') {
      if (!canManageData(user)) { json(response, 403, { error: 'حذف عروض العملاء متاح للمدير والمحرر.' }); return; }
      database.exec('BEGIN IMMEDIATE');
      try {
        const deleted = database.prepare('DELETE FROM campaign_presentations WHERE id = ? AND campaign_id = ?')
          .run(presentationId, campaignId);
        if (deleted.changes !== 1) throw Object.assign(new Error('العرض لم يعد موجودًا؛ حدّث القائمة وحاول مجددًا.'), { status: 404 });
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      json(response, 200, { ok: true, id: presentationId });
      return;
    }
    json(response, 405, { error: 'العملية غير مدعومة.' });
    return;
  }

  if (pathname === '/api/campaigns' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بإضافة الحملات.' }); return; }
    const body = await readJson(request);
    let details;
    let targets;
    try {
      details = validateCampaignDetails(body);
      targets = normalizeCampaignTargets(body, details.campaignType, details.startDate, details.endDate);
    } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    const found = getInfluencersByIds(targets.map((target) => target.id));
    if (found.missingIds.length) { json(response, 400, { error: 'بعض المؤثرين المحددين لم يعودوا موجودين.' }); return; }
    const id = randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare(`INSERT INTO campaigns
        (id, campaign_name, company_name, campaign_type, execution_mode, qr_enabled,
         service_type, start_date, end_date, agreed_visits, weekly_visit_target,
         field_visibility, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, details.campaignName, details.companyName, details.storedCampaignType,
          details.campaignType, Number(details.qrEnabled), details.serviceType,
          details.startDate, details.endDate, details.agreedVisits, details.weeklyVisitTarget,
          JSON.stringify(details.fieldVisibility), now, now);
      const insertSchedule = database.prepare('INSERT INTO campaign_schedule (id, campaign_id, scheduled_at, position) VALUES (?, ?, ?, ?)');
      details.schedules.forEach((scheduledAt, position) => insertSchedule.run(randomBytes(16).toString('hex'), id, scheduledAt, position));
      const insertTarget = database.prepare(`INSERT INTO campaign_targets
        (campaign_id, influencer_id, position, execution_type, visit_date, visit_time, visit_city, visit_branch,
         visit_address, visit_status, visit_notes, coverage_notes, delivery_recipient_name,
         delivery_recipient_phone, delivery_courier_contact, delivery_city, delivery_district,
         delivery_address, delivery_map_link, delivery_order_details, delivery_notes,
         gift_details,
         visit_location, shipping_status, shipping_carrier, tracking_number, delivery_date,
         coverage_status, checkin_token)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      targets.forEach((target, position) => {
        insertTarget.run(
          id, target.id, position, target.executionType, target.visitDate, target.visitTime, target.visitCity,
          target.visitBranch, target.visitAddress, target.visitStatus, target.visitNotes,
          target.coverageNotes, target.recipientName, target.recipientPhone, target.courierContact,
          target.deliveryCity, target.deliveryDistrict, target.deliveryAddress, target.deliveryMapLink,
          target.orderDetails, target.deliveryNotes, target.giftDetails, target.visitLocation, target.shippingStatus,
          target.shippingCarrier, target.trackingNumber, target.deliveryDate, target.coverageStatus,
          randomBytes(24).toString('base64url')
        );
        if (target.executionType === 'visit' && target.visitStatus !== 'pending_confirmation') {
          if (target.visitStatus === 'completed') {
            database.prepare(`UPDATE campaign_targets SET visited_at = ? WHERE campaign_id = ? AND influencer_id = ?`)
              .run(now, id, target.id);
          }
          recordCampaignVisitStatusChange({
            campaignId: id, influencerId: target.id, oldStatus: null, newStatus: target.visitStatus,
            source: 'manual', actor: user, createdAt: now, reason: target.visitStatusReason
          });
        }
      });
      upsertCampaignCollaborations({
        id, campaignName: details.campaignName, clientName: details.companyName
      }, targets, now);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      if (error.status) { json(response, error.status, { error: error.message }); return; }
      throw error;
    }
    json(response, 201, { campaign: campaignSummaries().find((campaign) => campaign.id === id) });
    return;
  }

  const campaignMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})$/);
  if (campaignMatch && method === 'PATCH') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بتعديل الحملات.' }); return; }
    const id = campaignMatch[1];
    const existingCampaign = database.prepare('SELECT id, active, field_visibility, qr_enabled FROM campaigns WHERE id = ?').get(id);
    if (!existingCampaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    const body = await readJson(request);
    if (body.active !== undefined && typeof body.active !== 'boolean') {
      json(response, 400, { error: 'حالة الحملة غير صالحة.' }); return;
    }
    if (Object.keys(body).length === 1 && Object.hasOwn(body, 'active')) {
      database.prepare('UPDATE campaigns SET active = ?, updated_at = ? WHERE id = ?')
        .run(Number(body.active), new Date().toISOString(), id);
      json(response, 200, { campaign: campaignSummaries().find((campaign) => campaign.id === id) });
      return;
    }
    let details;
    let targets;
    try {
      const savedVisibility = (() => { try { return JSON.parse(existingCampaign.field_visibility || '{}'); } catch { return {}; } })();
      details = validateCampaignDetails({
        ...body,
        qrEnabled: body.qrEnabled ?? Boolean(existingCampaign.qr_enabled),
        fieldVisibility: body.fieldVisibility ?? savedVisibility
      });
      targets = normalizeCampaignTargets(body, details.campaignType, details.startDate, details.endDate);
    } catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    const found = getInfluencersByIds(targets.map((target) => target.id));
    if (found.missingIds.length) { json(response, 400, { error: 'بعض المؤثرين المحددين لم يعودوا موجودين.' }); return; }
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare(`UPDATE campaigns SET campaign_name = ?, company_name = ?, campaign_type = ?,
        execution_mode = ?, qr_enabled = ?, service_type = ?, start_date = ?, end_date = ?, active = ?,
        agreed_visits = ?, weekly_visit_target = ?, field_visibility = ?, updated_at = ? WHERE id = ?`)
        .run(details.campaignName, details.companyName, details.storedCampaignType, details.campaignType,
          Number(details.qrEnabled), details.serviceType, details.startDate, details.endDate,
          Number(body.active === undefined ? Boolean(existingCampaign.active) : body.active),
          details.agreedVisits, details.weeklyVisitTarget,
          JSON.stringify(details.fieldVisibility), new Date().toISOString(), id);
      if (details.schedules.length) {
        if (details.schedules.length > 100 || details.schedules.includes(null)) throw Object.assign(new Error('المواعيد القديمة تحتوي قيمة غير صالحة.'), { status: 400 });
        database.prepare('DELETE FROM campaign_schedule WHERE campaign_id = ?').run(id);
        const insertSchedule = database.prepare('INSERT INTO campaign_schedule (id, campaign_id, scheduled_at, position) VALUES (?, ?, ?, ?)');
        details.schedules.forEach((scheduledAt, position) => insertSchedule.run(randomBytes(16).toString('hex'), id, scheduledAt, position));
      }
      const targetIdSet = new Set(targets.map((target) => target.id));
      const deleteTarget = database.prepare('DELETE FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?');
      for (const row of database.prepare('SELECT influencer_id FROM campaign_targets WHERE campaign_id = ?').all(id)) {
        if (!targetIdSet.has(row.influencer_id)) {
          if (collaborationSchemaReady) {
            const removedAt = new Date().toISOString();
            database.prepare(`UPDATE influencer_collaborations SET status = 'removed', removed_at = ?, updated_at = ?
              WHERE campaign_id = ? AND influencer_id = ? AND campaign_deleted_at IS NULL`)
              .run(removedAt, removedAt, id, row.influencer_id);
          }
          deleteTarget.run(id, row.influencer_id);
        }
      }
      const upsertTarget = database.prepare(`INSERT INTO campaign_targets
        (campaign_id, influencer_id, position, execution_type, visit_date, visit_time, visit_city, visit_branch,
         visit_address, visit_status, visit_notes, coverage_notes, delivery_recipient_name,
         delivery_recipient_phone, delivery_courier_contact, delivery_city, delivery_district,
         delivery_address, delivery_map_link, delivery_order_details, delivery_notes,
         gift_details,
         visit_location, shipping_status, shipping_carrier, tracking_number, delivery_date,
         coverage_status, checkin_token)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(campaign_id, influencer_id) DO UPDATE SET
          position = excluded.position, execution_type = excluded.execution_type,
          visit_date = excluded.visit_date,
          visit_time = excluded.visit_time, visit_city = excluded.visit_city,
          visit_branch = excluded.visit_branch, visit_address = excluded.visit_address,
          visit_status = excluded.visit_status, visit_notes = excluded.visit_notes,
          coverage_notes = excluded.coverage_notes,
          delivery_recipient_name = excluded.delivery_recipient_name,
          delivery_recipient_phone = excluded.delivery_recipient_phone,
          delivery_courier_contact = excluded.delivery_courier_contact,
          delivery_city = excluded.delivery_city, delivery_district = excluded.delivery_district,
          delivery_address = excluded.delivery_address, delivery_map_link = excluded.delivery_map_link,
          delivery_order_details = excluded.delivery_order_details, delivery_notes = excluded.delivery_notes,
          gift_details = excluded.gift_details,
          visit_location = excluded.visit_location,
          shipping_status = excluded.shipping_status, shipping_carrier = excluded.shipping_carrier,
          tracking_number = excluded.tracking_number, delivery_date = excluded.delivery_date,
          coverage_status = excluded.coverage_status`);
      targets.forEach((target, position) => {
        const current = database.prepare(`SELECT checkin_token, visit_status AS visitStatus
          FROM campaign_targets WHERE campaign_id = ? AND influencer_id = ?`).get(id, target.id);
        upsertTarget.run(
          id, target.id, position, target.executionType, target.visitDate, target.visitTime, target.visitCity,
          target.visitBranch, target.visitAddress, target.visitStatus, target.visitNotes,
          target.coverageNotes, target.recipientName, target.recipientPhone, target.courierContact,
          target.deliveryCity, target.deliveryDistrict, target.deliveryAddress, target.deliveryMapLink,
          target.orderDetails, target.deliveryNotes, target.giftDetails, target.visitLocation,
          target.shippingStatus, target.shippingCarrier, target.trackingNumber, target.deliveryDate,
          target.coverageStatus, current?.checkin_token || randomBytes(24).toString('base64url')
        );
        if (target.executionType === 'visit' && current?.visitStatus !== target.visitStatus) {
          const changedAt = new Date().toISOString();
          if (target.visitStatus === 'completed') {
            database.prepare(`UPDATE campaign_targets SET visited_at = COALESCE(visited_at, ?)
              WHERE campaign_id = ? AND influencer_id = ?`).run(changedAt, id, target.id);
          } else if (current?.visitStatus === 'completed') {
            database.prepare(`UPDATE campaign_targets SET visited_at = NULL
              WHERE campaign_id = ? AND influencer_id = ?`).run(id, target.id);
          }
          recordCampaignVisitStatusChange({
            campaignId: id, influencerId: target.id, oldStatus: current?.visitStatus || null,
            newStatus: target.visitStatus, source: 'manual', actor: user, createdAt: changedAt,
            reason: target.visitStatusReason
          });
        }
      });
      upsertCampaignCollaborations({
        id, campaignName: details.campaignName, clientName: details.companyName
      }, targets, new Date().toISOString());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      if (error.status) { json(response, error.status, { error: error.message }); return; }
      throw error;
    }
    json(response, 200, { campaign: campaignSummaries().find((campaign) => campaign.id === id) });
    return;
  }

  const campaignVisitHistoryMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/targets\/([a-f0-9]{32})\/visit-history$/);
  if (campaignVisitHistoryMatch && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'سجل الزيارات متاح للمدير والمحرر.' }); return; }
    const [, campaignId, influencerId] = campaignVisitHistoryMatch;
    const target = database.prepare(`SELECT 1 FROM campaign_targets
      WHERE campaign_id = ? AND influencer_id = ? AND execution_type = 'visit'`).get(campaignId, influencerId);
    if (!target) { json(response, 404, { error: 'الزيارة غير موجودة.' }); return; }
    const history = database.prepare(`SELECT old_status AS oldStatus, new_status AS newStatus,
      source, actor_username AS actorUsername, reason, created_at AS createdAt
      FROM campaign_visit_status_history WHERE campaign_id = ? AND influencer_id = ?
      ORDER BY created_at DESC, id DESC`).all(campaignId, influencerId);
    json(response, 200, { history });
    return;
  }

  const campaignTargetMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/targets\/([a-f0-9]{32})$/);
  if (campaignTargetMatch && method === 'PATCH') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'تعديل حالة مؤثر في الحملة متاح للمدير والمحرر.' }); return; }
    const [, campaignId, influencerId] = campaignTargetMatch;
    const body = await readJson(request);
    const updates = [];
    const values = [];
    const campaign = database.prepare(`SELECT c.campaign_type, c.execution_mode, c.start_date, c.end_date,
        ct.execution_type AS executionType, ct.visit_status AS visitStatus,
        ct.visit_date AS visitDate, ct.visit_time AS visitTime
      FROM campaigns c JOIN campaign_targets ct ON ct.campaign_id = c.id
      WHERE c.id = ? AND ct.influencer_id = ?`).get(campaignId, influencerId);
    if (!campaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    if (body.contactStatus !== undefined) {
      if (!['not_contacted', 'contacted', 'responded'].includes(body.contactStatus)) { json(response, 400, { error: 'حالة التواصل غير صالحة.' }); return; }
      updates.push('contact_status = ?'); values.push(body.contactStatus);
    }
    if (body.participationStatus !== undefined) {
      if (!['pending', 'confirmed', 'declined'].includes(body.participationStatus)) { json(response, 400, { error: 'حالة المشاركة غير صالحة.' }); return; }
      updates.push('participation_status = ?'); values.push(body.participationStatus);
    }
    for (const [key, column, maximum] of [['campaignPrice', 'campaign_price', 80], ['operationsNotes', 'operations_notes', 2000]]) {
      if (body[key] === undefined) continue;
      const value = String(body[key] || '').trim();
      if (value.length > maximum) { json(response, 400, { error: `قيمة ${key} أطول من الحد المسموح.` }); return; }
      updates.push(`${column} = ?`); values.push(value);
    }
    if (body.afterConfirmation !== undefined) {
      const value = String(body.afterConfirmation || '');
      if (value.length > 20000) { json(response, 400, { error: 'تعليمات ما بعد التأكيد تتجاوز 20000 حرف.' }); return; }
      updates.push('after_confirmation = ?'); values.push(value);
    }
    if (body.coverageStatus !== undefined) {
      if (!['pending', 'completed', 'not_completed'].includes(body.coverageStatus)) { json(response, 400, { error: 'حالة التغطية غير صالحة.' }); return; }
      updates.push('coverage_status = ?'); values.push(body.coverageStatus);
    }
    if (body.shippingStatus !== undefined) {
      if (campaign.executionType !== 'delivery' || !shippingStatuses.has(body.shippingStatus)) { json(response, 400, { error: 'حالة الشحن غير صالحة.' }); return; }
      updates.push('shipping_status = ?'); values.push(body.shippingStatus);
    }
    const typeScopedTargetFields = campaign.executionType === 'visit'
      ? [
        ['visitCity', 'visit_city', 100], ['visitBranch', 'visit_branch', 150],
        ['visitAddress', 'visit_address', 500], ['visitNotes', 'visit_notes', 2000],
        ['coverageNotes', 'coverage_notes', 2000]
      ]
      : [
        ['recipientName', 'delivery_recipient_name', 150], ['recipientPhone', 'delivery_recipient_phone', 40],
        ['courierContact', 'delivery_courier_contact', 150], ['deliveryCity', 'delivery_city', 100],
        ['deliveryDistrict', 'delivery_district', 120], ['deliveryAddress', 'delivery_address', 500],
        ['deliveryMapLink', 'delivery_map_link', 1000], ['orderDetails', 'delivery_order_details', 2000],
        ['deliveryNotes', 'delivery_notes', 2000], ['giftDetails', 'gift_details', 2000]
      ];
    for (const [key, column, maxLength] of typeScopedTargetFields) {
      if (body[key] === undefined) continue;
      const value = String(body[key] || '').trim();
      if (value.length > maxLength) { json(response, 400, { error: `قيمة ${key} تتجاوز الحد المسموح.` }); return; }
      if (key === 'recipientName' && value && value.split(/\s+/).filter(Boolean).length < 2) {
        json(response, 400, { error: 'اسم المستلم يجب أن يتكون من اسمين على الأقل.' }); return;
      }
      if (key === 'recipientPhone' && value && normalizePhoneDigits(value).length < 7) {
        json(response, 400, { error: 'رقم جوال المستلم غير صالح.' }); return;
      }
      if (key === 'deliveryMapLink' && value) {
        let mapUrl;
        try { mapUrl = new URL(value); } catch {}
        if (!mapUrl || !['http:', 'https:'].includes(mapUrl.protocol)) {
          json(response, 400, { error: 'رابط الموقع يجب أن يبدأ بـ HTTPS أو HTTP.' }); return;
        }
      }
      updates.push(`${column} = ?`); values.push(value || null);
    }
    if (body.visitStatus !== undefined) {
      if (campaign.executionType !== 'visit' || !visitStatuses.has(body.visitStatus)) {
        json(response, 400, { error: 'حالة الزيارة غير صالحة.' }); return;
      }
      updates.push('visit_status = ?'); values.push(body.visitStatus);
    }
    const visitStatusReason = String(body.visitStatusReason || '').trim();
    if (visitStatusReason.length > 500) { json(response, 400, { error: 'سبب تعديل الحالة أطول من الحد المسموح.' }); return; }
    if (body.visitDate !== undefined) {
      const visitDate = String(body.visitDate || '');
      const visitTimestamp = Date.parse(`${visitDate}T00:00:00Z`);
      const validVisitDate = /^\d{4}-\d{2}-\d{2}$/.test(visitDate) && Number.isFinite(visitTimestamp) && new Date(visitTimestamp).toISOString().slice(0, 10) === visitDate;
      if (campaign.executionType === 'visit' && visitDate
        && (!validVisitDate || (campaign.start_date && visitDate < campaign.start_date)
          || (campaign.end_date && visitDate > campaign.end_date))) {
        json(response, 400, { error: 'تاريخ الزيارة يجب أن يكون داخل فترة الحملة.' }); return;
      }
      if (campaign.executionType !== 'visit') { json(response, 400, { error: 'تاريخ الزيارة غير متاح لحملة التوصيل.' }); return; }
      updates.push('visit_date = ?'); values.push(visitDate || null);
      if (!visitDate && body.visitTime === undefined) updates.push('visit_time = NULL');
    }
    if (body.visitTime !== undefined) {
      const visitTime = String(body.visitTime || '').trim();
      if (campaign.executionType !== 'visit' || (visitTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(visitTime))) {
        json(response, 400, { error: 'وقت الزيارة غير صالح.' }); return;
      }
      const effectiveVisitDate = body.visitDate !== undefined
        ? String(body.visitDate || '').trim() : String(campaign.visitDate || '').trim();
      if (visitTime && !effectiveVisitDate) {
        json(response, 400, { error: 'حدد تاريخ الزيارة قبل إدخال وقتها.' }); return;
      }
      updates.push('visit_time = ?'); values.push(visitTime || null);
    }
    if (body.visitLocation !== undefined) {
      const visitLocation = String(body.visitLocation || '').trim();
      if (campaign.executionType !== 'visit' || visitLocation.length > 250) { json(response, 400, { error: 'موقع الزيارة غير صالح.' }); return; }
      updates.push('visit_location = ?'); values.push(visitLocation || null);
    }
    for (const [key, column, maxLength] of [
      ['shippingCarrier', 'shipping_carrier', 100],
      ['trackingNumber', 'tracking_number', 150]
    ]) {
      if (body[key] === undefined) continue;
      const value = String(body[key] || '').trim();
      if (campaign.executionType !== 'delivery' || value.length > maxLength) { json(response, 400, { error: 'تفاصيل الشحن غير صالحة.' }); return; }
      updates.push(`${column} = ?`); values.push(value || null);
    }
    if (body.deliveryDate !== undefined) {
      const deliveryDate = String(body.deliveryDate || '').trim();
      const deliveryTimestamp = Date.parse(`${deliveryDate}T00:00:00Z`);
      if (campaign.executionType !== 'delivery' || (deliveryDate && (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate) || !Number.isFinite(deliveryTimestamp) || new Date(deliveryTimestamp).toISOString().slice(0, 10) !== deliveryDate))) {
        json(response, 400, { error: 'تاريخ التوصيل غير صالح.' }); return;
      }
      updates.push('delivery_date = ?'); values.push(deliveryDate || null);
    }
    if (!updates.length) { json(response, 400, { error: 'لم يتم تحديد حالة أو موعد لتحديثه.' }); return; }
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = database.prepare(`UPDATE campaign_targets SET ${updates.join(', ')} WHERE campaign_id = ? AND influencer_id = ?`)
        .run(...values, campaignId, influencerId);
      if (!result.changes) {
        database.exec('ROLLBACK');
        json(response, 404, { error: 'المؤثر غير موجود في هذه الحملة.' }); return;
      }
      if (body.visitStatus !== undefined && body.visitStatus !== campaign.visitStatus) {
        if (body.visitStatus === 'completed') {
          database.prepare(`UPDATE campaign_targets SET visited_at = COALESCE(visited_at, ?)
            WHERE campaign_id = ? AND influencer_id = ?`).run(new Date().toISOString(), campaignId, influencerId);
        } else if (campaign.visitStatus === 'completed') {
          database.prepare(`UPDATE campaign_targets SET visited_at = NULL
            WHERE campaign_id = ? AND influencer_id = ?`).run(campaignId, influencerId);
        }
        recordCampaignVisitStatusChange({
          campaignId, influencerId, oldStatus: campaign.visitStatus, newStatus: body.visitStatus,
          source: 'manual', actor: user, createdAt: new Date().toISOString(), reason: visitStatusReason
        });
      }
      updateCampaignCollaborationStatus(campaignId, influencerId, new Date().toISOString());
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { target: campaignSummaries().find((campaign) => campaign.id === campaignId).targets.find((target) => target.id === influencerId) });
    return;
  }

  if (campaignMatch && method === 'DELETE') {
    if (!canManageData(user)) { json(response, 403, { error: 'حذف الحملات متاح للمدير والمحرر.' }); return; }
    const campaignId = campaignMatch[1];
    const campaign = database.prepare(`SELECT campaign_name AS campaignName, company_name AS clientName
      FROM campaigns WHERE id = ?`).get(campaignId);
    if (!campaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    const deletedAt = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    let result;
    try {
      if (collaborationSchemaReady) {
        database.prepare(`UPDATE influencer_collaborations SET campaign_name = ?, client_name = ?,
          campaign_deleted_at = ?, updated_at = ? WHERE campaign_id = ?`)
          .run(campaign.campaignName, campaign.clientName, deletedAt, deletedAt, campaignId);
      }
      result = database.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    if (!result.changes) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    json(response, 200, { ok: true });
    return;
  }

  const campaignQrExportMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/targets\/([a-f0-9]{32})\/qr-export$/);
  if (campaignQrExportMatch && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const [, campaignId, influencerId] = campaignQrExportMatch;
    const target = database.prepare(`SELECT ct.checkin_token AS checkinToken
      FROM campaign_targets ct JOIN campaigns c ON c.id = ct.campaign_id
      WHERE ct.campaign_id = ? AND ct.influencer_id = ? AND c.qr_enabled = 1
        AND ct.execution_type = 'visit'`).get(campaignId, influencerId);
    if (!target) { json(response, 404, { error: 'رمز QR غير متاح لهذا المؤثر.' }); return; }
    json(response, 200, { checkinPath: publicLink(`/campaign-checkin/${target.checkinToken}`) });
    return;
  }

  const campaignExportMatch = pathname.match(/^\/api\/campaigns\/([a-f0-9]{32})\/export$/);
  if (campaignExportMatch && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const campaign = database.prepare(`SELECT campaign_name AS campaignName, company_name AS companyName,
      service_type AS serviceType, campaign_type AS campaignType, start_date AS startDate, end_date AS endDate
      FROM campaigns WHERE id = ?`).get(campaignExportMatch[1]);
    if (!campaign) { json(response, 404, { error: 'الكامبين غير موجود.' }); return; }
    const rows = database.prepare(`SELECT
      json_extract(i.record_json, '$.Name') AS name,
      json_extract(i.record_json, '$.Main_Username') AS username,
      json_extract(i.record_json, '$.Influencer Status') AS influencerStatus,
      json_extract(i.record_json, '$.Price') AS price,
      json_extract(i.record_json, '$.Note') AS note,
      ct.visit_date AS visitDate, ct.shipping_status AS shippingStatus,
      ct.visit_time AS visitTime, ct.visit_location AS visitLocation,
      ct.shipping_carrier AS shippingCarrier, ct.tracking_number AS trackingNumber,
      ct.delivery_date AS deliveryDate,
      ct.coverage_status AS coverageStatus, ct.visited_at AS visitedAt
      FROM campaign_targets ct JOIN influencers i ON i.id = ct.influencer_id
      WHERE ct.campaign_id = ? ORDER BY ct.position`).all(campaignExportMatch[1]);
    json(response, 200, { ...campaign, rows });
    return;
  }

  const influencerQrMatch = pathname.match(/^\/api\/influencers\/([a-f0-9]{32})\/(checkin-link|qr\.svg|qr\.png|qr\/reissue)$/);
  if (influencerQrMatch) {
    if (!requireRole(user, ['admin'])) {
      json(response, 403, { error: 'تنزيل وإدارة رمز المؤثر متاح للمدير فقط.' });
      return;
    }
    if (!influencerQrSchemaReady) {
      json(response, 503, { error: 'فعّل ترحيل رموز المؤثرين بعد النسخة الاحتياطية قبل الإدارة.' });
      return;
    }
    const [, influencerId, action] = influencerQrMatch;
    const influencer = database.prepare(`SELECT id, record_json AS recordJson,
      qr_token_hash AS qrTokenHash, qr_link_ciphertext AS qrLinkCiphertext,
      qr_enabled AS qrEnabled, qr_issued_at AS qrIssuedAt, qr_id AS qrId, qr_url AS qrUrl
      FROM influencers WHERE id = ? AND archived_at IS NULL`).get(influencerId);
    if (!influencer) { json(response, 404, { error: 'المؤثر غير موجود.' }); return; }
    if (action === 'qr/reissue' && method === 'POST') {
      const body = await readJson(request);
      if (!await verifyUserPassword(user, String(body.password || ''))) {
        json(response, 403, { error: 'أعد إدخال كلمة المرور لتوليد رمز مؤثر جديد.' });
        return;
      }
      const credentials = newPublicVisitCheckinCredentials();
      if (!credentials) { json(response, 503, { error: linkEncryptionUnavailableMessage }); return; }
      const qrId = randomBytes(16).toString('hex');
      const qrUrl = `/visit-checkin/${decryptLinkToken(credentials.linkCiphertext)}`;
      database.prepare(`UPDATE influencers SET qr_token_hash = ?, qr_link_ciphertext = ?,
        qr_id = ?, qr_url = ?, qr_enabled = 1, qr_issued_at = ? WHERE id = ?`)
        .run(credentials.tokenHash, credentials.linkCiphertext, qrId, qrUrl,
          new Date().toISOString(), influencerId);
      json(response, 200, {
        checkinPath: publicLink(`/visit-checkin/${decryptLinkToken(credentials.linkCiphertext)}`)
      });
      return;
    }
    if (!influencer.qrEnabled || !influencer.qrLinkCiphertext) {
      json(response, 409, { error: 'رمز المؤثر غير متاح أو موقوف.' });
      return;
    }
    const token = decryptLinkToken(influencer.qrLinkCiphertext);
    if (action === 'checkin-link' && method === 'GET') {
      json(response, 200, {
        qrId: influencer.qrId || '',
        qrIssuedAt: influencer.qrIssuedAt || '',
        qrEnabled: Boolean(influencer.qrEnabled),
        qrUrl: influencer.qrUrl || `/visit-checkin/${token}`,
        checkinPath: publicLink(`/visit-checkin/${token}`)
      });
      return;
    }
    if ((action === 'qr.svg' || action === 'qr.png') && method === 'GET') {
      const checkinUrl = publicVisitCheckinUrl(request, token);
      const svg = action === 'qr.svg';
      const image = svg ? createQrSvg(checkinUrl) : createQrPng(checkinUrl);
      const identity = visitInfluencerIdentity(JSON.parse(influencer.recordJson || '{}'));
      response.writeHead(200, {
        'Content-Type': svg ? 'image/svg+xml; charset=utf-8' : 'image/png',
        'Content-Length': image.length,
        'Content-Disposition': `attachment; filename="influencer-${identity.username || influencerId}-qr.${svg ? 'svg' : 'png'}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow, noarchive'
      });
      response.end(image);
      return;
    }
  }

  if (pathname === '/api/influencers' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بإضافة السجلات.' }); return; }
    const input = await readJson(request);
    const record = normalizePlatformUsernameFields(normalizeRecord(input));
    for (const field of influencerImportAccountFields) {
      const rawHandle = input[field.username]
        || field.aliases.map((alias) => input[alias]).find((value) => String(value || '').trim());
      const handle = normalizedImportUsername(rawHandle);
      if (!handle) continue;
      for (const row of database.prepare('SELECT id, record_json FROM influencers').all()) {
        const existing = JSON.parse(row.record_json || '{}');
        const existingHandle = normalizedImportUsername(existing[field.username]
          || field.aliases.map((alias) => existing[alias]).find((value) => String(value || '').trim()));
        if (existingHandle === handle) {
          const ownerName = String(existing.Name || '').trim();
          json(response, 409, {
            error: `حساب ${field.platform} مرتبط بالفعل بالمؤثر: ${ownerName || row.id}؛ لم يتم تغيير الملكية.`,
            conflict: {
              platform: field.platform,
              influencerIds: [row.id],
              influencerNames: ownerName ? [ownerName] : []
            }
          });
          return;
        }
      }
    }
    let accountConflict = findChangedSocialAccountConflict(record);
    if (!accountConflict) {
      const directOwners = new Map();
      for (const field of influencerImportAccountFields) {
        const handle = normalizedImportUsername(record[field.username]
          || field.aliases.map((alias) => record[alias]).find((value) => String(value || '').trim()));
        if (!handle) continue;
        for (const row of database.prepare('SELECT id, record_json FROM influencers').all()) {
          const existing = JSON.parse(row.record_json || '{}');
          const existingHandles = [existing[field.username], ...field.aliases.map((alias) => existing[alias])]
            .map(normalizedImportUsername);
          if (existingHandles.includes(handle)) {
            const owners = directOwners.get(`${field.platform}\0${handle}`) || new Map();
            owners.set(row.id, String(existing.Name || '').trim());
            directOwners.set(`${field.platform}\0${handle}`, owners);
          }
        }
      }
      const directConflict = [...directOwners].find(([, owners]) => owners.size);
      if (directConflict) {
        accountConflict = {
          platform: directConflict[0].split('\0')[0],
          influencerIds: [...directConflict[1].keys()],
          influencerNames: [...new Set([...directConflict[1].values()].filter(Boolean))]
        };
      }
    }
    if (accountConflict) {
      json(response, 409, {
        error: `حساب ${accountConflict.platform} مرتبط بالفعل بالمؤثر: ${accountConflict.influencerNames.join('، ') || accountConflict.influencerIds.join('، ')}؛ لم يتم تغيير الملكية.`,
        conflict: accountConflict
      });
      return;
    }
    const phoneKey = normalizePhone(record);
    if (phoneKey && database.prepare('SELECT 1 FROM influencers WHERE phone_key = ? LIMIT 1').get(phoneKey)) {
      record['Phone Shared'] = 'رقم مشترك';
    }
    const id = randomBytes(16).toString('hex');
    const saved = saveInfluencer(id, record, { includeMainUsernameChange: true });
    json(response, 201, {
      record: saved.record,
      ...(saved.mainUsernameChange ? { mainUsernameChange: saved.mainUsernameChange } : {})
    });
    return;
  }

  const photoPreviewImageMatch = pathname.match(/^\/api\/influencer-photos\/preview\/([a-f0-9]{64})\/(\d+)(?:\/(\d+))?$/);
  if (photoPreviewImageMatch && (method === 'GET' || method === 'HEAD')) {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إدارة صور المؤثرين متاحة للمدير والمحرر فقط.' }); return; }
    const preview = influencerPhotoPreviews.get(photoPreviewImageMatch[1]);
    const item = preview?.userId === user.id && preview.expiresAt > Date.now()
      ? preview.items[Number(photoPreviewImageMatch[2])] : null;
    const imageIndex = Number(photoPreviewImageMatch[3] || 0);
    const image = item?.previewImages?.[imageIndex] || (!imageIndex && item?.buffer
      ? { buffer: item.buffer, mimeType: item.mimeType } : null);
    if (!image?.buffer || !image.mimeType) { json(response, 404, { error: 'صورة المعاينة غير متاحة؛ أعد إنشاء المعاينة.' }); return; }
    response.writeHead(200, {
      'Content-Type': image.mimeType, 'Content-Length': image.buffer.length,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
    });
    response.end(method === 'HEAD' ? undefined : image.buffer);
    return;
  }

  if (pathname === '/api/influencer-photos/template' && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إدارة صور المؤثرين متاحة للمدير والمحرر فقط.' }); return; }
    const workbook = createInfluencerPhotoTemplate();
    response.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': workbook.length,
      'Content-Disposition': 'attachment; filename="FKRETK_Influencer_Photos_Template.xlsx"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    response.end(workbook);
    return;
  }

  if (pathname === '/api/influencer-photos/preview' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إدارة صور المؤثرين متاحة للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request, 40 * 1024 * 1024);
    if (!String(body.fileName || '').toLocaleLowerCase().endsWith('.xlsx')) {
      json(response, 400, { error: 'ارفع ملف Excel المعبأ بالصور بامتداد .xlsx.' }); return;
    }
    const parsedWorkbook = readXlsxPhotoRows(body.fileBase64);
    const zipFiles = new Map();
    if (typeof body.imageArchiveBase64 === 'string' && body.imageArchiveBase64.trim()) {
      for (const file of parseProfileImageArchive(body.imageArchiveBase64)) {
        const key = String(file.fileName || '').trim().toLocaleLowerCase('en-US');
        if (key) zipFiles.set(key, file);
      }
    }
    const recordsById = new Map();
    for (const row of database.prepare('SELECT id, record_json FROM influencers WHERE archived_at IS NULL').all()) {
      recordsById.set(row.id, { id: row.id, record: JSON.parse(row.record_json || '{}') });
    }
    const influencerIdCounts = new Map();
    for (const row of parsedWorkbook.items) {
      if (/^[a-f0-9]{32}$/i.test(row.influencerId)) {
        const key = row.influencerId.toLocaleLowerCase('en-US');
        influencerIdCounts.set(key, (influencerIdCounts.get(key) || 0) + 1);
      }
    }
    const matchedIds = new Set();
    const items = parsedWorkbook.items.map((row, index) => {
      const rowImageFile = String(row.imageFileName || '').trim();
      const zipEntry = rowImageFile ? zipFiles.get(rowImageFile.toLocaleLowerCase('en-US')) : undefined;
      const rowImages = (zipEntry ? [zipEntry.buffer] : row.images).filter(Boolean);
      const item = {
        index, sourceRow: row.sourceRow, username: row.username, mainUsername: '', influencerId: row.influencerId,
        name: '', status: '', buffer: null, mimeType: '',
        previewImages: rowImages.map((image) => ({
          buffer: image, mimeType: profileImageMime(image)
        })).filter((image) => image.mimeType)
      };
      if (rowImageFile && !zipEntry) {
        item.status = 'Missing Image File';
        return item;
      }
      if (rowImages.length === 1) {
        item.mimeType = profileImageMime(rowImages[0]);
        if (item.mimeType) item.buffer = rowImages[0];
      }
      if (!item.influencerId) { item.status = 'Missing Influencer ID'; return item; }
      if (!/^[a-f0-9]{32}$/i.test(item.influencerId)) { item.status = 'Invalid Influencer ID'; return item; }
      item.influencerId = item.influencerId.toLocaleLowerCase('en-US');
      if (influencerIdCounts.get(item.influencerId.toLocaleLowerCase('en-US')) > 1) {
        item.status = 'Duplicate Influencer ID';
        return item;
      }
      const match = recordsById.get(item.influencerId);
      if (!match) { item.status = 'No Matching Influencer'; return item; }
      item.matched = true;
      item.name = String(match.record.Name || '');
      item.mainUsername = String(match.record.Main_Username || '');
      item.recordName = item.name;
      item.recordMainUsername = item.mainUsername;
      if ((row.username && normalizedImportUsername(row.username) !== normalizedImportUsername(item.mainUsername))
        || (row.name && normalizedPhotoIdentityText(row.name) !== normalizedPhotoIdentityText(item.name))) {
        item.status = 'Conflict – Needs Review';
        return item;
      }
      if (matchedIds.has(item.influencerId)) { item.status = 'Conflict – Needs Review'; return item; }
      matchedIds.add(item.influencerId);
      if (rowImages.length > 1) { item.status = 'Uncertain Image'; return item; }
      if (!rowImages.length) {
        item.status = parsedWorkbook.unresolvedImageCount ? 'Uncertain Image' : 'Missing Image';
        return item;
      }
      if (!item.buffer) { item.status = 'Invalid Image'; return item; }
      const storedImage = database.prepare('SELECT 1 FROM influencer_profile_images WHERE influencer_id = ?')
        .get(item.influencerId);
      item.status = storedImage || profileImageSourceUrl(match.record) ? 'Already Has Photo' : 'Ready to Upload';
      return item;
    });
    for (const [token, entry] of influencerPhotoPreviews) if (entry.expiresAt <= Date.now()) influencerPhotoPreviews.delete(token);
    const previewId = randomBytes(32).toString('hex');
    influencerPhotoPreviews.set(previewId, { userId: user.id, expiresAt: Date.now() + 10 * 60 * 1000, items });
    json(response, 200, {
      previewId,
      items: items.map(({ index, sourceRow, influencerId, username, mainUsername, name, status, previewImages }) => ({
        index, sourceRow, influencerId, username, mainUsername, name, status, hasImage: Boolean(previewImages.length),
        imageCount: previewImages.length
      })),
      summary: {
        rows: items.length,
        unresolvedImages: parsedWorkbook.unresolvedImageCount,
        matched: items.filter((item) => item.matched).length,
        ready: items.filter((item) => item.status === 'Ready to Upload').length,
        existing: items.filter((item) => item.status === 'Already Has Photo').length,
        missingId: items.filter((item) => item.status === 'Missing Influencer ID').length,
        missingUsername: items.filter((item) => item.status === 'Missing Influencer ID').length,
        invalidId: items.filter((item) => item.status === 'Invalid Influencer ID').length,
        unmatched: items.filter((item) => item.status === 'No Matching Influencer').length,
        duplicate: items.filter((item) => item.status === 'Duplicate Influencer ID').length,
        uncertain: items.filter((item) => item.status === 'Uncertain Image' || item.status === 'Conflict – Needs Review').length,
        missingImage: items.filter((item) => item.status === 'Missing Image').length,
        invalidImage: items.filter((item) => item.status === 'Invalid Image').length
      },
      expiresInSeconds: 600
    });
    return;
  }

  if (pathname === '/api/influencer-photos/upload' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إدارة صور المؤثرين متاحة للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request);
    const preview = influencerPhotoPreviews.get(String(body.previewId || ''));
    if (!preview || preview.expiresAt <= Date.now() || preview.userId !== user.id) {
      json(response, 410, { error: 'انتهت صلاحية المعاينة أو لا تخص حسابك؛ أعد إنشاءها.' }); return;
    }
    if (!Array.isArray(body.selectedRows) || !Array.isArray(body.replaceExisting)) {
      json(response, 400, { error: 'اختيارات رفع الصور غير صالحة.' }); return;
    }
    const selected = [...new Set(body.selectedRows.filter(Number.isInteger))];
    const replacements = new Set(body.replaceExisting.filter(Number.isInteger));
    if (selected.some((index) => !preview.items[index])) {
      json(response, 400, { error: 'تتضمن اختيارات الرفع صورة غير موجودة في المعاينة.' }); return;
    }
    const report = { uploaded: 0, failed: 0, skipped: 0, results: [] };
    for (const index of selected) {
      const item = preview.items[index];
      if (!item.buffer || !['Ready to Upload', 'Already Has Photo'].includes(item.status)) {
        report.skipped += 1;
        report.results.push({ index, status: item.status, error: 'الصورة غير جاهزة للرفع.' });
        continue;
      }
      try {
        database.exec('BEGIN IMMEDIATE');
        const stored = database.prepare(`SELECT i.record_json, i.archived_at,
          image.influencer_id AS storedImageId FROM influencers i
          LEFT JOIN influencer_profile_images image ON image.influencer_id = i.id WHERE i.id = ?`)
          .get(item.influencerId);
        const storedRecord = JSON.parse(stored?.record_json || '{}');
        const stillMatches = stored && !stored.archived_at
          && normalizedPhotoIdentityText(storedRecord.Name) === normalizedPhotoIdentityText(item.recordName)
          && normalizedImportUsername(storedRecord.Main_Username) === normalizedImportUsername(item.recordMainUsername);
        if (!stored || stored.archived_at || !stillMatches) throw new Error('تغيرت بيانات المؤثر منذ إنشاء المعاينة؛ أعد مراجعة الملف.');
        if ((stored.storedImageId || profileImageSourceUrl(JSON.parse(stored.record_json || '{}')))
          && !replacements.has(index)) throw new Error('لدى المؤثر صورة حالية؛ أكد الاستبدال من المعاينة أولًا.');
        const record = storedRecord;
        const hash = createHash('sha256').update(item.buffer).digest('hex');
        const now = new Date().toISOString();
        record['Profile Image URL'] = `/profile-images/${item.influencerId}?v=${hash.slice(0, 12)}`;
        database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?')
          .run(JSON.stringify(normalizeRecord(record)), item.influencerId);
        database.prepare(`INSERT INTO influencer_profile_images
          (influencer_id, mime_type, image_data, content_hash, source_url, updated_at)
          VALUES (?, ?, ?, ?, NULL, ?)
          ON CONFLICT(influencer_id) DO UPDATE SET mime_type = excluded.mime_type,
            image_data = excluded.image_data, content_hash = excluded.content_hash,
            source_url = NULL, updated_at = excluded.updated_at`)
          .run(item.influencerId, item.mimeType, item.buffer, hash, now);
        database.exec('COMMIT');
        item.status = 'Uploaded';
        report.uploaded += 1;
        report.results.push({ index, status: 'Uploaded' });
      } catch (error) {
        try { database.exec('ROLLBACK'); } catch {}
        report.failed += 1;
        report.results.push({ index, status: 'Failed', error: error.message || 'تعذر حفظ الصورة.' });
      }
    }
    report.skipped += preview.items.length - selected.length;
    json(response, 200, report);
    return;
  }

  if (pathname === '/api/import/status' && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بالاستيراد.' }); return; }
    json(response, 200, { paused: isProduction && !productionImportEnabled });
    return;
  }

  if (pathname === '/api/import/legacy-account-aliases/preview' && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'معاينة توحيد الحسابات القديمة متاحة للمدير والمحرر.' }); return; }
    const records = database.prepare('SELECT id, record_json FROM influencers').all()
      .map((row) => ({ id: row.id, record: JSON.parse(row.record_json || '{}') }));
    const plan = planLegacyAccountAliasNormalization(records);
    json(response, 200, {
      totalRecords: records.length,
      recordsToNormalize: plan.updates.size,
      fieldsCopied: plan.fieldsCopied,
      conflicts: plan.conflicts,
      conflictingAccountGroups: plan.conflictingAccountGroups,
      byPlatform: plan.byPlatform
    });
    return;
  }

  if (pathname === '/api/import/legacy-account-aliases/normalize' && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'توحيد الحسابات القديمة متاح للمدير والمحرر.' }); return; }
    if (isProduction || process.env.FIKRATAK_ENABLE_ALIAS_NORMALIZATION !== '1') {
      json(response, 403, { error: 'توحيد الحسابات القديمة غير مفعّل في هذا الخادم.' });
      return;
    }
    const body = await readJson(request);
    if (body.confirm !== 'normalize-account-aliases') {
      json(response, 409, { error: 'أرسل تأكيد توحيد مفاتيح الحسابات القديمة.' });
      return;
    }
    const records = database.prepare('SELECT id, record_json FROM influencers').all()
      .map((row) => ({ id: row.id, record: JSON.parse(row.record_json || '{}') }));
    const plan = planLegacyAccountAliasNormalization(records);
    let updatedRows = 0;
    const recordsById = new Map(records.map((row) => [row.id, row]));
    database.exec('BEGIN IMMEDIATE');
    try {
      const update = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
      for (const [id, fields] of plan.updates) {
        const row = recordsById.get(id);
        if (!row) throw new Error('Legacy account normalization target disappeared.');
        const normalizedRecord = { ...row.record, ...fields };
        for (const key of plan.removeAliases.get(id) || []) delete normalizedRecord[key];
        update.run(JSON.stringify(normalizedRecord), id);
        updatedRows += 1;
      }
      recordSystemAudit('legacy_account_aliases_normalized', 'database', 'success', {
        label: 'Legacy account aliases normalized',
        values: {
          updatedRows,
          fieldsCopied: plan.fieldsCopied,
          conflicts: plan.conflicts,
          conflictingAccountGroups: plan.conflictingAccountGroups,
          byPlatform: plan.byPlatform
        }
      });
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, {
      totalRecords: records.length,
      recordsToNormalize: plan.updates.size,
      updatedRows,
      fieldsCopied: plan.fieldsCopied,
      conflicts: plan.conflicts,
      conflictingAccountGroups: plan.conflictingAccountGroups,
      byPlatform: plan.byPlatform
    });
    return;
  }

  if (pathname === '/api/import/main-username-diagnostics.csv' && method === 'GET') {
    if (!requireRole(user, ['admin'])) { json(response, 403, { error: 'هذا التقرير متاح للمدير فقط.' }); return; }
    const records = database.prepare('SELECT id, record_json FROM influencers ORDER BY id').all();
    const quoteCsv = (value) => {
      let text = String(value ?? '');
      if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const lines = [
      ['Influencer ID', 'Name', 'Current Main_Username', 'Expected Main_Username', 'Reason']
        .map(quoteCsv).join(',')
    ];
    for (const row of records) {
      const record = JSON.parse(row.record_json || '{}');
      const { record: expected, change } = deriveMainAccountFields(record, record, { includeChange: true });
      if (!change.changed) continue;
      lines.push([
        row.id, record.Name, record.Main_Username, expected.Main_Username, change.reason
      ].map(quoteCsv).join(','));
    }
    response.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="main-username-diagnostics.csv"',
      'Cache-Control': 'no-store'
    });
    response.end(`\uFEFF${lines.join('\r\n')}\r\n`);
    return;
  }

  if (pathname === '/api/import/preview' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بمعاينة الاستيراد.' }); return; }
    if (isProduction && !productionImportEnabled) { json(response, 503, { error: 'الاستيراد متوقف مؤقتاً للصيانة.' }); return; }
    const body = await readJson(request, 40 * 1024 * 1024);
    if (body.followersOnly === true) { json(response, 400, { error: 'وضع تحديث المتابعين فقط غير مدعوم؛ ارفع قاعدة المعلنين كاملة.' }); return; }
    let rows = body.rows;
    if (!Array.isArray(rows) && String(body.fileName || '').toLocaleLowerCase().endsWith('.xlsx')) {
      rows = readXlsxImportRows(body.fileBase64);
    }
    if (!Array.isArray(rows)) { json(response, 400, { error: 'ملف المعاينة غير صالح.' }); return; }
    if (body.followersOnly === true
      && (body.imageArchiveBase64 || rows.some((row) => importImageUrl(row)))) {
      json(response, 400, { error: 'يجب فصل تحديث المتابعين عن استيراد الصور.' });
      return;
    }
    const normalized = normalizeInfluencerImportRows(rows);
    const { fileSha256 } = importFileMetadata(body, rows);
    const previousBatch = database.prepare(
      'SELECT id, completed_at FROM import_batches WHERE file_sha256 = ? AND undone_at IS NULL ORDER BY completed_at DESC LIMIT 1'
    ).get(fileSha256);
    const alignmentWarnings = findImportAccountAlignmentWarnings(normalized.rows);
    const importBatchId = randomBytes(16).toString('hex');
    if (body.followersOnly === true) {
      const preview = {
        total: rows.length,
        items: normalized.rows.slice(0, 200).map((row, index) => ({
          row: importIssueRow(row, index),
          name: String(row?.Name || row?.name || '').trim(),
          accounts: importImageAccountKeys(row),
          imageSource: '',
          fileName: ''
        })),
        issues: [],
        truncated: rows.length > 200,
        followersOnly: true,
        alignmentWarnings
      };
      preview.mainUsernameChanges = previewFollowerImportMainUsernameChanges(normalized.rows, importBatchId);
      preview.mainUsernameChanged = preview.mainUsernameChanges.length;
      const savedPreview = saveInfluencerImportPreview(user, rows, body, importBatchId);
      preview.previewId = savedPreview.previewId;
      preview.batchId = savedPreview.batchId;
      json(response, 200, { preview });
      return;
    }
    const hasIdentity = normalized.rows.some(hasImportIdentity);
    const preview = previewProfileImageImport(rows, body.imageArchiveBase64 || '');
    preview.integrity = hasIdentity ? previewInfluencerImport(normalized.rows, {
      allowSensitiveChanges: body.allowSensitiveChanges === true && canManageData(user),
      includeNameWarnings: true,
      batchId: importBatchId
    }) : {
      total: rows.length, valid: 0, conflicts: rows.length, duplicates: 0, creates: 0,
      updates: 0, unchanged: 0, skipped: rows.length, matchedByPhone: 0, matchedByAccount: 0,
      matchedByMainUsername: 0, mainUsernameChanged: 0, mainUsernameChanges: [],
      needsReview: 0, usernameChanges: 0, sharedPhoneRows: [], warnings: [],
      issues: rows.map((row, index) => ({
        row: importIssueRow(row, index), reason: 'missing-stable-identity'
      }))
    };
    const { issues: integrityIssues, ...integritySummary } = preview.integrity;
    preview.integrity.issues = integrityIssues;
    preview.integrity.warnings.push(...ambiguousImportDateWarnings(normalized.rows));
    Object.assign(preview, integritySummary, { integrityIssues });
    preview.unknownColumns = normalized.unknownColumns;
    preview.alignmentWarnings = alignmentWarnings;
    preview.duplicateFile = Boolean(previousBatch);
    if (previousBatch) preview.duplicateFileWarning = 'تم استيراد بصمة هذا الملف سابقًا؛ لن يطبق الاستيراد أي تغيير متكرر.';
    const usernameChangeRate = rows.length
      ? preview.integrity.usernameChanges / rows.length * 100
      : 0;
    preview.importBlocked = usernameChangeRate > usernameChangeLimitPercent;
    if (preview.importBlocked) {
      preview.importBlockReason = 'الملف يبدو غير متوافق مع الداتا';
      preview.importBlockMessage = `الملف يبدو غير متوافق مع الداتا؛ تغيّر اليوزر المقترح ${usernameChangeRate.toFixed(1)}%، والحد ${usernameChangeLimitPercent}%.`;
    }
    const sharedPhoneRows = new Set(preview.integrity.sharedPhoneRows || []);
    preview.items.forEach((item) => { item.sharedPhone = sharedPhoneRows.has(item.row); });
    preview.identityRejected = !hasIdentity;
    preview.identityError = !hasIdentity
      ? 'لا يحتوي الملف على هاتف أو حساب اجتماعي صالح. No rows contain a valid phone or social account.'
      : '';
    const savedPreview = saveInfluencerImportPreview(user, rows, body, importBatchId);
    preview.previewId = savedPreview.previewId;
    preview.batchId = savedPreview.batchId;
    json(response, 200, { preview });
    return;
  }

  if (pathname === '/api/import' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بالاستيراد.' }); return; }
    if (isProduction && !productionImportEnabled) { json(response, 503, { error: 'الاستيراد متوقف مؤقتاً للصيانة.' }); return; }
    const body = await readJson(request, 40 * 1024 * 1024);
    if (body.followersOnly === true) { json(response, 400, { error: 'وضع تحديث المتابعين فقط غير مدعوم؛ ارفع قاعدة المعلنين كاملة.' }); return; }
    let rows = body.rows;
    if (!Array.isArray(rows) && String(body.fileName || '').toLocaleLowerCase().endsWith('.xlsx')) {
      rows = readXlsxImportRows(body.fileBase64);
    }
    if (!Array.isArray(rows)) { json(response, 400, { error: 'ملف الاستيراد غير صالح.' }); return; }
    if (body.followersOnly === true
      && (body.imageArchiveBase64 || rows.some((row) => importImageUrl(row)))) {
      json(response, 400, { error: 'يجب فصل تحديث المتابعين عن استيراد الصور.' });
      return;
    }
    const sourceRows = rows;
    const normalized = normalizeInfluencerImportRows(rows);
    const { fileSha256: executeFileSha256 } = importFileMetadata(body, sourceRows);
    const alreadyImported = database.prepare(
      'SELECT id, row_results_json FROM import_batches WHERE file_sha256 = ? AND undone_at IS NULL LIMIT 1'
    ).get(executeFileSha256);
    if (alreadyImported) {
      const priorResults = JSON.parse(alreadyImported.row_results_json || '[]');
      const repeatedCount = Array.isArray(priorResults) ? priorResults.length : 0;
      json(response, 200, {
        duplicateFile: true,
        created: 0, updated: 0, unchanged: repeatedCount, failed: 0, needsReview: 0,
        issues: [], warnings: [], batchId: alreadyImported.id,
        message: 'تم استيراد بصمة هذا الملف سابقًا؛ لم يطبق أي تغيير.'
      });
      return;
    }
    const importPreviewSession = requireInfluencerImportPreview(user, sourceRows, body);
    const previewId = importPreviewSession.previewId;
    const batchId = importPreviewSession.batchId;
    rows = normalized.rows;
    const safetyPreview = previewInfluencerImport(rows, {
      allowSensitiveChanges: body.allowSensitiveChanges === true && canManageData(user),
      batchId
    });
    const usernameChangeRate = rows.length
      ? (safetyPreview.usernameChanges || 0) / rows.length * 100
      : 0;
    if (usernameChangeRate > usernameChangeLimitPercent) {
      throw Object.assign(new Error('الملف يبدو غير متوافق مع الداتا'), { status: 409 });
    }
    const rowTargetIds = Array(rows.length).fill('');
    if (body.followersOnly === true) {
      let updatedAccounts = 0;
      let unmatched = 0;
      let ambiguous = 0;
      let invalid = 0;
      const issues = [];
      const rowResults = Array(rows.length).fill(null);
      const beforeRecords = new Map();
      const rowNumbersByTarget = new Map();
      const undoData = [];
      const mainUsernameChanges = [];
      const importStartedAt = new Date().toISOString();
      const { fileName, fileSha256 } = importFileMetadata(body, sourceRows);
      const records = database.prepare('SELECT id, record_json, phone_key FROM influencers').all().map((row) => ({
        id: row.id,
        phoneKey: row.phone_key,
        record: JSON.parse(row.record_json || '{}')
      }));
      const accountFields = influencerImportAccountFields;
      const recordsById = new Map(records.map((row) => [row.id.toLowerCase(), row]));
      const accountIndex = new Map();
      for (const row of records) for (const field of accountFields) {
        for (const value of influencerImportAccountValues(row.record, field)) {
          const handle = normalizedImportUsername(value);
          if (!handle) continue;
          const key = `${field.platform}\0${handle}`;
          const matches = accountIndex.get(key) || [];
          matches.push(row);
          accountIndex.set(key, matches);
        }
      }
      const recordsByPhone = new Map();
      for (const row of records) {
        if (!row.phoneKey) continue;
        const owners = recordsByPhone.get(row.phoneKey) || new Set();
        owners.add(row);
        recordsByPhone.set(row.phoneKey, owners);
      }
      const touchedAccounts = new Set();
      await createImportBackup(response);
      database.exec('BEGIN IMMEDIATE');
      try {
        const updateRecord = database.prepare('UPDATE influencers SET record_json = ? WHERE id = ?');
        const addHistory = database.prepare(`INSERT INTO influencer_follower_history
          (id, influencer_id, platform, followers_count, previous_count, source, actor_username, recorded_at)
          VALUES (?, ?, ?, ?, ?, 'import', ?, ?)`);
        for (const [index, input] of rows.entries()) {
          if (!input || typeof input !== 'object' || Array.isArray(input)) {
            invalid += 1; issues.push({ row: importIssueRow(input, index), reason: 'invalid-row' });
            rowResults[index] = { row: importIssueRow(input, index), result: 'skipped', reason: 'invalid-row' };
            continue;
          }
          const updateDate = followerImportUpdateDate(input);
          if (!updateDate) {
            invalid += 1;
            issues.push({
              row: importIssueRow(input, index),
              reason: Object.keys(input).some((key) => ['updatedate', 'followerupdatedate'].includes(normalizeImportHeader(key)))
                ? 'invalid-update-date' : 'missing-update-date'
            });
            rowResults[index] = { row: importIssueRow(input, index), result: 'skipped', reason: issues.at(-1).reason };
            continue;
          }
          const suppliedPhone = normalizePhone(input);
          const identityCandidates = [];
          let identityInvalid = false;
          let identityAmbiguous = false;
          let identityReason = '';
          const idEntries = Object.entries(input)
            .filter(([key]) => influencerImportIdHeaders.has(normalizeImportHeader(key)));
          const suppliedIds = [...new Set(idEntries.map(([, value]) => String(value ?? '').trim()).filter(Boolean))];
          if (suppliedIds.length > 1) {
            identityInvalid = true;
            identityReason = 'conflicting-record-ids';
          } else if (!suppliedIds.length) {
            identityInvalid = true;
            identityReason = 'missing-record-id';
          } else if (suppliedIds.length) {
            const suppliedId = suppliedIds[0];
            if (!/^[a-f0-9]{32}$/i.test(suppliedId)) {
              identityInvalid = true;
              identityReason = 'invalid-record-id';
            } else {
              const match = recordsById.get(suppliedId.toLowerCase());
              if (!match) {
                identityInvalid = true;
                identityReason = 'unknown-record-id';
              } else {
                identityCandidates.push(match);
              }
            }
          }
          if (suppliedPhone) {
            const matches = [...(recordsByPhone.get(suppliedPhone) || [])];
            const recordId = suppliedIds.length === 1 ? suppliedIds[0].toLowerCase() : '';
            const selectedPhoneMatch = matches.find((match) => match.id.toLowerCase() === recordId);
            if (matches.length === 1) identityCandidates.push(matches[0]);
            else if (!selectedPhoneMatch && matches.length) identityAmbiguous = true;
          }
          for (const field of accountFields) {
            const rawHandle = input[field.username] ?? field.aliases.map((alias) => input[alias]).find((value) => String(value || '').trim());
            if (!String(rawHandle || '').trim()) continue;
            const matches = accountIndex.get(`${field.platform}\0${normalizedImportUsername(rawHandle)}`) || [];
            if (matches.length > 1) identityAmbiguous = true;
            else if (matches.length === 0) identityInvalid = true;
            else identityCandidates.push(matches[0]);
          }
          const uniqueCandidates = [...new Map(identityCandidates.map((candidate) => [candidate.id, candidate])).values()];
          if (identityAmbiguous || uniqueCandidates.length > 1) {
            ambiguous += 1; issues.push({ row: importIssueRow(input, index), reason: 'identifiers-disagree' });
            rowResults[index] = { row: importIssueRow(input, index), result: 'needs-review', reason: 'identifiers-disagree' };
            continue;
          }
          if (identityInvalid || !uniqueCandidates.length) {
            (identityInvalid && identityCandidates.length ? ambiguous++ : unmatched++);
            const reason = identityReason || (identityInvalid && identityCandidates.length ? 'ambiguous-or-mismatched-identity' : 'no-match');
            issues.push({
              row: importIssueRow(input, index),
              reason
            });
            rowResults[index] = { row: importIssueRow(input, index), result: 'needs-review', reason };
            continue;
          }
          const target = uniqueCandidates[0];
          rowTargetIds[index] = target.id;
          const changes = [];
          let rowInvalid = false;
          for (const field of accountFields) {
            const rawValue = input[field.followers];
            if (rawValue === undefined || String(rawValue ?? '').trim() === '') continue;
            const count = parseImportedFollowerCount(rawValue);
            if (count === null) { rowInvalid = true; break; }
            const existingHandle = normalizedImportUsername(target.record[field.username]
              || field.aliases.map((alias) => target.record[alias]).find((value) => String(value || '').trim()));
            const suppliedHandle = normalizedImportUsername(input[field.username]
              ?? field.aliases.map((alias) => input[alias]).find((value) => String(value || '').trim()));
            if (!existingHandle || !suppliedHandle || existingHandle !== suppliedHandle) { rowInvalid = true; break; }
            const touchKey = `${target.id}\0${field.platform}`;
            if (touchedAccounts.has(touchKey)) { rowInvalid = true; break; }
            changes.push({ field, count, touchKey });
          }
          if (rowInvalid || !changes.length) {
            const reason = rowInvalid ? 'invalid-or-unmatched-account-value' : 'no-follower-count';
            invalid += 1; issues.push({ row: importIssueRow(input, index), reason });
            rowResults[index] = { row: importIssueRow(input, index), result: 'skipped', reason };
            continue;
          }
          if (!beforeRecords.has(target.id)) beforeRecords.set(target.id, {
            record: JSON.stringify(target.record), phoneKey: target.phoneKey
          });
          const targetRows = rowNumbersByTarget.get(target.id) || [];
          targetRows.push(importIssueRow(input, index));
          rowNumbersByTarget.set(target.id, targetRows);
          const nextRecord = { ...target.record };
          const recordedAt = `${updateDate}T00:00:00.000Z`;
          for (const change of changes) {
            const previousCount = parseFollowerValue(nextRecord[change.field.followers]);
            nextRecord[change.field.followers] = String(change.count);
            addHistory.run(randomBytes(16).toString('hex'), target.id, change.field.platform,
              change.count, previousCount, user.username, recordedAt);
            touchedAccounts.add(change.touchKey);
            updatedAccounts += 1;
          }
          deriveInfluencerFields(nextRecord);
          target.record = nextRecord;
          rowResults[index] = { row: importIssueRow(input, index), result: 'updated', influencerId: target.id };
        }
        for (const [id, before] of beforeRecords) {
          const target = recordsById.get(id.toLowerCase());
          const beforeRecord = JSON.parse(before.record);
          const derivation = deriveMainAccountFields(target.record, beforeRecord, { includeChange: true });
          const recordJson = JSON.stringify(target.record);
          updateRecord.run(recordJson, id);
          const mainUsernameChange = derivation.change.changed ? {
            ...derivation.change, batchId, matchMethod: 'record-id'
          } : null;
          if (mainUsernameChange) {
            mainUsernameChanges.push({
              influencerId: id,
              row: rowNumbersByTarget.get(id)?.[0] || 0,
              rows: rowNumbersByTarget.get(id) || [],
              ...mainUsernameChange
            });
            const firstRow = (rowNumbersByTarget.get(id) || [])[0];
            const firstIndex = rowResults.findIndex((item) => item?.row === firstRow);
            if (firstIndex >= 0) rowResults[firstIndex].mainUsernameChange = mainUsernameChange;
          }
          undoData.push({
            id,
            row: (rowNumbersByTarget.get(id) || [])[0] || 0,
            action: 'updated',
            beforeRecord: before.record,
            beforePhoneKey: before.phoneKey,
            afterRecord: recordJson,
            afterPhoneKey: target.phoneKey,
            ...(mainUsernameChange ? { mainUsernameChange } : {})
          });
        }
        const completedAt = new Date().toISOString();
        database.prepare(`INSERT INTO import_batches
          (id, file_name, file_sha256, actor_user_id, actor_username, started_at, completed_at,
           created_count, updated_count, unchanged_count, skipped_count, needs_review_count,
           row_results_json, undo_data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`)
          .run(batchId, fileName, fileSha256, user.id, user.username, importStartedAt, completedAt,
            beforeRecords.size, unmatched + ambiguous + invalid, ambiguous,
            JSON.stringify(rowResults.filter(Boolean)), JSON.stringify(undoData));
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      influencerImportPreviews.delete(previewId);
      json(response, 200, {
        followersOnly: true, updatedAccounts, updatedInfluencers: beforeRecords.size,
        unmatched, ambiguous, invalid, issues, batchId,
        mainUsernameChanged: mainUsernameChanges.length, mainUsernameChanges
      });
      return;
    }
    if (!normalized.rows.some(hasImportIdentity)) {
      json(response, 400, {
        error: 'لا يحتوي الملف على أي صف به هاتف أو حساب اجتماعي. No rows contain a phone or social account.'
      });
      return;
    }
    const integrityPreview = previewInfluencerImport(normalized.rows, {
      allowSensitiveChanges: body.allowSensitiveChanges === true && canManageData(user),
      batchId
    });
    await createImportBackup(response);
    const duplicateRows = findDuplicateImportRows(rows);
    const duplicatePhones = findDuplicateImportPhoneRows(rows);
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let failed = 0;
    let matchedByPhone = 0;
    let matchedByAccount = 0;
    let matchedByMainUsername = 0;
    let mainUsernameChanged = 0;
    const mainUsernameChanges = [];
    const issues = [];
    const rowResults = Array(rows.length).fill(null);
    const undoData = [];
    const importStartedAt = new Date().toISOString();
    const { fileName, fileSha256 } = importFileMetadata(body, sourceRows);
    const insert = database.prepare('INSERT INTO influencers (id, record_json, phone_key) VALUES (?, ?, ?)');
    const update = database.prepare('UPDATE influencers SET record_json = ?, phone_key = ? WHERE id = ?');
    const allowSensitiveChanges = body.allowSensitiveChanges === true && canManageData(user);
    const warnings = [];
    const addHistory = database.prepare(`INSERT INTO influencer_follower_history
      (id, influencer_id, platform, followers_count, previous_count, source, actor_username, recorded_at)
      VALUES (?, ?, ?, ?, ?, 'import', ?, ?)`);
    database.exec('BEGIN IMMEDIATE');
    try {
      const records = database.prepare(`SELECT id, record_json, phone_key, archived_at, archived_by,
        archive_previous_status, archive_previous_workflow FROM influencers`).all().map((row) => ({
        id: row.id, record: JSON.parse(row.record_json || '{}'), phoneKey: row.phone_key,
        archivedAt: row.archived_at, archivedBy: row.archived_by, archivePreviousStatus: row.archive_previous_status,
        archivePreviousWorkflow: row.archive_previous_workflow
      }));
      const recordsById = new Map(records.map((row) => [row.id.toLowerCase(), row]));
      const existingByPhone = new Map();
      for (const row of records) {
        const key = row.phoneKey || normalizePhone(row.record);
        if (!key) continue;
        const matches = existingByPhone.get(key) || new Set();
        matches.add(row);
        existingByPhone.set(key, matches);
      }
      const addPhoneOwner = (phoneKey, owner) => {
        if (!phoneKey) return;
        const owners = existingByPhone.get(phoneKey) || new Set();
        owners.add(owner);
        existingByPhone.set(phoneKey, owners);
      };
      const removePhoneOwner = (phoneKey, ownerId) => {
        if (!phoneKey) return;
        const owners = existingByPhone.get(phoneKey);
        owners?.delete(ownerId);
        if (!owners?.size) existingByPhone.delete(phoneKey);
      };
      const accountIndex = new Map();
      const accountKeys = (record) => influencerImportAccountFields.flatMap((field) => {
        return influencerImportAccountValues(record, field).flatMap((value) => {
          const handle = normalizedImportUsername(value);
          return handle ? [[`${field.platform}\0${handle}`, field]] : [];
        });
      });
      const beforeInfluencerCount = records.length;
      const beforeAccountCount = records.reduce((count, row) => count + accountKeys(row.record).length, 0);
      let expectedAccountDelta = 0;
      const registerAccountKeys = (record, influencerId, remove = false) => {
        for (const [key] of accountKeys(record)) {
          const matches = accountIndex.get(key) || new Set();
          if (remove) matches.delete(influencerId);
          else matches.add(influencerId);
          if (matches.size) accountIndex.set(key, matches);
          else accountIndex.delete(key);
        }
      };
      for (const item of records) registerAccountKeys(item.record, item.id);
      const assertAccountOwnership = (record, id) => {
        for (const [key] of accountKeys(record)) {
          const owners = accountIndex.get(key);
          if (owners && [...owners].some((owner) => owner !== id)) throw new Error('identity-conflict');
        }
      };
      const validatePersistedRecord = (id, record, phoneKey) => {
        const saved = database.prepare('SELECT record_json, phone_key FROM influencers WHERE id = ?').get(id);
        if (!saved || saved.record_json !== JSON.stringify(record) || saved.phone_key !== phoneKey) {
          throw new Error('post-save-validation-failed');
        }
      };
      for (const [index, input] of rows.entries()) {
        database.exec('SAVEPOINT import_row');
        try {
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid-row');
          const duplicate = duplicateRows.get(index);
          if (duplicate) throw new Error('duplicate-account-in-file');
          const canonicalInput = { ...input };
          const reference = importInfluencerReference(input);
          if (reference.type !== 'sheet-number') delete canonicalInput['Sheet Influencer ID'];
          const idEntries = Object.entries(canonicalInput).filter(([key]) => influencerImportIdHeaders.has(normalizeImportHeader(key)));
          for (const [key] of idEntries) delete canonicalInput[key];
          for (const key of Object.keys(canonicalInput)) {
            if (['profileimageurl', 'profilepictureurl', 'avatarurl', 'imageurl', 'photourl'].includes(normalizeImportHeader(key))) {
              delete canonicalInput[key];
            }
          }
          for (const field of influencerImportAccountFields) {
            if (String(canonicalInput[field.username] || '').trim()) continue;
            const alias = field.aliases.find((name) => String(canonicalInput[name] || '').trim());
            if (alias) canonicalInput[field.username] = canonicalInput[alias];
          }
          const followerNormalization = normalizeImportedFollowerCounts(canonicalInput, index, input);
          Object.assign(canonicalInput, followerNormalization.record);
          warnings.push(...followerNormalization.warnings);
          const incoming = normalizedImportRecord(canonicalInput);
          const identities = accountKeys(incoming);
          const phoneKey = normalizePhone(incoming);
          if (reference.type === 'sheet-number') {
            incoming['Sheet Influencer ID'] = reference.value;
            canonicalInput['Sheet Influencer ID'] = reference.value;
          }
          let identity;
          if (reference.type === 'system-id') {
            const existingById = recordsById.get(reference.value);
            if (!existingById) throw new Error('unknown-record-id');
            identity = { existing: existingById, method: 'record-id' };
          } else if (reference.type === 'invalid') {
            throw new Error('invalid-record-id');
          } else {
            identity = resolveImportedIdentity(incoming, phoneKey, {
              accountOwners: accountIndex,
              recordsById,
              recordsByPhone: existingByPhone,
              duplicatePhoneInFile: duplicatePhones.has(index)
            });
          }
          if (identity.reason) throw new Error(identity.reason);
          const existing = identity.existing || null;
          if (!existing && !identities.length && !phoneKey) throw new Error('missing-stable-identity');
          if (existing && reference.type === 'system-id') {
            const conflictingAccount = accountKeys(incoming).some(([key]) =>
              [...(accountIndex.get(key) || [])].some((ownerId) => ownerId !== existing.id));
            if (conflictingAccount) throw new Error('identity-conflict');
          }
          if (existing && identity.method === 'account') {
            const existingKeys = new Set(accountKeys(existing.record).map(([key]) => key));
            if (!incoming.Name && identities.some(([key]) => !existingKeys.has(key))) {
              throw new Error('account-match-needs-review');
            }
          }
          if (existing?.archivedAt) {
            throw new Error('archived-match-needs-restore');
          }
          const existingPhoneKey = existing?.phoneKey || (existing ? normalizePhone(existing.record) : null);
          if (existing && identity.method !== 'record-id' && phoneKey && existingPhoneKey && phoneKey !== existingPhoneKey) {
            throw new Error('phone-number-changed-needs-review');
          }
          const sharedPhone = Boolean(phoneKey
            && (duplicatePhones.has(index)
              || [...(existingByPhone.get(phoneKey) || [])].some((owner) => owner.id !== existing?.id)));
          if (sharedPhone) incoming['Phone Shared'] = 'رقم مشترك';
          if (existing && identity.method === 'phone') matchedByPhone += 1;
          else if (existing) matchedByAccount += 1;
          if (!existing) {
            const derivation = deriveMainAccountFields(incoming, null, { includeChange: true });
            let mainUsernameChange = null;
            if (derivation.change.changed) {
              mainUsernameChanged += 1;
              mainUsernameChange = { ...derivation.change, batchId, matchMethod: 'new' };
              mainUsernameChanges.push({
                row: importIssueRow(input, index), influencerId: '', ...mainUsernameChange
              });
            }
            const suppliedMainUsername = normalizedImportUsername(canonicalInput.Main_Username);
            const computedMainUsername = normalizedImportUsername(incoming.Main_Username);
            if (suppliedMainUsername && suppliedMainUsername !== computedMainUsername) {
              warnings.push({
                row: importIssueRow(input, index), reason: 'main-username-mismatch',
                suppliedMainUsername: String(canonicalInput.Main_Username || '').trim(),
                computedMainUsername: String(incoming.Main_Username || '').trim()
              });
            }
            const id = randomBytes(16).toString('hex');
            const recordJson = JSON.stringify(incoming);
            assertAccountOwnership(incoming, id);
            insert.run(id, recordJson, phoneKey);
            validatePersistedRecord(id, incoming, phoneKey);
            const createdRecord = { id, record: incoming, phoneKey, importCreated: true };
            recordsById.set(id.toLowerCase(), createdRecord);
            addPhoneOwner(phoneKey, createdRecord);
            expectedAccountDelta += accountKeys(incoming).length;
            rowTargetIds[index] = id;
            created += 1;
            rowResults[index] = {
              row: importIssueRow(input, index), result: 'created', sharedPhone,
              ...(mainUsernameChange ? { mainUsernameChange } : {})
            };
            undoData.push({
              id, row: importIssueRow(input, index), action: 'created',
              afterRecord: recordJson, afterPhoneKey: phoneKey,
              ...(mainUsernameChange ? { mainUsernameChange } : {})
            });
            database.exec('RELEASE import_row');
            continue;
          }

          const previous = existing.record;
          const merged = { ...previous };
          const mergeInput = { ...canonicalInput };
          delete mergeInput.Main_Username;
          if (identity.method === 'phone' && phoneKey === existingPhoneKey) {
            for (const key of ['Country Code', 'Number', 'Full_Mobile_Number']) delete mergeInput[key];
          }
          const heldSensitiveFields = [];
          for (const [key, value] of Object.entries(mergeInput)) {
            const normalizedValue = incoming[key] === undefined ? value : incoming[key];
            if (['Name', 'Gender'].includes(key) && String(normalizedValue ?? '').trim()
              && String(normalizedValue) !== String(previous[key] ?? '') && !allowSensitiveChanges) {
              heldSensitiveFields.push(key);
              continue;
            }
            if (Array.isArray(normalizedValue)) {
              if (normalizedValue.length) merged[key] = normalizedValue;
            } else if (String(normalizedValue ?? '').trim() !== '') merged[key] = normalizedValue;
          }
          if (sharedPhone) merged['Phone Shared'] = 'رقم مشترك';
          if (heldSensitiveFields.length) warnings.push({
            row: importIssueRow(input, index), reason: 'sensitive-change-review', fields: heldSensitiveFields
          });
          const updatedRecord = normalizedImportRecord(merged);
          const derivation = deriveMainAccountFields(updatedRecord, previous, { includeChange: true });
          let mainUsernameChange = null;
          if (derivation.change.changed) {
            mainUsernameChanged += 1;
            mainUsernameChange = {
              ...derivation.change, batchId, matchMethod: identity.method
            };
            mainUsernameChanges.push({
              row: importIssueRow(input, index), influencerId: existing.id, ...mainUsernameChange
            });
          }
          const suppliedMainUsername = normalizedImportUsername(canonicalInput.Main_Username);
          const computedMainUsername = normalizedImportUsername(updatedRecord.Main_Username);
          if (suppliedMainUsername && suppliedMainUsername !== computedMainUsername) {
            warnings.push({
              row: importIssueRow(input, index), reason: 'main-username-mismatch',
              suppliedMainUsername: String(canonicalInput.Main_Username || '').trim(),
              computedMainUsername: String(updatedRecord.Main_Username || '').trim()
            });
          }
          if (existing.archivedAt) {
            updatedRecord['Influencer Status'] = existing.archivePreviousStatus === 'Inactive' ? 'Inactive' : 'Active';
            updatedRecord['Workflow Status'] = existing.archivePreviousWorkflow || 'new';
          }
          const nextPhoneKey = phoneKey || existingPhoneKey;
          assertAccountOwnership(updatedRecord, existing.id);
          expectedAccountDelta += accountKeys(updatedRecord).length - accountKeys(previous).length;
          const recordJson = JSON.stringify(updatedRecord);
          if (!existing.archivedAt
            && !hasSuppliedImportChanges(previous, mergeInput, incoming)
            && stableRecordJson(merged) === stableRecordJson(previous)
            && nextPhoneKey === existing.phoneKey) {
            rowTargetIds[index] = existing.id;
            unchanged += 1;
            rowResults[index] = { row: importIssueRow(input, index), result: 'unchanged' };
            database.exec('RELEASE import_row');
            continue;
          }
          const now = new Date().toISOString();
          for (const field of influencerImportAccountFields) {
            const nextCount = parseFollowerValue(updatedRecord[field.followers]);
            const previousCount = parseFollowerValue(previous[field.followers]);
            if (nextCount !== null && nextCount !== previousCount) {
              addHistory.run(randomBytes(16).toString('hex'), existing.id, field.platform,
                nextCount, previousCount, user.username, now);
            }
          }
          registerAccountKeys(previous, existing.id, true);
          update.run(recordJson, nextPhoneKey, existing.id);
          validatePersistedRecord(existing.id, updatedRecord, nextPhoneKey);
          registerAccountKeys(updatedRecord, existing.id);
          const previousPhoneKey = existingPhoneKey;
          const beforePhoneKey = existing.phoneKey;
          const beforeArchivedAt = existing.archivedAt;
          const beforeArchivedBy = existing.archivedBy;
          const beforeArchivePreviousStatus = existing.archivePreviousStatus;
          const beforeArchivePreviousWorkflow = existing.archivePreviousWorkflow;
          removePhoneOwner(previousPhoneKey, existing.id);
          existing.record = updatedRecord;
          existing.phoneKey = nextPhoneKey;
          addPhoneOwner(nextPhoneKey, existing);
          rowTargetIds[index] = existing.id;
          updated += 1;
          rowResults[index] = {
            row: importIssueRow(input, index), result: 'updated', sharedPhone,
            ...(mainUsernameChange ? { mainUsernameChange } : {})
          };
          undoData.push({
            id: existing.id, row: importIssueRow(input, index), action: 'updated', beforeRecord: JSON.stringify(previous),
            beforePhoneKey, afterRecord: JSON.stringify(updatedRecord), afterPhoneKey: nextPhoneKey,
            beforeArchivedAt, beforeArchivedBy, beforeArchivePreviousStatus, beforeArchivePreviousWorkflow,
            ...(mainUsernameChange ? { mainUsernameChange } : {})
          });
          if (beforeArchivedAt) {
            database.prepare(`UPDATE influencers SET archived_at = NULL, archived_by = NULL WHERE id = ?`).run(existing.id);
            existing.archivedAt = null;
          }
          database.exec('RELEASE import_row');
        } catch (error) {
          database.exec('ROLLBACK TO import_row');
          database.exec('RELEASE import_row');
          if (error.code?.startsWith('ERR_SQLITE') || error.message === 'post-save-validation-failed') throw error;
          failed += 1;
          const reason = error.message.startsWith('invalid-follower-count:') ? 'invalid-follower-count' : error.message;
          issues.push({ row: importIssueRow(input, index), reason });
          rowResults[index] = {
            row: importIssueRow(input, index),
            result: influencerImportReviewReasons.has(reason) ? 'needs-review' : 'skipped',
            reason
          };
        }
      }
      const afterInfluencerCount = database.prepare('SELECT COUNT(*) AS count FROM influencers').get().count;
      const afterAccountCount = database.prepare('SELECT record_json FROM influencers').all()
        .reduce((count, row) => count + accountKeys(JSON.parse(row.record_json || '{}')).length, 0);
      if (afterInfluencerCount !== beforeInfluencerCount + created
        || afterAccountCount !== beforeAccountCount + expectedAccountDelta) {
        throw new Error('import-integrity-validation-failed');
      }
      const completedAt = new Date().toISOString();
      database.prepare(`INSERT INTO import_batches
        (id, file_name, file_sha256, actor_user_id, actor_username, started_at, completed_at,
         created_count, updated_count, unchanged_count, skipped_count, needs_review_count,
         row_results_json, undo_data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(batchId, fileName, fileSha256, user.id, user.username, importStartedAt, completedAt,
          created, updated, unchanged, failed, issues.filter((item) =>
            influencerImportReviewReasons.has(item.reason)).length,
          JSON.stringify(rowResults.filter(Boolean)), JSON.stringify(undoData));
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    const images = await importProfileImages(rows, rowTargetIds, body.imageArchiveBase64 || '');
    influencerImportPreviews.delete(previewId);
    json(response, 200, {
      created, updated, unchanged, failed, issues, warnings, images,
      batchId, matchedByPhone,
      matchedByMainUsername, mainUsernameChanged, mainUsernameChanges,
      matchedByAccount: matchedByAccount + issues.filter((item) =>
        ['account-match-needs-review', 'phone-account-mismatch'].includes(item.reason)).length,
      needsReview: issues.filter((item) => influencerImportReviewReasons.has(item.reason)).length,
      sharedPhones: rowResults.filter((item) => item?.sharedPhone).length,
      imported: created, skipped: unchanged + failed, skippedPhone: 0, skippedExact: unchanged
    });
    return;
  }

  const importUndoMatch = pathname.match(/^\/api\/import\/batches\/([a-f0-9]{32})\/undo$/);
  if (importUndoMatch && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بالتراجع عن الاستيراد.' }); return; }
    const batch = database.prepare(`SELECT id, actor_user_id, undo_data_json, undone_at
      FROM import_batches WHERE id = ?`).get(importUndoMatch[1]);
    if (!batch) { json(response, 404, { error: 'دفعة الاستيراد غير موجودة.' }); return; }
    if (!canManageData(user) && batch.actor_user_id !== user.id) {
      json(response, 403, { error: 'يمكن للمحرر التراجع عن دفعاته فقط.' }); return;
    }
    if (batch.undone_at) { json(response, 409, { error: 'تم التراجع عن هذه الدفعة مسبقًا.' }); return; }
    const undoEntries = JSON.parse(batch.undo_data_json || '[]');
    const tables = database.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((row) => row.name);
    const linkedToInfluencer = (id, ignoreFollowerHistory = false) => {
      for (const table of tables) {
        if (table === 'influencers' || table === 'influencer_accounts' || table === 'import_batches') continue;
        if (ignoreFollowerHistory && table === 'influencer_follower_history') continue;
        const foreignKeys = database.prepare(`PRAGMA foreign_key_list("${table.replace(/"/g, '""')}")`).all();
        for (const foreignKey of foreignKeys) {
          if (foreignKey.table !== 'influencers') continue;
          const column = String(foreignKey.from).replace(/"/g, '""');
          if (database.prepare(`SELECT 1 FROM "${table.replace(/"/g, '""')}" WHERE "${column}" = ? LIMIT 1`).get(id)) return true;
        }
      }
      return false;
    };
    let undone = 0;
    const skipped = [];
    const mainUsernameChanges = [];
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of [...undoEntries].reverse()) {
        database.exec('SAVEPOINT undo_import_row');
        const current = database.prepare(`SELECT record_json, phone_key, archived_at, archived_by,
          archive_previous_status, archive_previous_workflow FROM influencers WHERE id = ?`).get(entry.id);
        const expectedPhone = entry.afterPhoneKey ?? null;
        if (!current || current.record_json !== entry.afterRecord || current.phone_key !== expectedPhone
          || linkedToInfluencer(entry.id, entry.action === 'updated')) {
          skipped.push({ row: entry.row, reason: !current ? 'record-missing'
            : current.record_json !== entry.afterRecord || current.phone_key !== expectedPhone ? 'changed-after-import'
              : 'has-linked-data' });
          database.exec('RELEASE undo_import_row');
          continue;
        }
        try {
          if (entry.action === 'created') {
            database.prepare('DELETE FROM influencers WHERE id = ?').run(entry.id);
          } else {
            database.prepare(`UPDATE influencers SET record_json = ?, phone_key = ?, archived_at = ?, archived_by = ?,
              archive_previous_status = ?, archive_previous_workflow = ? WHERE id = ?`)
              .run(entry.beforeRecord, entry.beforePhoneKey ?? null,
                entry.beforeArchivedAt ?? current.archived_at ?? null,
                entry.beforeArchivedBy ?? current.archived_by ?? null,
                entry.beforeArchivePreviousStatus || current.archive_previous_status || 'Active',
                entry.beforeArchivePreviousWorkflow || current.archive_previous_workflow || 'new', entry.id);
            const beforeRecord = JSON.parse(entry.beforeRecord || '{}');
            const afterRecord = JSON.parse(entry.afterRecord || '{}');
            const addUndoHistory = database.prepare(`INSERT INTO influencer_follower_history
              (id, influencer_id, platform, followers_count, previous_count, source, actor_username, recorded_at)
              VALUES (?, ?, ?, ?, ?, 'import-undo', ?, ?)`);
            const now = new Date().toISOString();
            for (const field of influencerImportAccountFields) {
              const restoredCount = parseFollowerValue(beforeRecord[field.followers]);
              const replacedCount = parseFollowerValue(afterRecord[field.followers]);
              if (restoredCount === null || restoredCount === replacedCount) continue;
              addUndoHistory.run(randomBytes(16).toString('hex'), entry.id, field.platform,
                restoredCount, replacedCount, user.username, now);
            }
          }
          undone += 1;
          if (entry.mainUsernameChange) {
            mainUsernameChanges.push({
              influencerId: entry.id,
              oldUsername: entry.mainUsernameChange.newUsername,
              newUsername: entry.mainUsernameChange.oldUsername,
              reason: `undo:${entry.mainUsernameChange.reason}`,
              batchId: batch.id
            });
          }
          database.exec('RELEASE undo_import_row');
        } catch (error) {
          database.exec('ROLLBACK TO undo_import_row');
          database.exec('RELEASE undo_import_row');
          if (error.code?.startsWith('ERR_SQLITE')) {
            skipped.push({ row: entry.row, reason: 'restore-conflict' });
            continue;
          }
          throw error;
        }
      }
      if (!skipped.length) {
        database.prepare('UPDATE import_batches SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), batch.id);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, {
      undone, skipped: skipped.length, issues: skipped,
      batchId: batch.id,
      mainUsernameChanged: mainUsernameChanges.length,
      mainUsernameChanges
    });
    return;
  }

  if (pathname === '/api/account-conflicts' && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'تقرير تعارضات الحسابات متاح للمدير والمحرر.' }); return; }
    json(response, 200, getAccountConflictReport());
    return;
  }

  if (pathname === '/api/account-conflicts/export' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const report = getAccountConflictReport();
    const rows = report.groups.flatMap((group) => group.influencers.map((influencer) => ({
      Platform: group.platform,
      Username: group.username,
      'Influencer ID': influencer.id,
      'Influencer Name': influencer.name,
      'Historical Names': influencer.historicalNames.join(' | '),
      'Current Record': influencer.current ? 'Yes' : 'No',
      Archived: influencer.archived ? 'Yes' : 'No'
    })));
    json(response, 200, { rows, generatedAt: report.generatedAt });
    return;
  }

  if (pathname === '/api/export' && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    json(response, 200, { rows: getInfluencers() });
    return;
  }

  if (pathname.startsWith('/api/client-accounts') || pathname.startsWith('/api/client-portal')) {
    json(response, 410, { error: 'واجهات حسابات البوابة القديمة لم تعد متاحة. استخدم روابط العروض العامة المستقلة.' });
    return;
  }

  if (pathname === '/api/client-catalogs' && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'عرض عروض العملاء متاح للمدير والمحرر فقط.' }); return; }
    json(response, 200, { catalogs: clientCatalogSummaries() });
    return;
  }

  if (pathname === '/api/client-catalogs/usernames-preview' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'مطابقة اليوزرات مع عروض العملاء متاحة للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request);
    const catalogId = typeof body.catalogId === 'string' ? body.catalogId : '';
    if (catalogId && !database.prepare('SELECT id FROM client_catalogs WHERE id = ?').get(catalogId)) {
      json(response, 404, { error: 'عرض العملاء غير موجود.' }); return;
    }
    const preview = previewCatalogUsernameUpload({
      userId: user.id, catalogId, fileName: body.fileName, fileBase64: body.fileBase64
    });
    json(response, 200, preview);
    return;
  }

  if (pathname === '/api/client-catalogs/import-preview' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'استيراد مؤثرين إلى العروض متاح للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request);
    const catalogId = typeof body.catalogId === 'string' ? body.catalogId : '';
    if (catalogId && !database.prepare('SELECT id FROM client_catalogs WHERE id = ?').get(catalogId)) {
      json(response, 404, { error: 'عرض العملاء غير موجود.' }); return;
    }
    const preview = previewCatalogUsernameUpload({
      userId: user.id, catalogId, fileName: body.fileName, fileBase64: body.fileBase64
    });
    json(response, 200, preview);
    return;
  }

  if (pathname === '/api/client-catalogs/import-confirm' && method === 'POST') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'إضافة مؤثرين إلى العروض متاحة للمدير والمحرر فقط.' }); return; }
    const body = await readJson(request);
    const preview = catalogImportPreviews.get(String(body.previewId || ''));
    if (!preview || preview.expiresAt <= Date.now() || preview.userId !== user.id
      || !['influencers', 'usernames'].includes(preview.mode)) {
      json(response, 410, { error: 'انتهت صلاحية المعاينة؛ أعد رفع الملف.' }); return;
    }
    if (preview.catalogId && !database.prepare('SELECT id FROM client_catalogs WHERE id = ?').get(preview.catalogId)) {
      catalogImportPreviews.delete(String(body.previewId));
      json(response, 404, { error: 'عرض العملاء غير موجود.' });
      return;
    }
    if (body.resolutions !== undefined && !Array.isArray(body.resolutions)) {
      json(response, 400, { error: 'اختيارات الصفوف الملتبسة غير صالحة.' });
      return;
    }
    const resolutions = body.resolutions || [];
    if (resolutions.length > 5000) {
      json(response, 400, { error: 'تجاوز عدد اختيارات الصفوف الملتبسة الحد المسموح.' });
      return;
    }
    const resolvedAmbiguousIds = new Set();
    const resolvedRows = new Set();
    for (const resolution of resolutions) {
      const rowNumber = Number(resolution?.rowNumber);
      const influencerId = String(resolution?.influencerId || '');
      const row = preview.rows.find((item) => item.rowNumber === rowNumber && item.status === 'ambiguous');
      if (!Number.isSafeInteger(rowNumber) || !row || resolvedRows.has(rowNumber)
        || !row.candidateAccounts.some((account) => account.candidateId === influencerId)) {
        json(response, 400, { error: 'اختيار المؤثر يجب أن يكون من المرشحين الظاهرين للصف الملتبس نفسه.' });
        return;
      }
      resolvedRows.add(rowNumber);
      resolvedAmbiguousIds.add(influencerId);
      row.resolvedInfluencerId = influencerId;
      row.resolutionSource = influencerId === row.autoSelectedInfluencerId ? 'automatic' : 'manual';
    }
    let autoResolvedAmbiguous = 0;
    const unresolvedRows = [];
    for (const row of preview.rows.filter((item) => item.status === 'ambiguous')) {
      if (resolvedRows.has(row.rowNumber)) {
        if (row.resolutionSource === 'automatic') autoResolvedAmbiguous += 1;
        continue;
      }
      unresolvedRows.push(row.rowNumber);
    }
    const matchedIds = [...new Set(preview.rows
      .filter((row) => ['matched', 'invalid'].includes(row.status) && row.influencerId)
      .map((row) => row.influencerId))];
    const alreadyInOfferIds = [...new Set(preview.rows
      .filter((row) => row.status === 'already-in-offer' && row.influencerId)
      .map((row) => row.influencerId))];
    const influencerIds = [...new Set([...matchedIds, ...alreadyInOfferIds, ...resolvedAmbiguousIds])];
    const existingOfferIds = new Set(preview.catalogId
      ? database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ?')
        .all(preview.catalogId).map((row) => row.influencer_id)
      : []);
    const added = influencerIds.filter((id) => !existingOfferIds.has(id)).length;
    const alreadyInOffer = influencerIds.length - added;
    if (unresolvedRows.length) {
      json(response, 200, {
        influencerIds,
        added,
        alreadyInOffer,
        resolvedAmbiguous: resolvedRows.size,
        autoResolvedAmbiguous,
        unresolvedRows,
        requiresResolution: true
      });
      return;
    }
    catalogImportPreviews.delete(String(body.previewId));
    json(response, 200, {
      influencerIds,
      added,
      alreadyInOffer,
      resolvedAmbiguous: resolvedRows.size,
      autoResolvedAmbiguous
    });
    return;
  }

  const catalogInfluencerMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})\/influencers$/);
  if (catalogInfluencerMatch && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'عرض أعضاء القائمة متاح للمدير والمحرر.' }); return; }
    const catalogId = catalogInfluencerMatch[1];
    const catalog = database.prepare(`SELECT id, offer_type AS offerType, expires_at AS expiresAt
      FROM client_catalogs WHERE id = ?`).get(catalogId);
    if (!catalog) {
      json(response, 404, { error: 'عرض العملاء غير موجود.' }); return;
    }
    const influencerIds = database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ? ORDER BY position')
      .all(catalogId).map((row) => row.influencer_id);
    const records = getInfluencersByIds(influencerIds).rows;
    const accountVisibility = Object.fromEntries(records.map((record) => [
      record.id, catalogAccountVisibilityMap(catalogId, record.id, record)
    ]));
    const visitSchedules = catalog.offerType === 'visits'
      ? Object.fromEntries(database.prepare(`SELECT influencer_id AS influencerId,
          visit_date AS visitDate, start_time AS startTime, end_time AS endTime, place_name AS placeName,
          visit_branch AS branch, visit_city AS city, visit_details AS details
        FROM client_offer_visits WHERE offer_id = ?
        ORDER BY CASE WHEN visit_date <> '' AND start_time <> '' THEN 0 ELSE 1 END,
          visit_date, start_time`).all(catalogId)
        .map((visit) => [visit.influencerId, visit]))
      : {};
    const deliveryDetails = catalog.offerType === 'delivery'
      ? Object.fromEntries(database.prepare(`SELECT coi.influencer_id AS influencerId,
          COALESCE(cod.recipient_name, '') AS recipientName,
          COALESCE(cod.contact_phone, '') AS contactPhone,
          COALESCE(cod.map_url, '') AS mapUrl,
          COALESCE(cod.national_address, '') AS nationalAddress,
          COALESCE(cod.street, '') AS street,
          COALESCE(cod.city, '') AS city,
          COALESCE(cod.gift, '') AS gift
        FROM client_offer_influencers coi
        LEFT JOIN client_offer_delivery cod ON cod.offer_influencer_id = coi.id
        WHERE coi.offer_id = ? ORDER BY coi.position`).all(catalogId)
        .map(({ influencerId, ...details }) => [influencerId, details]))
      : {};
    json(response, 200, { influencerIds, accountVisibility, visitSchedules, deliveryDetails });
    return;
  }

  const catalogMemberRemovalMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})\/influencers\/([a-f0-9]{32})$/);
  if (catalogMemberRemovalMatch && method === 'DELETE') {
    if (!canManageData(user)) { json(response, 403, { error: 'إزالة مؤثر من العرض متاحة للمدير والمحرر.' }); return; }
    const [, catalogId, influencerId] = catalogMemberRemovalMatch;
    if (!database.prepare('SELECT id FROM client_catalogs WHERE id = ?').get(catalogId)) {
      json(response, 404, { error: 'عرض العملاء غير موجود.' }); return;
    }
    database.exec('BEGIN IMMEDIATE');
    try {
      removeClientCatalogMember(catalogId, influencerId);
      const now = new Date().toISOString();
      database.prepare('UPDATE client_catalogs SET updated_at = ? WHERE id = ?').run(now, catalogId);
      database.prepare('UPDATE client_offers SET updated_at = ? WHERE id = ?').run(now, catalogId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { ok: true, catalog: clientCatalogSummaries().find((item) => item.id === catalogId) });
    return;
  }

  if (catalogInfluencerMatch && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'إضافة مؤثرين إلى العرض متاحة للمدير والمحرر.' }); return; }
    const catalogId = catalogInfluencerMatch[1];
    const catalog = database.prepare(`SELECT id, offer_type AS offerType, expires_at AS expiresAt
      FROM client_catalogs WHERE id = ?`).get(catalogId);
    if (!catalog) {
      json(response, 404, { error: 'عرض العملاء غير موجود.' }); return;
    }
    const body = await readJson(request);
    if (!Array.isArray(body.influencerIds) || body.influencerIds.length > 5000
      || (body.removeInfluencerIds !== undefined
        && (!Array.isArray(body.removeInfluencerIds) || body.removeInfluencerIds.length > 5000))) {
      json(response, 400, { error: 'قائمة المؤثرين غير صالحة أو تتجاوز 5000 سجل.' }); return;
    }
    const influencerIds = [...new Set(body.influencerIds.filter((id) => typeof id === 'string'))];
    const removeInfluencerIds = [...new Set((body.removeInfluencerIds || []).filter((id) => typeof id === 'string'))];
    if (!influencerIds.length && !removeInfluencerIds.length) {
      json(response, 400, { error: 'اختر مؤثرًا واحدًا على الأقل.' }); return;
    }
    if (influencerIds.some((id) => removeInfluencerIds.includes(id))) {
      json(response, 400, { error: 'لا يمكن إضافة المؤثر وإزالته في الطلب نفسه.' }); return;
    }
    const found = getInfluencersByIds(influencerIds);
    if (found.missingIds.length) { json(response, 400, { error: 'تعذر العثور على بعض المؤثرين المختارين؛ لم تتم إضافة أي مؤثر.' }); return; }
    let accountVisibility;
    try { accountVisibility = validateCatalogAccountVisibility(body.accountVisibility, influencerIds, found.rows); }
    catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    let visitAssignments = [];
    if (body.visits !== undefined) {
      if (catalog.offerType !== 'visits' || !Array.isArray(body.visits)) {
        json(response, 400, { error: 'تفاصيل الجدولة متاحة فقط لعروض الزيارات.' }); return;
      }
      const visitIds = new Set();
      try {
        visitAssignments = body.visits.map((visit) => {
          const influencerId = String(visit?.influencerId || '');
          if (!influencerIds.includes(influencerId) || visitIds.has(influencerId)) {
            throw Object.assign(new Error('تتضمن الجدولة مؤثرًا غير محدد أو مكررًا.'), { status: 400 });
          }
          visitIds.add(influencerId);
          return { influencerId, ...normalizeClientOfferVisit(visit) };
        });
      } catch (error) {
        json(response, error.status || 400, { error: error.message }); return;
      }
    }
    let deliveryAssignments = [];
    if (body.delivery !== undefined) {
      if (catalog.offerType !== 'delivery' || !Array.isArray(body.delivery)) {
        json(response, 400, { error: 'تفاصيل التوصيل متاحة فقط لعروض التوصيل.' }); return;
      }
      const deliveryIds = new Set();
      try {
        deliveryAssignments = body.delivery.map((delivery) => {
          const influencerId = String(delivery?.influencerId || '');
          if (!influencerIds.includes(influencerId) || deliveryIds.has(influencerId)) {
            throw Object.assign(new Error('تتضمن تفاصيل التوصيل مؤثرًا غير محدد أو مكررًا.'), { status: 400 });
          }
          deliveryIds.add(influencerId);
          const fields = {
            recipientName: 100, contactPhone: 40, mapUrl: 500, nationalAddress: 500,
            street: 500, city: 100, gift: 2000
          };
          const normalized = { influencerId };
          for (const [field, maxLength] of Object.entries(fields)) {
            const value = delivery[field] == null ? '' : delivery[field];
            if (typeof value !== 'string' || value.trim().length > maxLength) {
              throw Object.assign(new Error('تتضمن تفاصيل التوصيل قيمة غير صالحة أو أطول من المسموح.'), { status: 400 });
            }
            normalized[field] = value.trim();
          }
          return normalized;
        });
      } catch (error) {
        json(response, error.status || 400, { error: error.message }); return;
      }
    }
    const existingOrderedIds = database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ? ORDER BY position')
      .all(catalogId).map((row) => row.influencer_id);
    const existingIds = new Set(existingOrderedIds);
    if (removeInfluencerIds.some((id) => !existingIds.has(id))) {
      json(response, 400, { error: 'لا يمكن إزالة مؤثر غير موجود في هذا العرض.' }); return;
    }
    let position = Number(database.prepare('SELECT COALESCE(MAX(position), -1) AS position FROM client_catalog_items WHERE catalog_id = ?').get(catalogId).position) + 1;
    let added = 0;
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      let removed = 0;
      for (const influencerId of removeInfluencerIds) {
        removed += removeClientCatalogMember(catalogId, influencerId);
      }
      const insert = database.prepare('INSERT OR IGNORE INTO client_catalog_items (catalog_id, influencer_id, position) VALUES (?, ?, ?)');
      for (const influencerId of influencerIds) {
        if (existingIds.has(influencerId)) continue;
        if (insert.run(catalogId, influencerId, position).changes) { added += 1; position += 1; }
      }
      const completeSelection = existingOrderedIds.every((id) =>
        influencerIds.includes(id) || removeInfluencerIds.includes(id));
      const orderedIds = completeSelection
        ? influencerIds
        : [
          ...existingOrderedIds.filter((id) => !removeInfluencerIds.includes(id)),
          ...influencerIds.filter((id) => !existingIds.has(id))
        ];
      const updatePosition = database.prepare('UPDATE client_catalog_items SET position = ? WHERE catalog_id = ? AND influencer_id = ?');
      orderedIds.forEach((id, index) => updatePosition.run(index, catalogId, id));
      const catalogMembers = database.prepare(`SELECT influencer_id AS influencerId, position
        FROM client_catalog_items WHERE catalog_id = ? ORDER BY position`).all(catalogId);
      const insertMember = database.prepare(`INSERT OR IGNORE INTO client_offer_influencers
        (id,offer_id,influencer_id,position,created_at) VALUES (?,?,?,?,?)`);
      const updateMemberPosition = database.prepare('UPDATE client_offer_influencers SET position = ? WHERE offer_id = ? AND influencer_id = ?');
      for (const member of catalogMembers) {
        insertMember.run(`${catalogId}:${member.influencerId}`, catalogId,
          member.influencerId, member.position, now);
        updateMemberPosition.run(member.position, catalogId, member.influencerId);
      }
      for (const visit of visitAssignments) {
        saveClientOfferVisit(catalogId, visit.influencerId, visit, now);
      }
      const saveDelivery = database.prepare(`INSERT INTO client_offer_delivery
        (offer_influencer_id,recipient_name,contact_phone,map_url,national_address,street,city,gift,
         show_to_client,expires_on,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,1,?,?,?)
        ON CONFLICT(offer_influencer_id) DO UPDATE SET
          recipient_name=excluded.recipient_name, contact_phone=excluded.contact_phone,
          map_url=excluded.map_url, national_address=excluded.national_address,
          street=excluded.street, city=excluded.city, gift=excluded.gift,
          updated_at=excluded.updated_at`);
      for (const delivery of deliveryAssignments) {
        saveDelivery.run(`${catalogId}:${delivery.influencerId}`, delivery.recipientName,
          delivery.contactPhone, delivery.mapUrl, delivery.nationalAddress, delivery.street,
          delivery.city, delivery.gift, catalog.expiresAt, now, now);
      }
      saveCatalogAccountVisibility(catalogId, accountVisibility, found.rows);
      database.prepare('UPDATE client_catalogs SET updated_at = ? WHERE id = ?').run(now, catalogId);
      database.prepare('UPDATE client_offers SET updated_at = ? WHERE id = ?').run(now, catalogId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, {
      added, removed: removeInfluencerIds.length, alreadyInOffer: influencerIds.length - added,
      catalog: clientCatalogSummaries().find((item) => item.id === catalogId)
    });
    return;
  }

  const catalogExportMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})\/export$/);
  if (catalogExportMatch && method === 'POST') {
    const body = await readJson(request);
    const confirmation = await verifySensitiveConfirmation(request, user, body);
    if (!confirmation.ok) { json(response, confirmation.status, { error: confirmation.error }); return; }
    const catalogId = catalogExportMatch[1];
    const catalog = database.prepare(`SELECT id, offer_name AS offerName, client_name AS clientName,
      company_name AS companyName FROM client_catalogs WHERE id = ?`).get(catalogId);
    if (!catalog) { json(response, 404, { error: 'عرض العملاء غير موجود.' }); return; }
    const scope = body.scope || 'approved';
    if (!['approved', 'all'].includes(scope)) { json(response, 400, { error: 'نطاق التصدير غير صالح.' }); return; }
    const rows = database.prepare(`SELECT i.id AS influencerId, i.record_json AS recordJson,
        COALESCE(d.decision, 'pending') AS decision, COALESCE(d.created_at, '') AS decisionDate
      FROM client_catalog_items ci
      JOIN influencers i ON i.id = ci.influencer_id
      LEFT JOIN client_catalog_decisions d ON d.catalog_id = ci.catalog_id AND d.influencer_id = ci.influencer_id
      WHERE ci.catalog_id = ? ${scope === 'approved' ? "AND d.decision = 'accepted'" : ''}
      ORDER BY ci.position`).all(catalogId).map((row) => {
      const record = JSON.parse(row.recordJson);
      const platform = String(record['Best Platform'] || '');
      const followerField = platform === 'TikTok' ? 'Followers Count T' : platform === 'Snapchat' ? 'Followers Count S' : 'Followers Count I';
      const usernameField = platform === 'TikTok' ? 'Username T' : platform === 'Snapchat' ? 'Username' : 'Username I';
      return {
        'Influencer ID': row.influencerId,
        'اسم المؤثر': String(record.Name || ''),
        'اسم المستخدم': String(record.Main_Username || record[usernameField] || ''),
        'المنصة': platform,
        'المدينة': String(record.City || ''),
        'عدد المتابعين': String(record[followerField] || ''),
        'حالة القرار': row.decision,
        'تاريخ القرار': row.decisionDate
      };
    });
    json(response, 200, { catalog: { ...catalog, id: catalogId }, scope, rows });
    return;
  }

  if (pathname === '/api/client-catalogs' && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'تجهيز عروض العملاء متاح للمدير والمحرر.' }); return; }
    const body = await readJson(request);
    const clientName = String(body.clientName || '').trim();
    const companyName = String(body.companyName || '').trim();
    const offerName = String(body.offerName || companyName).trim();
    const offerStatus = String(body.offerStatus || 'published');
    const brandId = String(body.brandId || '');
    const offerType = String(body.offerType || 'prospective');
    let campaignId;
    try { campaignId = validateCatalogCampaignId(body.campaignId); }
    catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    if (!['prospective', 'visits', 'delivery'].includes(offerType)) {
      json(response, 400, { error: 'نوع عرض العملاء غير صالح.' }); return;
    }
    const brand = getBrandSettings(brandId);
    let expiresAt;
    try { expiresAt = normalizeCatalogExpiry(body.expiresAt); }
    catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    if (!brand) { json(response, 400, { error: 'اختر هوية تجارية صالحة قبل إنشاء العرض.' }); return; }
    if (!['draft', 'published', 'archived'].includes(offerStatus)) { json(response, 400, { error: 'حالة العرض غير صالحة.' }); return; }
    const influencerIds = Array.isArray(body.influencerIds) ? [...new Set(body.influencerIds.filter((id) => typeof id === 'string'))] : [];
    const details = body.details && typeof body.details === 'object' ? body.details : {};
    const showCity = asBoolean(body.showCity, true);
    const showCategory = asBoolean(body.showCategory, true);
    const showDetails = asBoolean(body.showDetails, false);
    const showCompanyWork = asBoolean(body.showCompanyWork, false);
    const workVideoIds = validateCompanyWorkVideoIds(body.workVideoIds || []);
    if (brandId === 'ryfaq' && (showCompanyWork || workVideoIds.length)) {
      json(response, 400, { error: 'مكتبة أعمال فكرتك غير متاحة في عروض رفاق.' }); return;
    }
    if (clientName.length > 100 || !companyName || companyName.length > 150 || !offerName || offerName.length > 150) {
      json(response, 400, { error: 'أدخل اسم العرض والشركة، واجعل اسم العميل ضمن 100 حرف عند استخدامه.' });
      return;
    }
    if (!influencerIds.length) {
      json(response, 400, { error: 'اختر مؤثرًا واحدًا على الأقل.' });
      return;
    }
    const found = getInfluencersByIds(influencerIds);
    if (found.missingIds.length) { json(response, 400, { error: 'بعض المؤثرين المحددين لم يعودوا موجودين.' }); return; }
    const visitAssignments = new Map();
    if (offerType === 'visits') {
      if (details.visits !== undefined && !Array.isArray(details.visits)) {
        json(response, 400, { error: 'قائمة مواعيد الزيارات غير صالحة.' }); return;
      }
      try {
        for (const visit of details.visits || []) {
          const influencerId = String(visit?.influencerId || '');
          if (!influencerIds.includes(influencerId) || visitAssignments.has(influencerId)) {
            throw Object.assign(new Error('تتضمن الجدولة مؤثرًا غير محدد أو مكررًا.'), { status: 400 });
          }
          visitAssignments.set(influencerId, normalizeClientOfferVisit(visit));
        }
      } catch (error) {
        json(response, error.status || 400, { error: error.message }); return;
      }
    }
    const catalogId = randomBytes(16).toString('hex');
    const token = offerStatus === 'published' ? randomBytes(32).toString('base64url') : '';
    const tokenCiphertext = token ? encryptLinkToken(token) : null;
    const tokenDigest = token ? tokenHash(token) : tokenHash(randomBytes(32).toString('base64url'));
    let accountVisibility;
    try { accountVisibility = validateCatalogAccountVisibility(body.accountVisibility, influencerIds, found.rows); }
    catch (error) { json(response, error.status || 400, { error: error.message }); return; }
    database.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO client_catalogs
        (id, token_hash, link_ciphertext, client_name, company_name, offer_name, offer_status,
         show_city, show_category, show_details, show_company_work, expires_at, active, link_status, created_at, updated_at,
         brand_id, brand_snapshot_json, offer_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)` )
        .run(catalogId, tokenDigest, tokenCiphertext, clientName, companyName, offerName, offerStatus,
          Number(showCity), Number(showCategory), Number(showDetails), Number(showCompanyWork), expiresAt,
          token ? 'active' : null, now, now,
          brandId, JSON.stringify(brand), offerType);
      saveCatalogCampaignLink(catalogId, campaignId, now);
      const insertItem = database.prepare('INSERT INTO client_catalog_items (catalog_id, influencer_id, position) VALUES (?, ?, ?)');
      influencerIds.forEach((id, position) => insertItem.run(catalogId, id, position));
      database.prepare(`INSERT OR IGNORE INTO client_offers
        (id,type,title,client_name,company_name,brand_id,brand_snapshot_json,status,expires_on,
         public_token_hash,public_link_ciphertext,token_issued_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(catalogId, offerType, offerName, clientName,
          companyName, brandId, JSON.stringify(brand),
          offerStatus === 'draft' ? 'draft' : 'published', expiresAt,
          token ? tokenDigest : null, tokenCiphertext, token ? now : null, now, now);
      const insertUnifiedMember = database.prepare(`INSERT OR IGNORE INTO client_offer_influencers
        (id,offer_id,influencer_id,position,created_at) VALUES (?,?,?,?,?)`);
      influencerIds.forEach((id, position) =>
        insertUnifiedMember.run(`${catalogId}:${id}`, catalogId, id, position, now));
      if (offerType === 'visits') {
        for (const influencerId of influencerIds) {
          saveClientOfferVisit(catalogId, influencerId,
            visitAssignments.get(influencerId) || normalizeClientOfferVisit(), now);
        }
      }
      if (offerType === 'delivery' && Array.isArray(details.delivery)) {
        const insertDelivery = database.prepare(`INSERT OR REPLACE INTO client_offer_delivery
          (offer_influencer_id,recipient_name,contact_phone,map_url,national_address,street,city,gift,
           show_to_client,expires_on,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const delivery of details.delivery) {
          if (!influencerIds.includes(delivery.influencerId)) continue;
          insertDelivery.run(`${catalogId}:${delivery.influencerId}`,
            String(delivery.recipientName || '').trim(),
            String(delivery.contactPhone || '').trim(),
            String(delivery.mapUrl || '').trim(),
            String(delivery.nationalAddress || '').trim(),
            String(delivery.street || '').trim(),
            String(delivery.city || '').trim(),
            String(delivery.gift || '').trim(),
            1, expiresAt, now, now);
        }
      }
      if (token) {
        database.prepare(`INSERT OR IGNORE INTO client_offer_legacy_links
          (id,legacy_kind,legacy_record_id,legacy_token_hash,offer_id,legacy_path,created_at)
          VALUES (?,?,?,?,?,?,?)`).run(randomBytes(16).toString('hex'), 'client_catalog',
          catalogId, tokenDigest, catalogId, '/client/', now);
      }
      saveCatalogAccountVisibility(catalogId, accountVisibility, found.rows);
      const insertVideo = database.prepare('INSERT INTO client_catalog_work_videos (catalog_id, video_id, position) VALUES (?, ?, ?)');
      workVideoIds.forEach((id, position) => insertVideo.run(catalogId, id, position));
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    const catalog = clientCatalogSummaries().find((item) => item.id === catalogId);
    json(response, 201, token ? { catalog, url: publicLink(`/offer/${token}`) } : { catalog, linkIssued: false });
    return;
  }

  const showcasePreviewMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})\/showcase-preview$/);
  if (showcasePreviewMatch && method === 'GET') {
    if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'معاينة عرض العميل متاحة للفريق فقط.' }); return; }
    const catalog = database.prepare(`SELECT id, offer_name AS title, client_name AS clientName,
        company_name AS companyName, active, offer_status AS offerStatus
      FROM client_catalogs WHERE id = ?`).get(showcasePreviewMatch[1]);
    if (!catalog) { json(response, 404, { error: 'عرض العميل غير موجود.' }); return; }
    const total = Number(database.prepare('SELECT COUNT(*) AS count FROM client_catalog_items WHERE catalog_id = ?').get(catalog.id).count);
    if (total > 1000) { json(response, 413, { error: 'قسّم العرض إلى قوائم أصغر لمعاينته.' }); return; }
    const items = database.prepare(`SELECT i.id, i.record_json FROM client_catalog_items ci
      JOIN influencers i ON i.id = ci.influencer_id
      WHERE ci.catalog_id = ? ORDER BY ci.position`).all(catalog.id).map((row) => {
      const record = JSON.parse(row.record_json || '{}');
      return {
        id: row.id,
        ...clientShowcaseRecord(record, {}, catalogAccountVisibilityMap(catalog.id, row.id, record))
      };
    });
    json(response, 200, {
      client: { clientName: catalog.clientName, companyName: catalog.companyName },
      list: { id: catalog.id, title: catalog.title, companyName: catalog.companyName, total },
      categories: [...new Set(items.flatMap((item) => item.categories))].sort(),
      cities: [...new Set(items.map((item) => item.city).filter(Boolean))].sort(),
      items
    });
    return;
  }

  const clientCatalogMatch = pathname.match(/^\/api\/client-catalogs\/([a-f0-9]{32})(?:\/(link|link-status))?$/);
  if (clientCatalogMatch && (method === 'GET' || method === 'PATCH' || method === 'POST' || method === 'DELETE')) {
    if (!canManageData(user)) { json(response, 403, { error: 'إدارة عروض العملاء متاحة للمدير والمحرر.' }); return; }
    const [, catalogId, action] = clientCatalogMatch;
    const existing = database.prepare(`SELECT id, offer_status AS offerStatus,
      link_ciphertext AS linkCiphertext, link_status AS linkStatus, active
      FROM client_catalogs WHERE id = ?`).get(catalogId);
    if (!existing) { json(response, 404, { error: 'عرض العميل غير موجود.' }); return; }
    if (method === 'GET' && action === 'link') {
      if (!existing.linkCiphertext || existing.linkStatus === 'cancelled') {
        json(response, 409, { error: 'هذا رابط قديم لا يمكن نسخه بعد الترقية. أعد إصدار الرابط صراحةً؛ سيبقى الرابط الحالي صالحًا حتى نجاح الإصدار.' });
        return;
      }
      const token = decryptLinkToken(existing.linkCiphertext);
      json(response, 200, { url: publicLink(`/offer/${token}`), linkStatus: existing.linkStatus || 'active' });
      return;
    }
    if (method === 'PATCH' && action === 'link-status') {
      const body = await readJson(request);
      const linkStatus = String(body.linkStatus || '');
      if (!['active', 'paused', 'cancelled'].includes(linkStatus)) {
        json(response, 400, { error: 'حالة الرابط غير صالحة.' });
        return;
      }
      if (linkStatus === 'active' && (!existing.linkCiphertext || existing.linkStatus === 'cancelled')) {
        json(response, 409, { error: 'أصدر رابطًا جديدًا قبل إعادة التفعيل.' });
        return;
      }
      if (linkStatus === 'active' && existing.offerStatus !== 'published') {
        json(response, 409, { error: 'انشر العرض قبل تفعيل رابطه.' });
        return;
      }
      if (linkStatus === 'paused' && !existing.linkCiphertext) {
        json(response, 409, { error: 'لا يوجد رابط لإيقافه مؤقتًا.' });
        return;
      }
      const now = new Date().toISOString();
      const revokedHash = linkStatus === 'cancelled' ? tokenHash(randomBytes(32).toString('base64url')) : null;
      database.prepare(`UPDATE client_catalogs SET link_status = ?, active = ?,
        token_hash = COALESCE(?, token_hash), link_ciphertext = CASE WHEN ? = 'cancelled' THEN NULL ELSE link_ciphertext END,
        updated_at = ? WHERE id = ?`)
        .run(linkStatus, Number(linkStatus === 'active'), revokedHash, linkStatus, now, catalogId);
      json(response, 200, { catalog: clientCatalogSummaries().find((item) => item.id === catalogId) });
      return;
    }
    if (method === 'PATCH' && !action) {
      const body = await readJson(request);
      const updates = [];
      const values = [];
      let issuedUrl = '';
      let campaignIdUpdate;
      if (body.campaignId !== undefined) {
        try { campaignIdUpdate = validateCatalogCampaignId(body.campaignId); }
        catch (error) { json(response, error.status || 400, { error: error.message }); return; }
      }
      if (body.offerName !== undefined) {
        const offerName = String(body.offerName || '').trim();
        if (!offerName || offerName.length > 150) { json(response, 400, { error: 'اسم العرض مطلوب وبحد أقصى 150 حرفًا.' }); return; }
        updates.push('offer_name = ?'); values.push(offerName);
      }
      if (body.clientName !== undefined) {
        const clientName = String(body.clientName || '').trim();
        if (clientName.length > 100) { json(response, 400, { error: 'اسم العميل يتجاوز 100 حرف.' }); return; }
        updates.push('client_name = ?'); values.push(clientName);
      }
      if (body.companyName !== undefined) {
        const companyName = String(body.companyName || '').trim();
        if (!companyName || companyName.length > 150) { json(response, 400, { error: 'اسم الشركة مطلوب وبحد أقصى 150 حرفًا.' }); return; }
        updates.push('company_name = ?'); values.push(companyName);
      }
      if (body.offerStatus !== undefined) {
        if (!['draft', 'published', 'archived'].includes(body.offerStatus)) { json(response, 400, { error: 'حالة العرض غير صالحة.' }); return; }
        updates.push('offer_status = ?'); values.push(body.offerStatus);
        if (body.offerStatus !== 'published' && existing.linkStatus === 'active') {
          updates.push('active = 0', "link_status = 'paused'");
        }
        if (body.offerStatus === 'published' && existing.offerStatus !== 'published'
          && !existing.linkCiphertext && existing.linkStatus !== 'cancelled') {
          const token = randomBytes(32).toString('base64url');
          const linkCiphertext = encryptLinkToken(token);
          updates.push('token_hash = ?', 'link_ciphertext = ?', 'link_status = ?', 'active = 1');
          values.push(tokenHash(token), linkCiphertext, 'active');
          issuedUrl = `/offer/${token}`;
        }
      }
      if (body.expiresAt !== undefined) {
        let expiresAt;
        try { expiresAt = normalizeCatalogExpiry(body.expiresAt); }
        catch (error) { json(response, error.status || 400, { error: error.message }); return; }
        updates.push('expires_at = ?'); values.push(expiresAt);
      }
      if (body.influencerIds !== undefined) {
        if (!Array.isArray(body.influencerIds)) { json(response, 400, { error: 'قائمة المؤثرين غير صالحة.' }); return; }
        const influencerIds = [...new Set(body.influencerIds.filter((id) => typeof id === 'string'))];
        const found = getInfluencersByIds(influencerIds);
        if (found.missingIds.length) {
          json(response, 400, { error: 'تعذر العثور على بعض المؤثرين؛ لم يتم تغيير العرض.' }); return;
        }
        const existingIds = database.prepare('SELECT influencer_id FROM client_catalog_items WHERE catalog_id = ? ORDER BY position')
          .all(catalogId).map((row) => row.influencer_id);
        const knownIds = new Set(existingIds);
        const orderedIds = [...influencerIds, ...existingIds.filter((id) => !influencerIds.includes(id))];
        const allFound = getInfluencersByIds(orderedIds);
        let accountVisibility;
        try { accountVisibility = validateCatalogAccountVisibility(body.accountVisibility, orderedIds, allFound.rows); }
        catch (error) { json(response, error.status || 400, { error: error.message }); return; }
        database.exec('BEGIN IMMEDIATE');
        try {
          database.prepare(`UPDATE client_catalogs SET ${updates.length ? `${updates.join(', ')}, ` : ''}updated_at = ? WHERE id = ?`)
            .run(...values, new Date().toISOString(), catalogId);
          const insertItem = database.prepare('INSERT INTO client_catalog_items (catalog_id, influencer_id, position) VALUES (?, ?, ?)');
          const updatePosition = database.prepare('UPDATE client_catalog_items SET position = ? WHERE catalog_id = ? AND influencer_id = ?');
          orderedIds.forEach((id, position) => {
            if (knownIds.has(id)) updatePosition.run(position, catalogId, id);
            else insertItem.run(catalogId, id, position);
          });
          saveCatalogAccountVisibility(catalogId, accountVisibility, allFound.rows);
          if (campaignIdUpdate !== undefined) saveCatalogCampaignLink(catalogId, campaignIdUpdate, new Date().toISOString());
          database.exec('COMMIT');
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
        json(response, 200, { catalog: clientCatalogSummaries().find((item) => item.id === catalogId) });
        return;
      }
      if (body.active !== undefined) {
        const activeValue = asBoolean(body.active, null);
        if (activeValue !== null) {
          if (activeValue && (!existing.linkCiphertext || existing.linkStatus === 'cancelled')) {
            json(response, 409, { error: 'أصدر رابطًا جديدًا قبل إعادة التفعيل.' }); return;
          }
          if (activeValue && (body.offerStatus || existing.offerStatus) !== 'published') {
            json(response, 409, { error: 'انشر العرض قبل تفعيل رابطه.' }); return;
          }
          updates.push('active = ?');
          values.push(Number(activeValue));
          if (existing.linkStatus !== 'cancelled' && existing.linkCiphertext) {
            updates.push("link_status = ?");
            values.push(activeValue ? 'active' : 'paused');
          }
        }
      }
      if (body.showCity !== undefined) {
        const cityValue = asBoolean(body.showCity, null);
        if (cityValue !== null) {
          updates.push('show_city = ?');
          values.push(Number(cityValue));
        }
      }
      if (body.showCategory !== undefined) {
        const categoryValue = asBoolean(body.showCategory, null);
        if (categoryValue !== null) {
          updates.push('show_category = ?');
          values.push(Number(categoryValue));
        }
      }
      if (body.showDetails !== undefined) {
        const detailsValue = asBoolean(body.showDetails, null);
        if (detailsValue !== null) {
          updates.push('show_details = ?');
          values.push(Number(detailsValue));
        }
      }
      if (body.showCompanyWork !== undefined) {
        const showWorkValue = asBoolean(body.showCompanyWork, null);
        if (showWorkValue === null) { json(response, 400, { error: 'خيار عرض أعمال فكرتك غير صالح.' }); return; }
        updates.push('show_company_work = ?');
        values.push(Number(showWorkValue));
      }
      let workVideoIds;
      if (body.workVideoIds !== undefined) {
        const retainedIds = database.prepare('SELECT video_id FROM client_catalog_work_videos WHERE catalog_id = ?')
          .all(catalogId).map((row) => row.video_id);
        workVideoIds = validateCompanyWorkVideoIds(body.workVideoIds, retainedIds);
      }
      if (!updates.length && workVideoIds === undefined && campaignIdUpdate === undefined) { json(response, 400, { error: 'حالة العرض أو إعداداته غير صالحة.' }); return; }
      updates.push('updated_at = ?'); values.push(new Date().toISOString());
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`UPDATE client_catalogs SET ${updates.join(', ')} WHERE id = ?`).run(...values, catalogId);
        if (workVideoIds !== undefined) {
          database.prepare('DELETE FROM client_catalog_work_videos WHERE catalog_id = ?').run(catalogId);
          const insertVideo = database.prepare('INSERT INTO client_catalog_work_videos (catalog_id, video_id, position) VALUES (?, ?, ?)');
          workVideoIds.forEach((id, position) => insertVideo.run(catalogId, id, position));
        }
        if (campaignIdUpdate !== undefined) saveCatalogCampaignLink(catalogId, campaignIdUpdate, new Date().toISOString());
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      json(response, 200, {
        catalog: clientCatalogSummaries().find((item) => item.id === catalogId),
        ...(issuedUrl ? { url: issuedUrl } : {})
      });
      return;
    }
    if (method === 'POST' && action === 'link') {
      const token = randomBytes(32).toString('base64url');
      const linkCiphertext = encryptLinkToken(token);
      database.prepare(`UPDATE client_catalogs SET token_hash = ?, link_ciphertext = ?,
        active = 1, offer_status = 'published', link_status = 'active', updated_at = ? WHERE id = ?`)
        .run(tokenHash(token), linkCiphertext, new Date().toISOString(), catalogId);
      json(response, 200, { url: publicLink(`/offer/${token}`) });
      return;
    }
    if (method === 'DELETE' && !action) {
      database.prepare('DELETE FROM client_catalogs WHERE id = ?').run(catalogId);
      json(response, 200, { ok: true });
      return;
    }
  }

  if (pathname === '/api/client-inquiries' && method === 'GET') {
    if (!canManageData(user)) { json(response, 403, { error: 'طلبات العملاء متاحة للمدير والمحرر.' }); return; }
    const inquiries = database.prepare(`
      SELECT q.id, q.customer_name AS customerName, q.customer_contact AS customerContact,
        q.created_at AS createdAt, c.client_name AS clientName, c.company_name AS companyName,
        json_extract(i.record_json, '$.Name') AS influencerName
      FROM client_inquiries q
      JOIN client_catalogs c ON c.id = q.catalog_id
      JOIN influencers i ON i.id = q.influencer_id
      ORDER BY q.created_at DESC
    `).all();
    json(response, 200, { inquiries });
    return;
  }

  const influencerMatch = pathname.match(/^\/api\/influencers\/([^/]+)$/);
  if (influencerMatch) {
    let id;
    try { id = decodeURIComponent(influencerMatch[1]); }
    catch { json(response, 400, { error: 'معرّف السجل غير صالح.' }); return; }
    if (method === 'PUT') {
      if (!requireRole(user, ['admin', 'editor'])) { json(response, 403, { error: 'صلاحيتك لا تسمح بتعديل السجلات.' }); return; }
      const exists = database.prepare('SELECT id, record_json, archived_at FROM influencers WHERE id = ?').get(id);
      if (!exists) { json(response, 404, { error: 'السجل غير موجود.' }); return; }
      if (exists.archived_at) { json(response, 409, { error: 'أعد السجل من الأرشيف قبل تعديله.' }); return; }
      const input = await readJson(request);
      const record = normalizePlatformUsernameFields(normalizeRecord(input));
      const previous = JSON.parse(exists.record_json);
      if (!Object.hasOwn(input, 'Influencer Status')) {
        record['Influencer Status'] = previous['Influencer Status'] === 'Inactive' ? 'Inactive' : 'Active';
      } else if (record['Influencer Status'] !== (previous['Influencer Status'] === 'Inactive' ? 'Inactive' : 'Active')) {
        json(response, 400, { error: 'غيّر الحالة من إجراء الحالة المؤكد لتسجيل السبب والتاريخ.' }); return;
      }
      const accountConflict = findChangedSocialAccountConflict(record, id, previous);
      if (accountConflict) {
        json(response, 409, {
          error: `حساب ${accountConflict.platform} مرتبط بالفعل بالمؤثر: ${accountConflict.influencerNames.join('، ') || accountConflict.influencerIds.join('، ')}؛ لم يتم تغيير الملكية.`,
          conflict: accountConflict
        });
        return;
      }
      const saved = saveInfluencer(id, record, { includeMainUsernameChange: true });
      json(response, 200, {
        record: saved.record,
        ...(saved.mainUsernameChange ? { mainUsernameChange: saved.mainUsernameChange } : {})
      });
      return;
    }
    if (method === 'DELETE') {
      if (!canManageData(user)) { json(response, 403, { error: 'حذف السجلات متاح للمدير والمحرر.' }); return; }
      database.exec('BEGIN IMMEDIATE');
      try {
        const existing = database.prepare('SELECT record_json, archived_at FROM influencers WHERE id = ?').get(id);
        if (!existing) { database.exec('ROLLBACK'); json(response, 404, { error: 'السجل غير موجود.' }); return; }
        if (existing.archived_at) { database.exec('ROLLBACK'); json(response, 409, { error: 'السجل مؤرشف بالفعل.' }); return; }
        const record = JSON.parse(existing.record_json);
        const previousStatus = record['Influencer Status'] === 'Inactive' ? 'Inactive' : 'Active';
        const previousWorkflow = normalizeWorkflow(record['Workflow Status']);
        const now = new Date().toISOString();
        record['Influencer Status'] = 'Inactive';
        record['Workflow Status'] = 'Archived';
        saveInfluencer(id, record, { deriveMainUsername: false });
        database.prepare(`UPDATE influencers SET archived_at = ?, archived_by = ?,
          archive_previous_status = ?, archive_previous_workflow = ? WHERE id = ?`)
          .run(now, user.username, previousStatus, previousWorkflow, id);
        database.prepare(`INSERT INTO influencer_status_history
          (id, influencer_id, previous_status, status, reason, actor_user_id, actor_username, changed_at)
          VALUES (?, ?, ?, 'Inactive', ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), id, previousStatus, 'تمت أرشفة السجل بطلب المدير مع الحفاظ على بياناته المرتبطة.',
            user.id, user.username, now);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      json(response, 200, { ok: true, archived: true });
      return;
    }
  }

  const influencerRestoreMatch = pathname.match(/^\/api\/influencers\/([^/]+)\/restore$/);
  if (influencerRestoreMatch && method === 'POST') {
    if (!canManageData(user)) { json(response, 403, { error: 'استعادة السجلات المؤرشفة متاحة للمدير والمحرر.' }); return; }
    const id = decodeURIComponent(influencerRestoreMatch[1]);
    database.exec('BEGIN IMMEDIATE');
    let restoredRecord;
    try {
      const existing = database.prepare(`SELECT record_json, archived_at, archive_previous_status,
          archive_previous_workflow FROM influencers WHERE id = ?`).get(id);
      if (!existing) { database.exec('ROLLBACK'); json(response, 404, { error: 'السجل غير موجود.' }); return; }
      if (!existing.archived_at) { database.exec('ROLLBACK'); json(response, 409, { error: 'السجل غير مؤرشف.' }); return; }
      const record = JSON.parse(existing.record_json);
      const previousStatus = record['Influencer Status'] === 'Inactive' ? 'Inactive' : 'Active';
      const restoredStatus = existing.archive_previous_status === 'Inactive' ? 'Inactive' : 'Active';
      record['Influencer Status'] = restoredStatus;
      record['Workflow Status'] = existing.archive_previous_workflow || 'new';
      saveInfluencer(id, record, { deriveMainUsername: false });
      database.prepare(`UPDATE influencers SET archived_at = NULL, archived_by = NULL WHERE id = ?`).run(id);
      const now = new Date().toISOString();
      if (previousStatus !== restoredStatus) {
        database.prepare(`INSERT INTO influencer_status_history
          (id, influencer_id, previous_status, status, reason, actor_user_id, actor_username, changed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(randomBytes(16).toString('hex'), id, previousStatus, restoredStatus, 'استعادة المعلن من الأرشيف.',
            user.id, user.username, now);
      }
      database.exec('COMMIT');
      restoredRecord = { ...record, id };
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    json(response, 200, { ok: true, record: restoredRecord });
      return;
  }

  if (pathname === '/api/users' && method === 'GET') {
    if (user.role !== 'admin') { json(response, 403, { error: 'إدارة المستخدمين متاحة للمدير فقط.' }); return; }
    const rows = database.prepare('SELECT id, username, role, active, created_at FROM users ORDER BY username COLLATE NOCASE').all();
    json(response, 200, { users: rows.map((row) => ({ ...userView(row), createdAt: row.created_at })) });
    return;
  }

  if (pathname === '/api/users' && method === 'POST') {
    if (user.role !== 'admin') { json(response, 403, { error: 'إدارة المستخدمين متاحة للمدير فقط.' }); return; }
    const body = await readJson(request);
    const username = normalizeUsername(body.username);
    const role = String(body.role || 'viewer');
    if (!validateUsername(username)) { json(response, 400, { error: 'اكتب اسم مستخدم من 3 إلى 32 حرفًا، باستخدام الحروف أو الأرقام أو المسافات أو إحدى العلامات: . _ -' }); return; }
    if (!roles.has(role)) { json(response, 400, { error: 'الدور المحدد غير صالح.' }); return; }
    if (!validatePassword(body.password)) { json(response, 400, { error: `كلمة المرور يجب أن تكون بين ${passwordMinLength} و${passwordMaxLength} أحرف.` }); return; }
    const credentials = await hashPassword(body.password);
    const newUser = { id: randomBytes(16).toString('hex'), username, role, active: 1 };
    try {
      database.prepare('INSERT INTO users (id, username, salt, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
        .run(newUser.id, username, credentials.salt, credentials.hash, role, new Date().toISOString());
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) { json(response, 409, { error: 'اسم المستخدم مستخدم بالفعل.' }); return; }
      throw error;
    }
    json(response, 201, { user: userView(newUser) });
    return;
  }

  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && method === 'DELETE' && user.role !== 'admin') {
    json(response, 403, { error: 'إدارة المستخدمين متاحة للمدير فقط.' });
    return;
  }
  if (userMatch && method === 'DELETE') {
    const id = decodeURIComponent(userMatch[1]);
    if (id === user.id) { json(response, 400, { error: 'لا يمكنك حذف حسابك أثناء استخدامه.' }); return; }
    database.exec('BEGIN IMMEDIATE');
    try {
      const target = database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id);
      if (!target) {
        database.exec('ROLLBACK');
        json(response, 404, { error: 'المستخدم غير موجود.' });
        return;
      }
      if (target.role === 'admin' && target.active) {
        const activeAdmins = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1").get().count;
        if (activeAdmins <= 1) {
          database.exec('ROLLBACK');
          json(response, 409, { error: 'يجب إبقاء مدير نشط واحد على الأقل.' });
          return;
        }
      }
      database.prepare('DELETE FROM users WHERE id = ?').run(id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    for (const [token, session] of sessions) if (session.userId === id) sessions.delete(token);
    json(response, 200, { ok: true });
    return;
  }
  if (userMatch && method === 'PUT') {
    if (user.role !== 'admin') { json(response, 403, { error: 'إدارة المستخدمين متاحة للمدير فقط.' }); return; }
    const id = decodeURIComponent(userMatch[1]);
    const target = database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id);
    if (!target) { json(response, 404, { error: 'المستخدم غير موجود.' }); return; }
    const body = await readJson(request);
    const nextRole = body.role === undefined ? target.role : String(body.role);
    const nextActive = body.active === undefined ? Boolean(target.active) : Boolean(body.active);
    if (!roles.has(nextRole)) { json(response, 400, { error: 'الدور المحدد غير صالح.' }); return; }
    if (id === user.id && !nextActive) { json(response, 400, { error: 'لا يمكنك تعطيل حسابك أثناء استخدامه.' }); return; }
    const activeAdmins = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1").get().count;
    if (target.role === 'admin' && target.active && (nextRole !== 'admin' || !nextActive) && activeAdmins <= 1) {
      json(response, 409, { error: 'يجب إبقاء مدير نشط واحد على الأقل.' });
      return;
    }
    if (body.password !== undefined && !validatePassword(body.password)) {
      json(response, 400, { error: `كلمة المرور الجديدة يجب أن تكون بين ${passwordMinLength} و${passwordMaxLength} أحرف.` });
      return;
    }
    if (body.password) {
      const credentials = await hashPassword(body.password);
      database.prepare('UPDATE users SET role = ?, active = ?, salt = ?, password_hash = ? WHERE id = ?')
        .run(nextRole, Number(nextActive), credentials.salt, credentials.hash, id);
      for (const [token, session] of sessions) if (session.userId === id) sessions.delete(token);
    } else {
      database.prepare('UPDATE users SET role = ?, active = ? WHERE id = ?').run(nextRole, Number(nextActive), id);
      if (!nextActive) for (const [token, session] of sessions) if (session.userId === id) sessions.delete(token);
    }
    const updated = database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id);
    json(response, 200, { user: userView(updated) });
    return;
  }

  json(response, 404, { error: 'المسار غير موجود.' });
}

async function handleRequest(request, response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://i.ytimg.com; frame-src https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self'");
  response.setHeader('Cache-Control', 'no-store');
  let url;
  try { url = new URL(request.url || '/', `http://${request.headers.host || '127.0.0.1'}`); }
  catch { json(response, 400, { error: 'عنوان الطلب غير صالح.' }); return; }

  if (request.method === 'GET' && url.pathname === '/health') {
    json(response, 200, { status: 'ok' });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/preflight-status') {
    const preflightUser = getSessionUser(request);
    if (!requireRole(preflightUser, ['admin'])) { json(response, preflightUser ? 403 : 401, { error: 'حالة الجاهزية متاحة للمدير فقط.' }); return; }
    const key = String(process.env.FIKRATAK_LINK_KEY || '').trim();
    const checks = [
      { name: 'مفتاح الروابط', ok: key.length >= 32, detail: key.length >= 32 ? 'مضبوط' : 'غير مضبوط' },
      { name: 'قاعدة البيانات', ok: existsSync(resolve(projectDir, 'data/fikratak.sqlite')) || existsSync(resolve(projectDir, 'data')), detail: 'SQLite جاهز للخادم' },
      { name: 'علم الاستيراد', ok: process.env.FIKRATAK_IMPORT_ENABLED !== '1', detail: process.env.FIKRATAK_IMPORT_ENABLED === '1' ? 'مفعّل للاختبار فقط' : 'مغلق افتراضيًا' },
      { name: 'القوالب والأصول', ok: ['offer.html','index.html','assets/offer.css','assets/offer.js','assets/cairo-arabic.woff2','influencer-template.csv'].every((file) => existsSync(resolve(projectDir, file))), detail: 'الملفات الأساسية موجودة' },
      { name: 'نسخة SQLite', ok: existsSync(resolve(projectDir, 'fikratak-copy.sqlite')) || existsSync('C:\\Users\\hp\\fikratak-private-backup-copy\\fikratak-copy.sqlite'), detail: 'نسخة الحماية متاحة' }
    ];
    json(response, 200, { ready: checks.every((check) => check.ok), checks });
    return;
  }

  const profileImageMatch = url.pathname.match(/^\/profile-images\/([a-f0-9]{32})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && profileImageMatch) {
    try {
      const [, influencerId] = profileImageMatch;
      const image = database.prepare(`SELECT mime_type AS mimeType, image_data AS imageData,
        content_hash AS contentHash FROM influencer_profile_images WHERE influencer_id = ?`).get(influencerId);
      if (!image) {
        const row = database.prepare('SELECT record_json AS recordJson FROM influencers WHERE id = ?').get(influencerId);
        const avatarName = {
          '/assets/avatars/female.svg': 'female.svg',
          '/assets/avatars/female-hijab.svg': 'female-hijab.svg',
          '/assets/avatars/male.svg': 'male.svg',
          '/assets/avatars/neutral.svg': 'neutral.svg'
        }[profilePlaceholderUrl(row ? JSON.parse(row.recordJson || '{}') : {})];
        if (!row || url.searchParams.has('v') || !avatarName) {
          throw Object.assign(new Error('Profile image was not found.'), { code: 'ENOENT' });
        }
        const content = await readFile(resolve(projectDir, 'assets', 'avatars', avatarName));
        response.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': content.length
        });
        response.end(request.method === 'HEAD' ? undefined : content);
        return;
      }
      if (url.searchParams.get('v') && url.searchParams.get('v') !== image.contentHash.slice(0, 12)) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('الصورة غير موجودة.');
        return;
      }
      const content = image.imageData;
      response.writeHead(200, {
        'Content-Type': image.mimeType, 'Content-Length': content.length,
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (error.code !== 'ENOENT') logFailure('Profile image could not be loaded', error);
      response.writeHead(error.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(error.code === 'ENOENT' ? 'الصورة غير موجودة.' : 'تعذر تحميل الصورة.');
    }
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    const releaseApiLock = await acquireApiRequestLock();
    const auditContext = {
      request, user: getSessionUser(request),
      before: auditEntitySnapshot(url.pathname), status: 500, value: null, extraHeaders: {}
    };
    const transactionRequired = request.method !== 'GET' && request.method !== 'HEAD'
      && url.pathname !== '/api/backups/create';
    const deferImportTransaction = transactionRequired && request.method === 'POST'
      && url.pathname === '/api/import';
    let transactionStarted = false;
    let auditAttempted = false;
    const startTransaction = () => {
      if (transactionStarted) return;
      executeDatabaseSql('BEGIN IMMEDIATE');
      apiTransaction = { savepoints: [] };
      transactionStarted = true;
    };
    auditContext.startTransaction = startTransaction;
    auditResponseContexts.set(response, auditContext);
    try {
      if (transactionRequired && !deferImportTransaction) startTransaction();
      try { await handleApi(request, response, url); }
      catch (error) {
        const socialAccountConflict = String(error.message).includes('social_account_conflict');
        const status = error.status || (socialAccountConflict || String(error.message).includes('UNIQUE') ? 409 : 500);
        if (status >= 500) logFailure('Request failed', error);
        auditContext.status = status;
        auditContext.value = {
          error: status === 500 ? 'حدث خطأ داخلي.'
            : socialAccountConflict ? 'هذا الحساب مرتبط بالفعل بمؤثر آخر؛ لم يتم تغيير الملكية.'
              : error.message
        };
      }
      if (response.headersSent || response.writableEnded) {
        if (transactionStarted) executeDatabaseSql('ROLLBACK');
        return;
      }
      auditResponseContexts.delete(response);
      if (transactionStarted && auditContext.status >= 200 && auditContext.status < 400) {
        if (apiTransaction.savepoints.length) throw new Error('Unclosed nested database transaction.');
        auditAttempted = true;
        recordAuditContext(auditContext);
        executeDatabaseSql('COMMIT');
        transactionStarted = false;
      } else {
        if (transactionStarted) {
          executeDatabaseSql('ROLLBACK');
          transactionStarted = false;
        }
        await restoreInfluencerExcelSnapshot(auditContext);
        auditAttempted = true;
        recordAuditContext(auditContext);
      }
    } catch (error) {
      if (transactionStarted) {
        try { executeDatabaseSql('ROLLBACK'); }
        catch (rollbackError) { logFailure('API transaction rollback failed', rollbackError); }
        transactionStarted = false;
      }
      try { await restoreInfluencerExcelSnapshot(auditContext); }
      catch (restoreError) { logFailure('Unconfirmed Excel backup rollback failed', restoreError); }
      logFailure('API transaction or audit persistence failed', error);
      if (url.pathname === '/api/backups/create'
        && typeof auditContext.value?.file === 'string'
        && /^fikratak-\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{6}\.sqlite$/.test(auditContext.value.file)) {
        try { await rm(resolve(backupDir, auditContext.value.file), { force: true }); }
        catch (cleanupError) { logFailure('Unconfirmed backup cleanup failed', cleanupError); }
      }
      auditContext.status = 503;
      auditContext.value = { error: 'تعذر إكمال العملية وتأكيد سجل التدقيق؛ لم يتم اعتماد تغييرات قاعدة البيانات.' };
      auditContext.extraHeaders = {};
      if (transactionRequired && !auditAttempted) {
        auditAttempted = true;
        try { recordAuditContext(auditContext); }
        catch (auditError) { logFailure('Failed API audit event could not be persisted', auditError); }
      }
    } finally {
      apiTransaction = null;
      auditResponseContexts.delete(response);
      releaseApiLock();
    }
    if (response.headersSent || response.writableEnded) return;
    response.writeHead(auditContext.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      ...auditContext.extraHeaders
    });
    response.end(JSON.stringify(auditContext.value ?? {}));
    return;
  }

  const campaignCheckinPage = url.pathname.match(/^\/campaign-checkin\/([A-Za-z0-9_-]{24,48})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && campaignCheckinPage) {
    const token = campaignCheckinPage[1];
    const content = Buffer.from(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تأكيد إجراء الحملة</title><style>body{font:16px system-ui,sans-serif;background:#eff7fb;color:#193c50;min-height:100vh;display:grid;place-items:center;margin:0}.card{width:min(92vw,460px);box-sizing:border-box;background:white;border:1px solid #d7e8f1;border-radius:18px;padding:28px;box-shadow:0 16px 48px #153d291a}h1{font-size:22px}.muted{color:#627887;line-height:1.8}button,select{min-height:42px;padding:0 12px;border:1px solid #cbdfe9;border-radius:8px;background:white;font:inherit}button{color:white;background:#2D82C4;border:0;cursor:pointer}#state{padding:14px;border-radius:10px;background:#edf6fa;line-height:1.8}.row{display:grid;gap:12px;margin-top:14px}</style><main class="card"><h1>تأكيد إجراء الحملة</h1><p class="muted">فتح رمز QR لا يسجل أي إجراء. سجّل الدخول بحساب إدارة ثم اختر الإجراء واضغط تأكيد.</p><div class="row"><label>الإجراء <select id="action"><option value="visit">تأكيد إتمام الزيارة</option><option value="coverage">تأكيد اكتمال التغطية</option></select></label><button id="confirm" type="button">تأكيد الإجراء</button><div id="state" role="status" aria-live="polite">لا توجد تغييرات مسجلة.</div><a href="/" target="_blank" rel="noopener noreferrer">تسجيل الدخول إلى النظام</a></div></main><script>'use strict';document.querySelector('#confirm').addEventListener('click',async()=>{if(!confirm('هل تريد تسجيل هذا الإجراء؟ لا يمكن تكراره بعد التأكيد.'))return;const button=document.querySelector('#confirm');button.disabled=true;const state=document.querySelector('#state');try{const response=await fetch('/api/campaign-checkin/${token}',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:document.querySelector('#action').value})});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'تعذر تسجيل الإجراء.');state.textContent='تم التأكيد: '+result.influencerName+' — '+result.campaignName}catch(error){state.textContent=error.message;button.disabled=false}});</script></html>`);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': content.length });
    response.end(request.method === 'HEAD' ? undefined : content);
    return;
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const content = await readFile(resolve(projectDir, 'index.html'));
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': content.length });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('تعذر تحميل واجهة التطبيق.');
    }
    return;
  }

  const unifiedOfferPage = url.pathname.match(/^\/offer\/([A-Za-z0-9_-]{40,60})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && unifiedOfferPage) {
    try {
      const content = await readFile(resolve(projectDir, 'offer.html'));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Length': content.length,
        'X-Robots-Tag': 'noindex, nofollow, noarchive',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; frame-src https://www.youtube-nocookie.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('تعذر تحميل العرض الموحد.');
    }
    return;
  }

  const campaignPresentationPage = url.pathname.match(/^\/campaign-presentation\/([A-Za-z0-9_-]{40,60})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && campaignPresentationPage) {
    response.writeHead(308, {
      Location: `/offer/${campaignPresentationPage[1]}`,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : '');
    return;
  }

  const visitSchedulePage = url.pathname.match(/^\/visit-schedule\/([A-Za-z0-9_-]{40,60})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && visitSchedulePage) {
    response.writeHead(308, {
      Location: `/offer/${visitSchedulePage[1]}`,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : '');
    return;
  }

  const visitCheckinPage = url.pathname.match(/^\/visit-checkin\/([A-Za-z0-9_-]{40,60})$/);
  if ((request.method === 'GET' || request.method === 'HEAD') && visitCheckinPage) {
    try {
      const content = await readFile(resolve(projectDir, 'visit-checkin.html'));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Length': content.length,
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow, noarchive',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      logFailure('Visit check-in page could not be loaded', error);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('تعذر تحميل صفحة تأكيد الزيارة.');
    }
    return;
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && ['/portal', '/portal.html'].includes(url.pathname)) {
    const content = Buffer.from(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الصفحة غير متاحة</title><style>body{min-height:100vh;margin:0;display:grid;place-items:center;background:#f3f7fa;color:#17384d;font-family:Cairo,Tahoma,sans-serif}main{width:min(92vw,520px);padding:32px;text-align:center;border:1px solid #d9e5ed;border-radius:18px;background:#fff;box-shadow:0 18px 48px #183b5017}h1{font-size:24px;margin:0 0 10px}p{line-height:1.8;color:#607989}a{display:inline-flex;min-height:42px;align-items:center;padding:0 16px;border-radius:10px;background:#2D82C4;color:#fff;text-decoration:none;font-weight:800}</style></head><body><main><h1>هذه الصفحة لم تعد متاحة</h1><p>استُبدلت بوابة الدخول القديمة بعروض عامة مستقلة تعمل بروابطها الخاصة.</p><a href="/">العودة للنظام</a></main></body></html>`);
    response.writeHead(410, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : content);
    return;
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && ['/client-accounts', '/client-accounts.html'].includes(url.pathname)) {
    const content = Buffer.from(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الصفحة غير متاحة</title></head><body><main><h1>هذه الصفحة لم تعد متاحة</h1><p>أصبحت مشاركة العروض والجداول عبر روابط عامة مستقلة.</p><a href="/">العودة للنظام</a></main></body></html>`);
    response.writeHead(410, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : content);
    return;
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && ['/showcase', '/showcase.html'].includes(url.pathname)) {
    const content = Buffer.from(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الصفحة غير متاحة</title></head><body><main><h1>هذه الصفحة لم تعد متاحة</h1><p>استخدم رابط العرض العام المخصص بدل تسجيل الدخول القديم.</p><a href="/">العودة للنظام</a></main></body></html>`);
    response.writeHead(410, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : content);
    return;
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/client-preview') {
    try {
      const content = await readFile(resolve(projectDir, 'offer.html'));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; frame-src https://www.youtube-nocookie.com; object-src 'none'; frame-ancestors 'self'; base-uri 'self'"
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      logFailure('Failed to serve client preview page', error);
      json(response, 500, { error: 'تعذر تحميل معاينة العميل.' });
    }
    return;
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && /^\/client\/[A-Za-z0-9_-]{40,60}$/.test(url.pathname)) {
    const token = url.pathname.split('/').at(-1);
    response.writeHead(308, {
      Location: `/offer/${token}`,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    response.end(request.method === 'HEAD' ? undefined : '');
    return;
  }

  const staticAsset = {
    '/favicon.ico': ['fikratak-favicon.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/fikratak-design.css': ['fikratak-design.css', 'text/css; charset=utf-8'],
    '/assets/admin.css': ['admin.css', 'text/css; charset=utf-8'],
    '/assets/offer.css': ['offer.css', 'text/css; charset=utf-8'],
    '/assets/offer.js': ['offer.js', 'text/javascript; charset=utf-8'],
    '/assets/visit-schedule-admin.css': ['visit-schedule-admin.css', 'text/css; charset=utf-8'],
    '/assets/visit-schedule-admin.js': ['visit-schedule-admin.js', 'text/javascript; charset=utf-8'],
    '/assets/visit-checkin.css': ['visit-checkin.css', 'text/css; charset=utf-8'],
    '/assets/visit-checkin.js': ['visit-checkin.js', 'text/javascript; charset=utf-8'],
    '/assets/visit-schedule-template.csv': ['visit-schedule-template.csv', 'text/csv; charset=utf-8'],
    '/assets/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
    '/assets/icons/sprite.svg': ['icons/sprite.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/ui.js': ['ui.js', 'text/javascript; charset=utf-8'],
    '/assets/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
    '/assets/follower-tiers.js': ['follower-tiers.js', 'text/javascript; charset=utf-8'],
    '/assets/influencer-field-options.js': ['influencer-field-options.js', 'text/javascript; charset=utf-8'],
    '/assets/password-visibility.js': ['password-visibility.js', 'text/javascript; charset=utf-8'],
    '/assets/logo.png': ['logo.png', 'image/png'],
    '/assets/fikratak-digital-logo.png': ['fikratak-digital-logo.png', 'image/png'],
    '/assets/ryfaq-logo.png': ['ryfaq-logo.png', 'image/png'],
    '/assets/fikratak-favicon.svg': ['fikratak-favicon.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/country-locations.js': ['country-locations.js', 'text/javascript; charset=utf-8'],
    '/assets/cairo-arabic.woff2': ['cairo-arabic.woff2', 'font/woff2'],
    '/assets/cairo-latin.woff2': ['cairo-latin.woff2', 'font/woff2'],
    '/assets/platform-instagram.jpg': ['platform-instagram.jpg', 'image/jpeg'],
    '/assets/platform-tiktok.jpg': ['platform-tiktok.jpg', 'image/jpeg'],
    '/assets/platform-snapchat.png': ['platform-snapchat.png', 'image/png'],
    '/assets/flag-saudi-arabia.png': ['flag-saudi-arabia.png', 'image/png'],
    '/assets/flags/flag-saudi-arabia.svg': ['flags/flag-saudi-arabia.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-uae.svg': ['flags/flag-uae.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-egypt.svg': ['flags/flag-egypt.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-bahrain.svg': ['flags/flag-bahrain.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-kuwait.svg': ['flags/flag-kuwait.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-oman.svg': ['flags/flag-oman.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/flags/flag-qatar.svg': ['flags/flag-qatar.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/influencer-placeholder-male.svg': ['influencer-placeholder-male.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/influencer-placeholder-female.svg': ['influencer-placeholder-female.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/influencer-placeholder-neutral.svg': ['influencer-placeholder-neutral.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/avatars/female.svg': ['avatars/female.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/avatars/female-hijab.svg': ['avatars/female-hijab.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/avatars/male.svg': ['avatars/male.svg', 'image/svg+xml; charset=utf-8'],
    '/assets/avatars/neutral.svg': ['avatars/neutral.svg', 'image/svg+xml; charset=utf-8']
  }[url.pathname];
  if ((request.method === 'GET' || request.method === 'HEAD') && staticAsset) {
    try {
      const content = await readFile(resolve(projectDir, 'assets', staticAsset[0]));
      response.writeHead(200, { 'Content-Type': staticAsset[1], 'Content-Length': content.length });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      logFailure(`Static asset could not be loaded (${url.pathname})`, error);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('تعذر تحميل الملف المطلوب.');
    }
    return;
  }

  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('غير موجود.');
}

const server = http.createServer((request, response) => {
  void handleRequest(request, response).catch((error) => {
    logFailure('Unhandled HTTP request failure', error);
    if (response.headersSent) {
      response.destroy();
      return;
    }
    json(response, 500, { error: 'حدث خطأ داخلي.' });
  });
});
server.headersTimeout = 30_000;
server.requestTimeout = 120_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
server.listen(port, host, () => {
  console.log(`Fikratak CRM listening on ${host}:${port}`);
  if (!linkEncryptionKey) console.warn(`${linkEncryptionUnavailableMessage} ${linkEncryptionKeyState === 'invalid' ? 'القيمة الحالية غير صالحة.' : 'القيمة غير موجودة.'}`);
  if (database.prepare('SELECT COUNT(*) AS count FROM users').get().count === 0) console.log('أنشئ حساب المدير من هذا الجهاز عند فتح النظام لأول مرة.');
});

void runDailyBackup();
setInterval(() => { void runDailyBackup(); }, 15 * 60 * 1000).unref();

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) if (session.expiresAt <= now) sessions.delete(token);
  for (const [ip, entry] of loginAttempts) if (entry.lockedUntil && entry.lockedUntil + 60 * 60 * 1000 < now) loginAttempts.delete(ip);
  for (const [key, entry] of resetAttempts) if (entry.expiresAt <= now) resetAttempts.delete(key);
}, 60 * 1000).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    const forceClose = setTimeout(() => server.closeAllConnections(), 15_000);
    forceClose.unref();
    server.close(() => {
      clearTimeout(forceClose);
      database.close();
    });
    server.closeIdleConnections();
  });
}
