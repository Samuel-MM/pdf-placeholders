import { PDFDocument, StandardFonts } from '@pdfme/pdf-lib';

import { PdfTemplate } from '../src/index.js';

const PER_LINE = 10;

async function templateWith(count: number): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const lines = Math.ceil(count / PER_LINE);
  const page = document.addPage([1200, lines * 14 + 40]);
  for (let line = 0; line < lines; line += 1) {
    const keys = Array.from({ length: Math.min(PER_LINE, count - line * PER_LINE) }, (_, index) => `[k${line * PER_LINE + index}]`);
    page.drawText(keys.join(' '), { x: 20, y: 20 + line * 14, size: 10, font });
  }
  return document.save();
}

const counts = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1000, 2000, 4000];
for (const count of counts) {
  const bytes = await templateWith(count);
  const values = Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, `v${index}`]));
  const loadStart = performance.now();
  const template = await PdfTemplate.load(bytes);
  const loadMs = performance.now() - loadStart;
  const fillStart = performance.now();
  const { report } = await template.fill(values);
  const fillMs = performance.now() - fillStart;
  console.log(`${count} placeholders: load ${loadMs.toFixed(0)} ms, fill ${fillMs.toFixed(0)} ms, replaced ${report.replaced.length}`);
}
