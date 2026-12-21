import { PDFArray, PDFDocument, PDFName, PDFRef, StandardFonts, drawObject } from '@pdfme/pdf-lib';
import { describe, expect, it } from 'vitest';

import { PdfPlaceholdersError, PdfTemplate, fillPdf } from '../src/index.js';
import { parseToUnicode } from '../src/toUnicode.js';
import { compact, compactTexts, locate, rawPdf, widthOf } from './helpers.js';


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

describe('a placeholder that spans lines', () => {
  it('closes the gap on the second line when more text follows', async () => {
    const template = await rawPdf('BT /F1 18 Tf 40 300 Td (Dear [first) Tj 0 -24 Td (last] and more text) Tj ET');
    const [before] = await locate(template, 'and more text');
    const { pdf, report } = await fillPdf(template, { 'first last': 'Ana' });

    expect(report.replaced).toHaveLength(1);
    expect(report.replaced[0]).toMatchObject({ key: 'firstlast', page: 0 });
    expect(report.warnings).toEqual([]);
    expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['Dear Ana\n and more text']);
    const [after] = await locate(pdf, 'and more text');
    expect(before.x - after.x).toBeCloseTo(await widthOf('last]', 18), 2);
    expect(after.y).toBe(276);
    const [value] = await locate(pdf, 'Ana');
    expect(value.x).toBeCloseTo(40 + await widthOf('Dear ', 18), 2);
  });

  it('keeps a wrapped placeholder centred in its box when nothing follows it', async () => {
    const first = await widthOf('[Nome do', 20);
    const second = await widthOf('Aluno]', 20);
    const template = await rawPdf('q 1 0 0 1 50 100 cm /X Do Q', {
      forms: {
        X: {
          content: `BT /F1 20 Tf ${(200 - first) / 2} 50 Td ([Nome do) Tj ET BT /F1 20 Tf ${(200 - second) / 2} 20 Td (Aluno]) Tj ET`,
          bbox: [0, 0, 200, 80],
        },
      },
    });
    const { pdf, report } = await fillPdf(template, { 'Nome do Aluno': 'Ana Lima' });

    expect(report.replaced.map((item) => item.alignment)).toEqual(['center']);
    expect(report.warnings).toEqual([]);
    expect(await compactTexts(pdf)).toEqual(['AnaLima']);
    const [value] = await locate(pdf, 'Ana Lima');
    // The box is 200 wide and starts at 50, so its centre is at 150, where 0.2.0 put the value too.
    expect(value.x + await widthOf('Ana Lima', 20) / 2).toBeCloseTo(150, 2);
    expect(value.y).toBe(150);
  });

  it('closes the gap in the next column when the placeholder spans a wide gap', async () => {
    const template = await rawPdf('BT /F1 18 Tf 40 300 Td (Total: [a) Tj 300 0 Td (b] tail) Tj ET');
    const [before] = await locate(template, 'tail');
    const { pdf, report } = await fillPdf(template, { ab: 'VALUE' });

    expect(report.replaced).toHaveLength(1);
    expect(report.warnings).toEqual([]);
    expect(await compactTexts(pdf)).toEqual(['Total:VALUEtail']);
    const [after] = await locate(pdf, 'tail');
    expect(before.x - after.x).toBeCloseTo(await widthOf('b]', 18), 2);
    const [value] = await locate(pdf, 'VALUE');
    expect(value.x).toBeCloseTo(40 + await widthOf('Total: ', 18), 2);
  });

  it('lays the pieces out as one line when their lines share glyphs', async () => {
    // A 10 pt "[", then 20 pt text with a gap of 19.66 pt. From the 10 pt glyph the gap ends the
    // line, so the placeholder has two pieces. The line of the second piece measures with 20 pt and
    // reaches back over the gap, so the two are merged again, as two placeholders there would be.
    const gapStart = 40 + await widthOf('[', 10) + await widthOf('a BIG', 20);
    const template = await rawPdf(`BT /F1 10 Tf 40 300 Td ([) Tj /F1 20 Tf (a BIG) Tj ET BT /F1 20 Tf ${gapStart + 19.66} 300 Td (WORDS] tail) Tj ET`);
    for (const value of ['X', 'XXX']) {
      const { pdf, report } = await fillPdf(template, { aBIGWORDS: value });
      expect(report.replaced).toHaveLength(1);
      expect(await compactTexts(pdf)).toEqual([`${value}tail`]);
      const [tail] = await locate(pdf, 'tail');
      const valueEnd = 40 + await widthOf(value, 10);
      expect(tail.x - valueEnd).toBeCloseTo(19.66 + await widthOf(' ', 20), 2);
    }
  });

  it('moves the rest of the line with the first of two placeholders in that position, as before', async () => {
    const gapStart = 40 + await widthOf('[', 10) + await widthOf('x] BIG', 20);
    const template = await rawPdf(`BT /F1 10 Tf 40 300 Td ([) Tj /F1 20 Tf (x] BIG) Tj ET BT /F1 20 Tf ${gapStart + 19.66} 300 Td ([c] tail) Tj ET`);
    const tails: number[] = [];
    for (const value of ['X', 'XXX']) {
      const { pdf } = await fillPdf(template, { x: value, c: 'C' });
      tails.push((await locate(pdf, 'tail'))[0].x);
    }
    expect(tails[1] - tails[0]).toBeCloseTo(await widthOf('XX', 10), 2);
  });

  it('keeps the pieces apart when one font size makes the gap a line break for both', async () => {
    const gapStart = 40 + await widthOf('[a BIG', 20);
    const template = await rawPdf(`BT /F1 20 Tf 40 300 Td ([a BIG) Tj ET BT /F1 20 Tf ${gapStart + 40} 300 Td (WORDS] tail) Tj ET`);
    const tails: number[] = [];
    for (const value of ['X', 'XXX']) {
      const { pdf, report } = await fillPdf(template, { aBIGWORDS: value });
      expect(report.replaced).toHaveLength(1);
      tails.push((await locate(pdf, 'tail'))[0].x);
    }
    expect(tails[0]).toBeCloseTo(gapStart + 40 + await widthOf(' ', 20), 2);
    expect(tails[1]).toBeCloseTo(tails[0], 6);
  });
});

describe('text that runs backwards', () => {
  it.each([
    ['alone', 'BT /F1 18 Tf -100 Tz 300 300 Td ([name]) Tj ET'],
    ['beside normal text on the same baseline', 'BT /F1 18 Tf 40 300 Td (Hello) Tj ET BT /F1 18 Tf -100 Tz 300 300 Td ([name]) Tj ET'],
    ['across two lines', 'BT /F1 18 Tf -100 Tz 300 300 Td ([na) Tj 0 -24 Td (me]) Tj ET'],
  ])('rejects a mirrored placeholder %s with INVALID_PDF', async (_, content) => {
    const template = await rawPdf(content);
    const error = await errorOf(fillPdf(template, { name: 'Ana' }));
    expect(error.code).toBe('INVALID_PDF');
    // Said outright, and not a TypeError from reading a line that has no glyphs.
    expect(error.cause).toBeUndefined();
    expect(error.message).toContain('[name]');
  });

  it('loads a page with mirrored text when a pattern matches it', async () => {
    const template = await PdfTemplate.load(await rawPdf('BT /F1 18 Tf -100 Tz 300 300 Td ([name]) Tj ET'), { patterns: { any: /name/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['name']);
  });

  it.each([
    ['mirrored with a negative horizontal scale', '/F1 18 Tf -100 Tz'],
    ['drawn with a negative font size', '/F1 -18 Tf'],
    ['whose letters advance backwards', '/F1 18 Tf -30 Tc'],
  ])('leaves out a pattern match in text %s, and says so', async (_, setup) => {
    const bytes = await rawPdf(`BT /F1 18 Tf 40 200 Td (Invoice 77) Tj ET BT ${setup} 300 300 Td (Total 123 units) Tj ET`);
    const template = await PdfTemplate.load(bytes, { patterns: { n: /\d+/ } });
    expect(template.searchText()).toEqual(['Invoice 77\nTotal 123 units']);
    expect(template.placeholders().map((item) => item.label)).toEqual(['77']);
    expect(template.find(/\d+/).map((item) => item.text)).toEqual(['77']);
    expect(template.warnings).toEqual([{
      code: 'UNSUPPORTED_MATCH',
      message: '1 match of "n" on page 1 is in text that is drawn in a way that cannot be filled, such as mirrored text, and was left out.',
      page: 0,
      key: 'n',
    }]);

    // A match that was kept made every fill of the template fail, whatever its value.
    const { pdf, report } = await template.fill({ n: '1' });
    expect(report.replaced.map((item) => item.text)).toEqual(['77']);
    await locate(pdf, 'Invoice 1');
    await locate(pdf, 'Total 123 units', 0);
    expect((await PdfTemplate.load(pdf)).searchText()[0]).toContain('Total 123 units');
  });

  it('fills a placeholder whose space advances backwards, as before', async () => {
    // With -5 Tw at 12 pt the space moves the text position back by 1.66 pt.
    const { pdf } = await fillPdf(await rawPdf('BT /F1 12 Tf -5 Tw 40 300 Td (Dear [first last] tail) Tj ET'), { 'first last': 'Ana' });
    expect(await compactTexts(pdf)).toEqual(['DearAnatail']);
    const space = await widthOf(' ', 12) - 5;
    const [value] = await locate(pdf, 'Ana');
    expect(value.x).toBeCloseTo(40 + await widthOf('Dear', 12) + space, 2);
    const [tail] = await locate(pdf, 'tail');
    expect(tail.x).toBeCloseTo(value.x + await widthOf('Ana', 12) + space, 2);
  });

  it('closes the gap when that placeholder wraps', async () => {
    const { pdf, report } = await fillPdf(await rawPdf('BT /F1 12 Tf -5 Tw 40 300 Td (Dear [first ) Tj 0 -20 Td (last] tail) Tj ET'), { 'first last': 'Ana' });
    expect(report.replaced).toHaveLength(1);
    expect(await compactTexts(pdf)).toEqual(['DearAnatail']);
    const [tail] = await locate(pdf, 'tail');
    expect(tail.x).toBeCloseTo(40 + await widthOf(' ', 12) - 5, 2);
    expect(tail.y).toBe(280);
  });
});
