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

async function timed<T>(run: () => Promise<T>): Promise<[T, string]> {
  const start = performance.now();
  const result = await run();
  return [result, `${(performance.now() - start).toFixed(0)} ms`];
}

const counts = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1000, 2000, 4000];
for (const count of counts) {
  const bytes = await templateWith(count);
  const values = Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, `v${index}`]));

  const [template, load] = await timed(() => PdfTemplate.load(bytes));
  const [{ report }, fill] = await timed(() => template.fill(values));
  console.log(`${count} placeholders: load ${load}, fill ${fill}, replaced ${report.replaced.length}`);

  // The same placeholders, found by a pattern. The second fill reads the PDF again, and so searches it again.
  const [patterned, patternLoad] = await timed(() => PdfTemplate.load(bytes, { delimiters: false, patterns: { any: /\[[^\]]+\]/ } }));
  const [first, firstFill] = await timed(() => patterned.fill({ any: 'value' }));
  const [, secondFill] = await timed(() => patterned.fill({ any: 'value' }));
  console.log(`${count} pattern matches: load ${patternLoad}, fill ${firstFill}, second fill ${secondFill}, replaced ${first.report.replaced.length}`);
}
