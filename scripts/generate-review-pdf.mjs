import { chromium } from 'playwright';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const projectDir = resolve(import.meta.dirname, '..');
const screenshotDir = resolve(projectDir, process.argv.find((argument) => argument.startsWith('--screenshots='))?.slice('--screenshots='.length)
  || 'screenshots/2026-12-14T09-19-48-438Z-release-0-3-3');
const outputPdf = resolve(projectDir, process.argv.find((argument) => argument.startsWith('--output='))?.slice('--output='.length)
  || 'artifacts/fikratak-system-and-offer-review-0.3.3.pdf');

function image(name) {
  const contents = readFileSync(resolve(screenshotDir, name));
  return `data:image/png;base64,${contents.toString('base64')}`;
}

function pair(title, leftName, leftLabel, rightName, rightLabel) {
  return `<section class="page"><h1>${title}</h1><div class="grid">
    <figure><figcaption>${leftLabel}</figcaption><img src="${image(leftName)}"></figure>
    <figure><figcaption>${rightLabel}</figcaption><img src="${image(rightName)}"></figure>
  </div></section>`;
}

const pages = [
  `<section class="page cover"><div class="cover-mark">FKRETK</div><h1>عرض ومراجعة النظام</h1><p>لقطات العرض الموحد والواجهة الداخلية للإدارة</p><div class="cover-meta">الإصدار 0.3.3 · 14 ديسمبر 2026</div></section>`,
  pair('العميل المحتمل — سطح المكتب', 'client-offer-1440-ar-light.png', 'فاتح · 1440px', 'client-offer-1440-ar-dark.png', 'داكن · 1440px'),
  pair('العميل المحتمل — الموبايل', 'client-offer-390-ar-light.png', 'فاتح · 390px', 'client-offer-390-ar-dark.png', 'داكن · 390px'),
  pair('عرض الزيارات — سطح المكتب', 'client-offer-visits-1440-ar-light.png', 'فاتح · 1440px', 'client-offer-visits-1440-ar-dark.png', 'داكن · 1440px'),
  pair('عرض الزيارات — الموبايل', 'client-offer-visits-390-ar-light.png', 'فاتح · 390px', 'client-offer-visits-390-ar-dark.png', 'داكن · 390px'),
  pair('عرض التوصيل — سطح المكتب', 'client-offer-delivery-1440-ar-light.png', 'فاتح · 1440px', 'client-offer-delivery-1440-ar-dark.png', 'داكن · 1440px'),
  pair('عرض التوصيل — الموبايل', 'client-offer-delivery-390-ar-light.png', 'فاتح · 390px', 'client-offer-delivery-390-ar-dark.png', 'داكن · 390px'),
  pair('لوحة الإدارة', 'admin-dashboard-1440-ar-light.png', 'فاتح · 1440px', 'admin-dashboard-1440-ar-dark.png', 'داكن · 1440px'),
  pair('قاعدة المؤثرين', 'influencer-database-1440-ar-light.png', 'فاتح · 1440px', 'influencer-database-1440-ar-dark.png', 'داكن · 1440px'),
  pair('تجهيز عروض العملاء', 'client-presentations-1440-ar-light.png', 'فاتح · 1440px', 'client-presentations-1440-ar-dark.png', 'داكن · 1440px'),
  pair('جدول الزيارات العام', 'client-offer-visits-1440-ar-light.png', 'فاتح · 1440px', 'client-offer-visits-1440-ar-dark.png', 'داكن · 1440px'),
  pair('تأكيد الزيارة ومسح الكود', 'visit-checkin-confirmed-1440-ar-light.png', 'فاتح · 1440px', 'visit-checkin-confirmed-1440-ar-dark.png', 'داكن · 1440px')
];

const html = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><style>
@page{size:A4 landscape;margin:8mm}*{box-sizing:border-box}body{margin:0;font-family:"Segoe UI",Tahoma,Arial,sans-serif;color:#172638;background:#fff}
.page{height:194mm;page-break-after:always;position:relative;padding:8mm;overflow:hidden}.page:last-child{page-break-after:auto}
h1{margin:0 0 5mm;font-size:24px;line-height:1.2;color:#18354b}.grid{height:166mm;display:grid;grid-template-columns:1fr 1fr;gap:6mm;align-items:start}
figure{margin:0;height:166mm;border:1px solid #dce5ec;border-radius:8px;padding:3mm;background:#f6f8fa;overflow:hidden}
figcaption{height:9mm;font-size:13px;font-weight:800;text-align:center}figure img{width:100%;height:151mm;object-fit:contain;display:block;margin:auto;border-radius:4px;background:#fff}
figure.full{height:172mm;border:1px solid #dce5ec;border-radius:8px;padding:3mm;background:#f6f8fa}figure.full img{width:100%;height:164mm;object-fit:contain}
.cover{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;background:radial-gradient(circle at 20% 20%,#dbeaf4 0,transparent 34%),linear-gradient(135deg,#f8fbfd,#edf4f8)}
.cover-mark{color:#2D82C4;font-size:54px;font-weight:900;letter-spacing:3px}.cover h1{margin:12mm 0 4mm;font-size:46px;color:#16384f}.cover p{margin:0;font-size:24px;color:#526b7b}.cover-meta{margin-top:18mm;border:1px solid #cbdde8;border-radius:999px;padding:4mm 8mm;color:#31566a;font-weight:800}
</style><body>${pages.join('')}</body></html>`;

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.setContent(html, { waitUntil: 'load' });
await page.emulateMedia({ media: 'screen' });
await page.pdf({
  path: outputPdf,
  format: 'A4',
  landscape: true,
  printBackground: true,
  preferCSSPageSize: true,
  margin: { top: '0', right: '0', bottom: '0', left: '0' }
});
await browser.close();
console.log(outputPdf);
