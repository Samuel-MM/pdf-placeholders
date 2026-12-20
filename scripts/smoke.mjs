import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PdfPlaceholdersError, PdfTemplate, fillPdf } from 'pdf-placeholders';

// Usage: node smoke.mjs [template.pdf] [font.ttf]
const fixture = process.argv[2] ?? fileURLToPath(new URL('../test/fixtures/pdflib-basic.pdf', import.meta.url));
const font = process.argv[3] ?? fileURLToPath(new URL('../test/fixtures/fonts/Lato-Regular.ttf', import.meta.url));
const bytes = readFileSync(fixture);
const template = await PdfTemplate.load(bytes);
const { pdf, report } = await fillPdf(bytes, { 'Nome do Aluno': 'Ana' });
if (template.placeholders().length !== 4 || report.replaced.length !== 1 || pdf.length === 0) {
  throw new Error('ESM build did not fill the template');
}
// The font of the template has no "Ł", so the font given is read and embedded.
const withFont = await fillPdf(bytes, { 'Nome do Aluno': 'Łucja' }, { fallbackFont: readFileSync(font) });
if (withFont.report.replaced[0]?.font !== 'custom') throw new Error('ESM build did not embed the font given');
if (typeof PdfPlaceholdersError !== 'function') throw new Error('ESM build is missing the error class');
console.log(`esm ok on node ${process.versions.node}`);
