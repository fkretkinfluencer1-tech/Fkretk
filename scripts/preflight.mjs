import { existsSync, statSync, accessSync, constants, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const projectDir = resolve(import.meta.dirname, '..');
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

const nodeMajor = Number(process.versions.node.split('.')[0]);
check('Node.js 24+', nodeMajor >= 24, `${process.version}`);

const key = String(process.env.FIKRATAK_LINK_KEY || '').trim();
check('FIKRATAK_LINK_KEY', key.length >= 32, key ? 'مضبوط بطول صالح' : 'غير مضبوط');

const dataDir = resolve(projectDir, 'data');
let writable = false;
try { accessSync(dataDir, constants.R_OK | constants.W_OK); writable = true; } catch {}
check('كتابة مجلد قاعدة البيانات', writable, dataDir);

const backupDir = resolve(process.env.FIKRATAK_BACKUP_DIR || 'C:\\Users\\hp\\fikratak-private-backup-copy');
let backupWritable = false;
try { accessSync(backupDir, constants.R_OK | constants.W_OK); backupWritable = true; } catch {}
check('مجلد النسخ الاحتياطي', backupWritable, backupDir);

const importEnabled = process.env.FIKRATAK_IMPORT_ENABLED === '1';
check('علم الاستيراد للإنتاج', !importEnabled, importEnabled ? 'مفعّل في هذه البيئة — أغلقه خارج التجربة' : 'مغلق افتراضيًا');

let packageVersion = '';
try { packageVersion = JSON.parse(readFileSync(resolve(projectDir, 'package.json'), 'utf8')).version || ''; } catch {}
check('رقم إصدار الحزمة', Boolean(packageVersion), packageVersion);

for (const relative of [
  'offer.html',
  'index.html',
  'campaign-presentation.html',
  'visit-schedule.html',
  'visit-checkin.html',
  'assets/fikratak-digital-logo.png',
  'assets/fikratak-favicon.svg',
  'assets/cairo-arabic.woff2',
  'assets/cairo-latin.woff2',
  'assets/offer.css',
  'assets/offer.js',
  'fikratak-influencers-template-3000.xlsx',
  'influencer-template.csv'
]) {
  const path = resolve(projectDir, relative);
  check(`ملف مطلوب: ${relative}`, existsSync(path) && statSync(path).isFile(), path);
}

console.log('Fikratak preflight');
for (const item of checks) {
  console.log(`${item.ok ? 'PASS' : 'FAIL'} | ${item.name} | ${item.detail}`);
}
const failed = checks.filter((item) => !item.ok).length;
console.log(`RESULT | ${failed ? 'NOT READY' : 'READY'} | ${checks.length - failed}/${checks.length} passed`);
process.exitCode = failed ? 1 : 0;
