import { chmod, readFile, writeFile, appendFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = resolve(fileURLToPath(new URL('../', import.meta.url)));
const envPath = resolve(projectDir, '.env');
let envText = '';
try { envText = await readFile(envPath, 'utf8'); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const existing = envText.match(/^FIKRATAK_LINK_KEY\s*=(.*)$/m)?.[1]?.trim();
if (existing) {
  process.stdout.write('تم الاحتفاظ بمفتاح FIKRATAK_LINK_KEY الموجود في .env؛ لم يُنشأ أو يُعرض أي مفتاح جديد.\n');
  process.exit(0);
}
const key = randomBytes(32).toString('base64url');
if (/^FIKRATAK_LINK_KEY\s*=.*$/m.test(envText)) {
  envText = envText.replace(/^FIKRATAK_LINK_KEY\s*=.*$/m, `FIKRATAK_LINK_KEY=${key}`);
  await writeFile(envPath, envText, { mode: 0o600 });
} else if (envText) {
  await appendFile(envPath, `${envText.endsWith('\n') ? '' : '\n'}FIKRATAK_LINK_KEY=${key}\n`, { mode: 0o600 });
} else {
  await writeFile(envPath, `FIKRATAK_LINK_KEY=${key}\n`, { flag: 'wx', mode: 0o600 });
}
await chmod(envPath, 0o600);
process.stdout.write('تم إنشاء FIKRATAK_LINK_KEY في .env المحلي دون عرضه في السجلات. أعد تشغيل الخادم.\n');
