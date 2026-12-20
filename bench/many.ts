import { PDFDocument, PDFName, StandardFonts } from '@pdfme/pdf-lib';

import { PdfTemplate, type PlaceholderMatch, type PlaceholderValues } from '../src/index.js';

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

/** A document where each of `boxes` text boxes, with one placeholder each, is drawn on every one of `pages` pages. */
async function templateWithSharedBoxes(boxes: number, pages: number): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const { context } = document;
  const font = (await document.embedFont(StandardFonts.Helvetica)).ref;
  const forms = Array.from({ length: boxes }, (_, index) => context.register(context.stream(
    `BT /F1 10 Tf 0 0 Td (Box [k${index}] end) Tj ET`,
    { Type: 'XObject', Subtype: 'Form', BBox: [0, -4, 110, 12], Resources: { Font: { F1: font } } },
  )));
  const rows = Math.ceil(boxes / PER_LINE);
  const content = forms
    .map((_, index) => `q 1 0 0 1 ${20 + (index % PER_LINE) * 115} ${20 + Math.floor(index / PER_LINE) * 14} cm /X${index} Do Q`)
    .join('\n');
  for (let index = 0; index < pages; index += 1) {
    const page = document.addPage([1200, rows * 14 + 40]);
    forms.forEach((form, box) => page.node.setXObject(PDFName.of(`X${box}`), form));
    page.node.set(PDFName.of('Contents'), context.register(context.stream(content)));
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
  const any = { any: ({ text }: PlaceholderMatch) => values[text.slice(1, -1)] };
  const [patterned, patternLoad] = await timed(() => PdfTemplate.load(bytes, { delimiters: false, patterns: { any: /\[[^\]]+\]/ } }));
  const [first, firstFill] = await timed(() => patterned.fill(any));
  const [, secondFill] = await timed(() => patterned.fill(any));
  console.log(`${count} pattern matches: load ${patternLoad}, fill ${firstFill}, second fill ${secondFill}, replaced ${first.report.replaced.length}`);
}

// Text boxes that are drawn on every page. A copy that is not filled is drawn from a copy of its box as it was.
for (const [boxes, pages] of [[20, 200], [200, 20]] as const) {
  const bytes = await templateWithSharedBoxes(boxes, pages);
  const all: PlaceholderValues = Object.fromEntries(Array.from({ length: boxes }, (_, index) => [`k${index}`, `v${index}`]));
  const everySecondPage: PlaceholderValues = Object.fromEntries(
    Object.keys(all).map((key) => [key, ({ page, text }: PlaceholderMatch) => (page % 2 === 0 ? 'value' : text)]),
  );

  const [template, load] = await timed(() => PdfTemplate.load(bytes));
  const [{ report }, fill] = await timed(() => template.fill(all));
  const [kept, keptFill] = await timed(() => template.fill(everySecondPage));
  console.log(
    `${boxes} shared boxes on ${pages} pages: load ${load}, fill ${fill}, replaced ${report.replaced.length}; `
    + `every second page kept: fill ${keptFill}, replaced ${kept.report.replaced.length}`,
  );
}
