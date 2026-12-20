import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { PDFDocument, rgb } from '@pdfme/pdf-lib';

import { cachedFontkit } from '../src/fontkitCache.js';

const root = path.resolve(import.meta.dirname, '..');
const fontsDir = path.join(root, 'test', 'fixtures', 'fonts');
const output = path.join(root, 'test', 'fixtures', 'form-xobject.pdf');

const PAGE_WIDTH = 842;
const PAGE_HEIGHT = 595;
const BOX_WIDTH = 560;

interface TextBox {
  text: string;
  font: 'Montserrat-SemiBold.ttf' | 'Montserrat-Regular.ttf';
  size: number;
  y: number;
}

const boxes: TextBox[] = [
  { text: 'Certificado de Conclusão', font: 'Montserrat-SemiBold.ttf', size: 30, y: 420 },
  { text: '[Nome do Aluno]', font: 'Montserrat-SemiBold.ttf', size: 38, y: 330 },
  { text: 'Course: [Nome do Curso]', font: 'Montserrat-Regular.ttf', size: 16, y: 270 },
  { text: 'Concluído em [Data de Conclusão]', font: 'Montserrat-Regular.ttf', size: 14, y: 230 },
];

async function textBoxPage(box: TextBox): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.registerFontkit(cachedFontkit);
  const font = await document.embedFont(readFileSync(path.join(fontsDir, box.font)), { subset: true });
  const height = box.size * 1.6;
  const page = document.addPage([BOX_WIDTH, height]);
  const width = font.widthOfTextAtSize(box.text, box.size);
  page.drawText(box.text, {
    x: (BOX_WIDTH - width) / 2,
    y: box.size * 0.4,
    size: box.size,
    font,
    color: rgb(0.06, 0.09, 0.16),
  });
  return document.save();
}

async function main(): Promise<void> {
  const document = await PDFDocument.create();
  const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const steps = 48;
  for (let index = 0; index < steps; index += 1) {
    const ratio = index / (steps - 1);
    page.drawRectangle({
      x: 0,
      y: (PAGE_HEIGHT / steps) * index,
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT / steps + 1,
      color: rgb(0.93 - ratio * 0.1, 0.95 - ratio * 0.06, 1),
    });
  }
  for (const box of boxes) {
    const source = await PDFDocument.load(await textBoxPage(box));
    const [embedded] = await document.embedPdf(source, [0]);
    page.drawPage(embedded, { x: (PAGE_WIDTH - BOX_WIDTH) / 2, y: box.y });
  }
  writeFileSync(output, await document.save());
}

await main();
