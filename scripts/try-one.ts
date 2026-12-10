import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { PdfTemplate } from '../src/index.js';

const [, , input, ...fontArgs] = process.argv;
const root = path.resolve(import.meta.dirname, '..');
const name = path.basename(input, '.pdf');

const fonts: Record<string, Uint8Array> = {};
for (const argument of fontArgs) {
  const [fontName, file] = argument.split('=');
  fonts[fontName] = readFileSync(file);
}

const template = await PdfTemplate.load(readFileSync(input));
for (const item of template.placeholders()) {
  console.log(`  ${item.label}  fonte=${item.fontName} tamanho=${item.fontSize.toFixed(1)} x=${item.x.toFixed(1)} y=${item.y.toFixed(1)}`);
}
const started = performance.now();
const { pdf, report } = await template.fill({
  'Nome do Aluno': 'Maria Clara Antunes de Souza',
  'Nome do Curso': 'Inglês Avançado para Negócios',
  'Data de Conclusão': '9 de dezembro de 2026',
}, { fonts });
console.log(`  fill em ${(performance.now() - started).toFixed(1)} ms`);
for (const item of report.replaced) console.log(`  trocado ${item.key}: fonte=${item.font} alinhamento=${item.alignment} escala=${item.scale.toFixed(2)}`);
if (report.missingValues.length) console.log(`  sem valor: ${report.missingValues.join(', ')}`);
const output = path.join(root, 'out', `${name}-preenchido.pdf`);
writeFileSync(output, pdf);
console.log(execFileSync('pdftotext', ['-layout', output, '-']).toString().split('\n').filter((line) => line.trim()).join('\n'));
execFileSync('pdftoppm', ['-r', '80', '-png', '-singlefile', output, path.join(root, 'out', 'png', `${name}-preenchido`)]);
