import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { PDFDocument, StandardFonts, rgb } from '@pdfme/pdf-lib';

import { PdfTemplate, fillPdf } from '../src/index.js';
import { certificateValues as values, fixturesDir, testFonts as fonts } from '../test/helpers.js';

const root = path.resolve(import.meta.dirname, '..');

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

async function currentApproach(bytes: Uint8Array): Promise<Uint8Array> {
  const canvasModule = await import('@napi-rs/canvas');
  const scope = globalThis as unknown as Record<string, unknown>;
  scope.DOMMatrix ??= canvasModule.DOMMatrix;
  scope.Path2D ??= canvasModule.Path2D;
  scope.ImageData ??= canvasModule.ImageData;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.js');
  const standardFontDataUrl = `${path.join(root, 'node_modules', 'pdfjs-dist', 'standard_fonts')}/`;
  const canvasFactory = {
    create: (width: number, height: number) => {
      const created = canvasModule.createCanvas(width, height);
      return { canvas: created, context: created.getContext('2d') };
    },
    reset: (target: { canvas: { width: number; height: number } }, width: number, height: number) => {
      target.canvas.width = width;
      target.canvas.height = height;
    },
    destroy: (target: { canvas: { width: number; height: number } | null; context: unknown }) => {
      if (target.canvas) {
        target.canvas.width = 0;
        target.canvas.height = 0;
      }
      target.canvas = null;
      target.context = null;
    },
  };
  const loaded = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    canvasFactory,
    standardFontDataUrl,
    verbosity: 0,
    isEvalSupported: false,
  } as never).promise;
  const page = await loaded.getPage(1);
  const content = await page.getTextContent();
  const viewport = page.getViewport({ scale: 1 });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);
  const canvas = canvasModule.createCanvas(width, height);
  const context = canvas.getContext('2d');
  await page.render({ canvasContext: context, viewport } as never).promise;
  const pixels = context.getImageData(0, 0, width, height).data;
  await loaded.destroy();

  const document = await PDFDocument.load(bytes);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const target = document.getPage(0);
  for (const item of content.items as TextItem[]) {
    for (const key of Object.keys(values) as (keyof typeof values)[]) {
      const placeholder = `[${key}]`;
      const index = item.str.indexOf(placeholder);
      if (index < 0) continue;
      const charWidth = item.width / Math.max(item.str.length, 1);
      const x = item.transform[4] + index * charWidth;
      const y = item.transform[5];
      const size = Math.hypot(item.transform[0], item.transform[1]);
      const boxWidth = placeholder.length * charWidth;
      const totals = [0, 0, 0];
      let count = 0;
      for (let sx = x - 2; sx <= x + boxWidth + 2; sx += 1) {
        for (let sy = y - 2; sy <= y + size + 2; sy += 1) {
          const [cx, cy] = viewport.convertToViewportPoint(sx, sy);
          const offset = (Math.round(cy) * width + Math.round(cx)) * 4;
          if (offset < 0 || offset >= pixels.length) continue;
          totals[0] += pixels[offset];
          totals[1] += pixels[offset + 1];
          totals[2] += pixels[offset + 2];
          count += 1;
        }
      }
      const color = count ? totals.map((total) => total / count / 255) : [1, 1, 1];
      target.drawRectangle({ x: x - size * 0.35, y: y - size * 0.25, width: boxWidth + size * 0.7, height: size * 1.25, color: rgb(color[0], color[1], color[2]) });
      target.drawText(values[key], { x, y, size, font });
    }
  }
  return document.save();
}

async function oneShot(bytes: Uint8Array): Promise<Uint8Array> {
  const { pdf } = await fillPdf(bytes, values, { fonts });
  return pdf;
}

const loadedTemplates = new Map<Uint8Array, Promise<PdfTemplate>>();

async function reusedTemplate(bytes: Uint8Array): Promise<Uint8Array> {
  let template = loadedTemplates.get(bytes);
  if (!template) {
    template = PdfTemplate.load(bytes);
    loadedTemplates.set(bytes, template);
  }
  const { pdf } = await (await template).fill(values, { fonts });
  return pdf;
}

const approaches: Record<string, (bytes: Uint8Array) => Promise<Uint8Array>> = {
  overlay: currentApproach,
  'fillPdf': oneShot,
  'template.fill': reusedTemplate,
};

async function runWorker(approach: string, fixture: string, iterations: number): Promise<void> {
  const bytes = readFileSync(path.join(fixturesDir, `${fixture}.pdf`));
  const run = approaches[approach];
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const times: number[] = [];
  let output: Uint8Array = new Uint8Array();
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const started = performance.now();
    output = await run(bytes);
    times.push(performance.now() - started);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  mkdirSync(path.join(root, 'out'), { recursive: true });
  writeFileSync(path.join(root, 'out', `${fixture}-${approach}.pdf`), output);
  const warm = times.slice(1).sort((first, second) => first - second);
  const median = warm[Math.floor(warm.length / 2)];
  console.log(JSON.stringify({
    approach,
    fixture,
    firstMs: Math.round(times[0]),
    medianMs: Number(median.toFixed(1)),
    peakRssMb: Math.round(peak / 1024 / 1024),
    deltaRssMb: Math.round((peak - baseline) / 1024 / 1024),
  }));
}

const [, , approach, fixture, iterations] = process.argv;
if (approach) {
  await runWorker(approach, fixture, Number(iterations ?? 30));
} else {
  const rows: Record<string, unknown>[] = [];
  const names = ['pdflib-basic', 'form-xobject', 'chrome-gradient', 'inkscape-gradient', 'libreoffice-gradient'];
  for (const name of names) {
    for (const kind of Object.keys(approaches)) {
      const output = execFileSync(process.execPath, ['--import', 'tsx', path.join(root, 'bench', 'bench.ts'), kind, name, '30']).toString();
      rows.push(JSON.parse(output.trim().split('\n').pop() ?? '{}'));
    }
  }
  console.table(rows);
}
