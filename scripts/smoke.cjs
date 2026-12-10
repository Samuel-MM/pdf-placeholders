const { readFileSync } = require('node:fs');
const path = require('node:path');

const { PdfPlaceholdersError, PdfTemplate, fillPdf } = require('pdf-placeholders');

async function main() {
  const fixture = process.argv[2] ?? path.join(__dirname, '..', 'test', 'fixtures', 'pdflib-basic.pdf');
  const bytes = readFileSync(fixture);
  const template = await PdfTemplate.load(bytes);
  const { pdf, report } = await fillPdf(bytes, { 'Nome do Aluno': 'Ana' });
  if (template.placeholders().length !== 4 || report.replaced.length !== 1 || pdf.length === 0) {
    throw new Error('CJS build did not fill the template');
  }
  if (typeof PdfPlaceholdersError !== 'function') throw new Error('CJS build is missing the error class');
  console.log(`cjs ok on node ${process.versions.node}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
