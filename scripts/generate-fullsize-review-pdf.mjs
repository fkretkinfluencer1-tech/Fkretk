import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

const projectDir = resolve(import.meta.dirname, '..');
const screenshotArgument = process.argv.find((argument) => argument.startsWith('--screenshots='));
const screenshotDir = resolve(projectDir, screenshotArgument?.slice('--screenshots='.length)
  || 'screenshots/2026-12-13T11-12-50-143Z-baseline');
const outputPath = resolve(projectDir, 'artifacts', 'fikratak-full-size-review-2026-12-13.pdf');

const names = (await readdir(screenshotDir)).filter((name) => /\.png$/i.test(name)).sort((left, right) => left.localeCompare(right));
if (!names.length) throw new Error(`No screenshots found in ${screenshotDir}`);

const pdf = await PDFDocument.create();
pdf.setTitle('Fikratak full-size client and system review');
pdf.setAuthor('Fikratak Digital');
pdf.setSubject('Full-page screenshots at 1440px and 390px');
const font = await pdf.embedFont(StandardFonts.Helvetica);

for (const name of names) {
  const pngBytes = await readFile(resolve(screenshotDir, name));
  const png = await pdf.embedPng(pngBytes);
  const width = png.width;
  const height = png.height;
  const titleHeight = 48;
  const page = pdf.addPage([width, height + titleHeight]);
  page.drawRectangle({ x: 0, y: height, width, height: titleHeight, color: rgb(0.035, 0.15, 0.25) });
  const label = basename(name, '.png').replace(/[-_]/g, ' ');
  page.drawText(label, {
    x: 24,
    y: height + 14,
    size: width >= 1000 ? 18 : 12,
    font,
    color: rgb(1, 1, 1)
  });
  page.drawImage(png, { x: 0, y: 0, width, height });
}

await writeFile(outputPath, await pdf.save());
console.log(outputPath);
