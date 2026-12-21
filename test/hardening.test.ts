import { PDFArray, PDFDocument, PDFName, PDFRef, StandardFonts, drawObject } from '@pdfme/pdf-lib';
import { describe, expect, it } from 'vitest';

import { PdfPlaceholdersError, PdfTemplate, fillPdf } from '../src/index.js';
import { parseToUnicode } from '../src/toUnicode.js';
import { compact } from './helpers.js';

async function errorOf(promise: Promise<unknown>): Promise<PdfPlaceholdersError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PdfPlaceholdersError) return error;
    throw error;
  }
  throw new Error('Expected the call to fail');
}

function countOf(text: string, char: string): number {
  return [...text].filter((item) => item === char).length;
}

describe('hostile or unusual PDFs', () => {
  it('ignores a form XObject that draws itself', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([300, 200]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    page.drawText('[name]', { x: 40, y: 100, size: 18, font });
    const ref = document.context.nextRef();
    const form = document.context.stream('/X Do /X Do /X Do /X Do /X Do /X Do', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 100, 100],
      Resources: { XObject: { X: ref } },
    });
    document.context.assign(ref, form);
    page.node.setXObject(PDFName.of('X'), ref);
    page.pushOperators(drawObject('X'));

    const started = performance.now();
    const { report } = await fillPdf(await document.save(), { name: 'Ana' });
    expect(report.replaced).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('rejects pages whose forms fan out into too much work', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([300, 200]);
    let next: PDFRef | null = null;
    for (let level = 0; level < 10; level += 1) {
      const ref = document.context.nextRef();
      const resources = next ? { XObject: { N: next } } : {};
      const content = next ? Array.from({ length: 8 }, () => '/N Do').join(' ') : '0 0 1 1 re f';
      document.context.assign(ref, document.context.stream(content, {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 10, 10],
        Resources: resources,
      }));
      next = ref;
    }
    page.node.setXObject(PDFName.of('X'), next as PDFRef);
    page.pushOperators(drawObject('X'));

    const error = await errorOf(PdfTemplate.load(await document.save()));
    expect(error.code).toBe('INVALID_PDF');
  });

  it('bounds the work spent on oversized ToUnicode ranges', () => {
    const ranges = Array.from({ length: 2000 }, () => '<0000> <FFFF> <0041>').join('\n');
    const started = performance.now();
    const { map } = parseToUnicode(`begincodespacerange <0000> <FFFF> endcodespacerange\nbeginbfrange\n${ranges}\nendbfrange`);
    expect(map.size).toBeLessThanOrEqual(0x10000);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('document integrity', () => {
  it('keeps the content of pages without placeholders intact', async () => {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    document.addPage([300, 200]).drawText('Hello [name]', { x: 20, y: 100, size: 18, font });
    document.addPage([300, 200]).drawText('Second page', { x: 20, y: 100, size: 18, font });

    const { pdf } = await fillPdf(await document.save(), { name: 'Ana' });
    const output = await PDFDocument.load(pdf);
    for (const page of output.getPages()) {
      const contents = page.node.get(PDFName.of('Contents'));
      const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
      for (const ref of refs) {
        if (ref instanceof PDFRef) expect(output.context.lookup(ref)).toBeDefined();
      }
    }
    const texts = (await PdfTemplate.load(pdf)).pageTexts().map(compact);
    expect(texts).toEqual(['HelloAna', 'Secondpage']);
  });

  it('writes each placeholder once when lines of different sizes share a baseline', async () => {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([400, 200]);
    page.drawText('[b]', { x: 40, y: 100, size: 10, font });
    page.drawText('[a]', { x: 60, y: 100, size: 30, font });
    page.drawText('tail', { x: 110, y: 100, size: 30, font });

    const { pdf, report } = await fillPdf(await document.save(), { a: 'AAAAAAAA', b: 'BBBBB' });
    expect(report.replaced.map((item) => item.key).sort()).toEqual(['a', 'b']);
    const text = (await PdfTemplate.load(pdf)).pageTexts().join('');
    expect(countOf(text, 'A')).toBe(8);
    expect(countOf(text, 'B')).toBe(5);
    expect(compact(text)).toContain('tail');
  });

  it('matches alignment keys the same way as value keys', async () => {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    document.addPage([400, 200]).drawText('[Student Name]', { x: 40, y: 100, size: 18, font });

    const { report } = await fillPdf(await document.save(), { 'Student Name': 'Ana' }, { align: { 'Student Name': 'end' } });
    expect(report.replaced[0].alignment).toBe('end');
  });
});
