import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PdfPlaceholdersError, PdfTemplate, fillPdf } from 'pdf-placeholders';

const fixture = process.argv[2] ?? fileURLToPath(new URL('../test/fixtures/pdflib-basic.pdf', import.meta.url));
const bytes = readFileSync(fixture);
const template = await PdfTemplate.load(bytes);
const { pdf, report } = await fillPdf(bytes, { 'Nome do Aluno': 'Ana' });
if (template.placeholders().length !== 4 || report.replaced.length !== 1 || pdf.length === 0) {
  throw new Error('ESM build did not fill the template');
}
if (typeof PdfPlaceholdersError !== 'function') throw new Error('ESM build is missing the error class');
console.log(`esm ok on node ${process.versions.node}`);
