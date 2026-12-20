const { readFileSync } = require('node:fs');
const path = require('node:path');

const { PdfPlaceholdersError, PdfTemplate, fillPdf } = require('pdf-placeholders');

// Usage: node smoke.cjs [template.pdf] [font.ttf]
async function main() {
  const fixture = process.argv[2] ?? path.join(__dirname, '..', 'test', 'fixtures', 'pdflib-basic.pdf');
  const font = process.argv[3] ?? path.join(__dirname, '..', 'test', 'fixtures', 'fonts', 'Lato-Regular.ttf');
  const bytes = readFileSync(fixture);
  const template = await PdfTemplate.load(bytes);
  const { pdf, report } = await fillPdf(bytes, { 'Nome do Aluno': 'Ana' });
  if (template.placeholders().length !== 4 || report.replaced.length !== 1 || pdf.length === 0) {
    throw new Error('CJS build did not fill the template');
  }
  // The font of the template has no "Ł", so the font given is read and embedded.
  const withFont = await fillPdf(bytes, { 'Nome do Aluno': 'Łucja' }, { fallbackFont: readFileSync(font) });
  if (withFont.report.replaced[0]?.font !== 'custom') throw new Error('CJS build did not embed the font given');
  if (typeof PdfPlaceholdersError !== 'function') throw new Error('CJS build is missing the error class');
  console.log(`cjs ok on node ${process.versions.node}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
