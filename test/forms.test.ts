import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFStream,
  StandardFonts,
  drawObject,
} from '@pdfme/pdf-lib';
import { describe, expect, it } from 'vitest';

import { decodeStream } from '../src/fonts.js';
import { PdfTemplate, fillPdf } from '../src/index.js';
import { compact, locate, rawPdf, widthOf } from './helpers.js';
import { inkIn, pixelsIn, renderPage } from './render.js';

interface FormOptions {
  content: string;
  bbox: [number, number, number, number];
  matrix?: [number, number, number, number, number, number];
  resources: Record<string, Record<string, PDFRef>>;
}

function addForm(document: PDFDocument, options: FormOptions) {
  return document.context.register(document.context.stream(options.content, {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: options.bbox,
    ...(options.matrix ? { Matrix: options.matrix } : {}),
    Resources: options.resources,
  }));
}

function numbersOf(value: unknown): number[] {
  if (!(value instanceof PDFArray)) return [];
  return value.asArray().map((item) => (item instanceof PDFNumber ? item.asNumber() : Number.NaN));
}

describe('text inside form XObjects', () => {
  it('keeps a gradient fill aligned with the text when the value is written outside its box', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([600, 400]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    const shading = document.context.register(document.context.obj({
      ShadingType: 2,
      ColorSpace: 'DeviceRGB',
      Coords: [0, 0, 300, 0],
      Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 },
      Extend: [true, true],
    }));
    const pattern = document.context.register(document.context.obj({ PatternType: 2, Shading: shading }));
    const form = addForm(document, {
      content: 'BT /F1 24 Tf /Pattern cs /P0 scn 10 20 Td ([name]) Tj ET',
      bbox: [0, 0, 300, 60],
      matrix: [1, 0, 0, 1, 100, 200],
      resources: { Font: { F1: font.ref }, Pattern: { P0: pattern } },
    });
    page.node.setXObject(PDFName.of('X'), form);
    page.pushOperators(drawObject('X'));

    const { pdf, report } = await fillPdf(await document.save(), { name: 'Ana Lima' });
    expect(report.replaced).toHaveLength(1);

    const output = await PDFDocument.load(pdf);
    const resources = output.getPage(0).node.Resources();
    const patterns = resources?.lookup(PDFName.of('Pattern'));
    expect(patterns).toBeInstanceOf(PDFDict);
    const matrices = (patterns as PDFDict).entries().map(([, value]) => {
      const dict = output.context.lookup(value);
      return dict instanceof PDFDict ? numbersOf(dict.lookup(PDFName.of('Matrix'))) : [];
    });
    expect(matrices).toContainEqual([1, 0, 0, 1, 100, 200]);
    expect(compact((await PdfTemplate.load(pdf)).pageTexts().join(''))).toBe('AnaLima');
  });

  it('detects the alignment of each copy of a repeated text box on its own', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([800, 300]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    const label = '[name]';
    const width = font.widthOfTextAtSize(label, 20);
    const form = addForm(document, {
      content: `BT /F1 20 Tf ${(200 - width) / 2} 20 Td (${label}) Tj ET`,
      bbox: [0, 0, 200, 60],
      resources: { Font: { F1: font.ref } },
    });
    page.node.setXObject(PDFName.of('X'), form);
    const content = document.context.stream('q 1 0 0 1 50 100 cm /X Do Q q 1 0 0 1 450 100 cm /X Do Q');
    page.node.set(PDFName.of('Contents'), document.context.register(content));

    const { report } = await fillPdf(await document.save(), { name: 'Maria Clara Antunes' });
    expect(report.replaced.map((item) => item.alignment)).toEqual(['center', 'center']);
  });

  it('registers the gradient on every page that shows the same text box', async () => {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const form = addForm(document, {
      content: 'BT /F1 24 Tf /Pattern cs /P0 scn 10 20 Td ([name]) Tj ET',
      bbox: [0, 0, 300, 60],
      matrix: [1, 0, 0, 1, 100, 200],
      resources: { Font: { F1: font.ref }, Pattern: { P0: axialPattern(document) } },
    });
    for (let index = 0; index < 2; index += 1) {
      const page = document.addPage([600, 400]);
      page.node.setXObject(PDFName.of('X'), form);
      page.pushOperators(drawObject('X'));
    }

    const { pdf, report } = await fillPdf(await document.save(), { name: 'Ana Lima' });
    expect(report.replaced).toHaveLength(2);
    const output = await PDFDocument.load(pdf);
    for (const page of output.getPages()) {
      const used = patternNamesUsed(page);
      expect(used.length).toBeGreaterThan(0);
      for (const name of used) expect(patternMatrix(output, page, name)).toEqual([1, 0, 0, 1, 100, 200]);
    }
  });

  it('places the gradient of a text box nested in another one', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([600, 400]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    const inner = addForm(document, {
      content: 'BT /F1 24 Tf /Pattern cs /P0 scn 0 20 Td ([name]) Tj ET',
      bbox: [0, 0, 300, 60],
      matrix: [1, 0, 0, 1, 10, 5],
      resources: { Font: { F1: font.ref }, Pattern: { P0: axialPattern(document) } },
    });
    const outer = addForm(document, {
      content: '/Inner Do',
      bbox: [0, 0, 400, 100],
      matrix: [1, 0, 0, 1, 100, 200],
      resources: { XObject: { Inner: inner } },
    });
    page.node.setXObject(PDFName.of('X'), outer);
    page.pushOperators(drawObject('X'));

    const { pdf } = await fillPdf(await document.save(), { name: 'Ana Lima' });
    const output = await PDFDocument.load(pdf);
    const [name] = patternNamesUsed(output.getPage(0));
    expect(patternMatrix(output, output.getPage(0), name)).toEqual([1, 0, 0, 1, 110, 205]);
  });

  it('places a tiling pattern fill of text inside a text box', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([600, 400]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    const tiling = document.context.register(document.context.stream('1 0 0 rg 0 0 5 10 re f 0 0 1 rg 5 0 5 10 re f', {
      PatternType: 1,
      PaintType: 1,
      TilingType: 1,
      BBox: [0, 0, 10, 10],
      XStep: 10,
      YStep: 10,
      Matrix: [2, 0, 0, 2, 0, 0],
      Resources: {},
    }));
    const form = addForm(document, {
      content: 'BT /F1 24 Tf /Pattern cs /T0 scn 10 20 Td ([name]) Tj ET',
      bbox: [0, 0, 300, 60],
      matrix: [1, 0, 0, 1, 100, 200],
      resources: { Font: { F1: font.ref }, Pattern: { T0: tiling } },
    });
    page.node.setXObject(PDFName.of('X'), form);
    page.pushOperators(drawObject('X'));

    const { pdf } = await fillPdf(await document.save(), { name: 'Ana Lima' });
    const output = await PDFDocument.load(pdf);
    const [name] = patternNamesUsed(output.getPage(0));
    expect(patternMatrix(output, output.getPage(0), name)).toEqual([2, 0, 0, 2, 100, 200]);
  });
});

describe('a text box that is drawn more than once', () => {
  // The text is neither at an edge of its box nor centred in it, so each copy is aligned by where
  // it sits on the page: the first is centred on the page, the second is not.
  const box = { content: 'BT /F1 20 Tf 37 20 Td (Hi [name] end) Tj ET', bbox: [0, 0, 300, 60] as [number, number, number, number] };
  const twice = 'q 1 0 0 1 208 200 cm /X Do Q q 1 0 0 1 20 100 cm /X Do Q';

  it.each([
    ['directly', () => rawPdf(twice, { forms: { X: box } })],
    ['nested in another box', () => rawPdf(twice.replaceAll('/X', '/Outer'), {
      forms: { X: box, Outer: { content: '/X Do', bbox: [0, 0, 300, 60], uses: ['X'] } },
    })],
  ])('keeps the text of a copy that is laid out differently, %s', async (_, build) => {
    const template = await build();
    const { pdf, report } = await fillPdf(template, { name: 'Bruno Carvalho' });

    expect(report.replaced.map((item) => item.alignment)).toEqual(['center', 'start']);
    expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['Hi Bruno Carvalho end\nHi Bruno Carvalho end']);
    // The centred copy moves "Hi " out of the shared stream. The other copy did not ask for that.
    const [, before] = await locate(template, 'Hi', 2);
    const [, after] = await locate(pdf, 'Hi', 2);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);

    // Text extraction cannot see whether the text is drawn the same way, so compare the pixels.
    const region = [before.x - 3, before.y - 6, before.x + await widthOf('Hi', 20) + 2, before.y + 18] as const;
    const original = pixelsIn(await renderPage(template), ...region);
    expect(inkIn(original)).toBeGreaterThan(50);
    expect(pixelsIn(await renderPage(pdf), ...region)).toEqual(original);
  });

  it('reports that each copy is filled on its own', async () => {
    const { report } = await fillPdf(await rawPdf(twice, { forms: { X: box } }), { name: 'Ana' });
    const warnings = report.warnings.filter((warning) => warning.code === 'REPEATED_TEXT_BLOCK');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toMatch(/Each copy was filled on its own/);
  });

  describe('as a footer on every page', () => {
    const footer = { content: 'BT /F1 12 Tf 0 0 Td (Page XX - Confidential) Tj ET', bbox: [0, -4, 300, 14] as [number, number, number, number] };
    const page = 'q 1 0 0 1 200 40 cm /F Do Q';
    const build = () => rawPdf([page, page, page, page], { forms: { F: footer } });

    it('gives each page its own value, and leaves kept and untouched copies as they were', async () => {
      const bytes = await build();
      const template = await PdfTemplate.load(bytes, { patterns: { n: /XX/ } });
      const { pdf, report } = await template.fill({
        // Narrower, missing, untouched, and exactly as wide as "XX" in Helvetica.
        n: ({ page: index, text }) => [1, null, text, 'YY'][index],
      });

      expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual([
        'Page 1 - Confidential',
        'Page XX - Confidential',
        'Page XX - Confidential',
        'Page YY - Confidential',
      ]);
      expect(report.replaced.map((item) => [item.page, item.index])).toEqual([[0, 0], [3, 3]]);
      expect(report.missingValues).toEqual(['n']);
      expect(report.warnings.map((warning) => warning.code)).toEqual(['REPEATED_TEXT_BLOCK']);

      // Pages 2 and 3 changed nothing, but the stream they share was changed for the other pages.
      // They are drawn from a copy of the box as it was. A reader must see no difference.
      for (const index of [1, 2]) {
        const original = await renderPage(bytes, index);
        expect(inkIn(pixelsIn(original, 195, 30, 340, 56))).toBeGreaterThan(200);
        expect((await renderPage(pdf, index)).data).toEqual(original.data);
      }
      // A value as wide as its placeholder moves nothing, so the rest of that copy is not asked for either.
      const rest = await locate(bytes, '- Confidential', 4);
      const filled = await locate(pdf, '- Confidential', 4);
      expect(filled[3].x).toBeCloseTo(rest[3].x, 6);
      expect(filled[0].x - rest[0].x).toBeCloseTo(await widthOf('1', 12) - await widthOf('XX', 12), 2);
    });
  });

  describe('a copy in which nothing is filled', () => {
    type Box = { content: string; bbox: [number, number, number, number]; uses?: string[] };
    const text = 'BT /F1 12 Tf 0 0 Td (Page XX - Confidential) Tj ET';
    const wide: [number, number, number, number] = [0, -4, 300, 14];
    const place = 'q 1 0 0 1 200 40 cm /F Do Q';
    const boxes: [string, Record<string, Box>][] = [
      ['cuts its text', { F: { content: text, bbox: [0, -4, 70, 14] } }],
      ['draws over its text', { F: { content: `${text} 0.8 0.2 0.2 rg 60 -4 40 18 re f`, bbox: wide } }],
      ['clips its text inside', { F: { content: `q 0 -4 50 18 re W n ${text} Q`, bbox: wide } }],
      ['is drawn by another box that cuts it', { X: { content: text, bbox: wide }, F: { content: '/X Do', bbox: [0, -4, 70, 14], uses: ['X'] } }],
    ];

    it.each(boxes)('looks as it did when the box %s', async (_, forms) => {
      const bytes = await rawPdf([place, place, place], { forms });
      const template = await PdfTemplate.load(bytes, { patterns: { n: /XX/ } });
      // Filled, kept for want of a value, and left untouched.
      const { pdf, report } = await template.fill({ n: ({ page, text: own }) => [1, null, own][page] });
      expect(report.replaced.map((item) => item.page)).toEqual([0]);
      expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['Page 1 - Confidential', 'Page XX - Confidential', 'Page XX - Confidential']);

      // The fill takes "XX" and the text after it out of the stream that the three pages share. Text
      // written back by the page would not be cut by the box, and would be drawn over what covers it.
      for (const index of [1, 2]) {
        const original = await renderPage(bytes, index);
        expect(inkIn(pixelsIn(original, 195, 30, 340, 56))).toBeGreaterThan(100);
        expect((await renderPage(pdf, index)).data).toEqual(original.data);
      }
    });

    it('looks as it did beside a copy that is filled on the same page', async () => {
      const forms = { F: { content: text, bbox: [0, -4, 70, 14] as [number, number, number, number] } };
      const bytes = await rawPdf(`${place} q 1 0 0 1 200 140 cm /F Do Q`, { forms });
      const template = await PdfTemplate.load(bytes, { patterns: { n: /XX/ } });
      // In reading order the copy higher on the page comes first. It is the one drawn last.
      const { pdf, report } = await template.fill({ n: ({ index, text: own }) => (index === 0 ? own : 7) });
      expect(report.replaced.map((item) => item.index)).toEqual([1]);
      expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['Page XX - Confidential\nPage 7 - Confidential']);
      const region = [195, 130, 400, 160] as const;
      const original = pixelsIn(await renderPage(bytes), ...region);
      expect(inkIn(original)).toBeGreaterThan(100);
      expect(pixelsIn(await renderPage(pdf), ...region)).toEqual(original);
    });

    it('keeps a copy again when the template is a PDF that was filled this way before', async () => {
      const bytes = await rawPdf([place, place, place], { forms: { F: { content: text, bbox: [0, -4, 70, 14] } } });
      const fillPage = async (input: Uint8Array, wanted: number) => {
        const template = await PdfTemplate.load(input, { patterns: { n: /XX/ } });
        return (await template.fill({ n: ({ page, text: own }) => (page === wanted ? page + 1 : own) })).pdf;
      };
      // The first fill leaves pages 2 and 3 with a copy of the box under a name of its own. The
      // second one changes that copy for page 2, and page 3 needs another name.
      const once = await fillPage(bytes, 0);
      const twice = await fillPage(once, 1);
      expect((await PdfTemplate.load(twice)).pageTexts()).toEqual(['Page 1 - Confidential', 'Page 2 - Confidential', 'Page XX - Confidential']);
      expect((await renderPage(twice, 2)).data).toEqual((await renderPage(bytes, 2)).data);
    });

    it('shares one copy of the box as it was between the pages that keep it', async () => {
      const bytes = await rawPdf([place, place, place, place], { forms: { F: { content: text, bbox: wide } } });
      const template = await PdfTemplate.load(bytes, { patterns: { n: /XX/ } });
      const { pdf } = await template.fill({ n: ({ page, text: own }) => (page === 0 ? 1 : own) });
      const document = await PDFDocument.load(pdf);
      const drawn = document.getPages().map((item) => {
        const content = new TextDecoder('latin1').decode(decodeStream(item.node.Contents() as PDFStream));
        const name = /\/(\S+) Do/.exec(content)?.[1] ?? '';
        const xObjects = item.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict);
        return xObjects?.get(PDFName.of(name));
      });
      expect(drawn[0]).toBeInstanceOf(PDFRef);
      expect(drawn[1]).toBeInstanceOf(PDFRef);
      expect(drawn[1]).not.toBe(drawn[0]);
      expect(drawn.slice(2)).toEqual([drawn[1], drawn[1]]);
    });
  });

  it('fills a box on the page where the text around it matches, and keeps it on the other', async () => {
    const amount = { content: 'BT /F1 12 Tf 0 0 Td (100) Tj ET', bbox: [0, -4, 100, 14] as [number, number, number, number] };
    const pageWith = async (label: string) => `BT /F1 12 Tf 40 300 Td (${label}) Tj ET q 1 0 0 1 ${40 + await widthOf(label, 12)} 300 cm /B Do Q`;
    const bytes = await rawPdf([await pageWith('Total: '), await pageWith('Item: ')], { forms: { B: amount } });
    const template = await PdfTemplate.load(bytes, { patterns: { total: /(?<=Total: )\d+/ } });
    expect(template.searchText()).toEqual(['Total: 100', 'Item: 100']);

    const { pdf, report } = await template.fill({ total: '250' });
    expect(report.replaced.map((item) => item.page)).toEqual([0]);
    expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['Total: 250', 'Item: 100']);
    const [before] = await locate(bytes, '100', 2).then((found) => found.filter((item) => item.page === 1));
    const [after] = await locate(pdf, '100');
    expect(after).toMatchObject({ page: 1, y: before.y });
    expect(after.x).toBeCloseTo(before.x, 6);
  });
});

describe('copies of a text box that inherit different spacing', () => {
  const first = 'q 1 0 0 1 50 100 cm /X Do Q';
  const boxOf = (content: string) => ({ content: `BT /F1 20 Tf 10 20 Td ${content} ET`, bbox: [0, 0, 400, 60] as [number, number, number, number] });

  describe.each([
    ['2 Tc', 2, 0],
    ['3 Tw', 0, 3],
  ])('with %s on the second page', (spacing, charSpacing, wordSpacing) => {
    const second = `${spacing} ${first}`;

    it.each([
      ['([n] end) Tj', { n: 'Ana' }],
      ['([n]) Tj ( end) Tj', { n: 'Ana' }],
      ['([a b] end) Tj', { ab: 'Ana' }],
    ])('puts the text after the value where each page spaces it, for %s', async (content, values) => {
      const { pdf } = await fillPdf(await rawPdf([first, second], { forms: { X: boxOf(content) } }), values);
      const ends = await locate(pdf, 'end', 2);
      const natural = 60 + await widthOf('Ana ', 20);
      expect(ends[0].x).toBeCloseTo(natural, 2);
      // Four glyphs come before "end", and one of them is a space.
      expect(ends[1].x).toBeCloseTo(natural + 4 * charSpacing + wordSpacing, 2);
    });

    it('leaves text in a far column of the same show operation where it was', async () => {
      const template = await rawPdf([first, second], { forms: { X: boxOf('[(Name: [n]) -6000 (Date)] TJ') } });
      const before = await locate(template, 'Date', 2);
      const { pdf } = await fillPdf(template, { n: 'Ana' });
      const after = await locate(pdf, 'Date', 2);
      expect(after.map((item) => item.x)).toEqual(before.map((item) => expect.closeTo(item.x, 6)));
    });
  });

  it('compares the copies by the adjustment to write, not by the advance', async () => {
    // In 20 pt Courier every glyph advances 12 pt. With 3 Tc and 80 Tz it still does: (12 + 3) x 0.8.
    // The adjustment that makes up for a removed glyph is -600 on one page and -750 on the other.
    const template = await rawPdf([first, `3 Tc 80 Tz ${first}`], { fonts: { F1: StandardFonts.Courier }, forms: { X: boxOf('([n] end) Tj') } });
    const before = await locate(template, 'end', 2);
    expect(before[1].x).toBeCloseTo(before[0].x, 6);
    const { pdf } = await fillPdf(template, { n: 'Ana' });
    const after = await locate(pdf, 'end', 2);
    expect(after.map((item) => item.x)).toEqual(before.map((item) => expect.closeTo(item.x, 6)));
  });

  it('makes up for each removed glyph with the state of its own copy', async () => {
    // The copies resolve to start and center, so "Hi " is taken out by one of them only, and the
    // removed glyphs of the one show operation come from two copies with different scaling.
    const content = 'BT /F1 20 Tf 37 20 Td [(Hi [name] end) -6000 (Date)] TJ ET';
    const template = await rawPdf(['q 1 0 0 1 20 100 cm /X Do Q', '80 Tz q 1 0 0 1 200.6 100 cm /X Do Q'], {
      fonts: { F1: StandardFonts.Courier },
      forms: { X: { content, bbox: [0, 0, 500, 60] } },
    });
    const before = await locate(template, 'Date', 2);
    const { pdf, report } = await fillPdf(template, { name: 'Bruno Carvalho' });
    expect(report.replaced.map((item) => item.alignment)).toEqual(['start', 'center']);
    const after = await locate(pdf, 'Date', 2);
    expect(after.map((item) => item.x)).toEqual(before.map((item) => expect.closeTo(item.x, 6)));
  });

  it('leaves every glyph of a kept copy in place when another copy takes a value of the same width', async () => {
    const bytes = await rawPdf([first, `2 Tc ${first}`], { forms: { X: boxOf('([n] end) Tj') } });
    const template = await PdfTemplate.load(bytes);
    // "[u]" is exactly as wide as "[n]" in Helvetica, so nothing on the first page moves.
    const { pdf, report } = await template.fill({ n: ({ page }) => (page === 0 ? '[u]' : null) });
    expect(report.replaced.map((item) => item.page)).toEqual([0]);
    for (const text of ['[n]', 'end']) {
      const [, before] = await locate(bytes, text, 2);
      const kept = (await locate(pdf, text, text === 'end' ? 2 : 1)).filter((item) => item.page === 1);
      expect(kept).toHaveLength(1);
      expect(kept[0].x).toBeCloseTo(before.x, 6);
      expect(kept[0].y).toBeCloseTo(before.y, 6);
    }
    const original = await renderPage(bytes, 1);
    expect((await renderPage(pdf, 1)).data).toEqual(original.data);
  });

  it.each([0, 1])('keeps the text after two placeholders that different copies fill, with 80 Tz on page %i', async (scaled) => {
    const pages = [first, first];
    pages[scaled] = `80 Tz ${first}`;
    const bytes = await rawPdf(pages, { fonts: { F1: StandardFonts.Courier }, forms: { X: boxOf('([a] [b] tail) Tj') } });
    const before = await locate(bytes, 'tail', 2);
    const template = await PdfTemplate.load(bytes);
    // Each value is as wide as its placeholder in Courier, so "tail" has no reason to move.
    const { pdf } = await template.fill({
      a: ({ page, text }) => (page === 0 ? 'ONE' : text),
      b: ({ page, text }) => (page === 1 ? 'TWO' : text),
    });
    expect((await PdfTemplate.load(pdf)).pageTexts()).toEqual(['ONE [b] tail', '[a] TWO tail']);
    const after = await locate(pdf, 'tail', 2);
    expect(after.map((item) => item.x)).toEqual(before.map((item) => expect.closeTo(item.x, 6)));
  });
});

function axialPattern(document: PDFDocument): PDFRef {
  const shading = document.context.register(document.context.obj({
    ShadingType: 2,
    ColorSpace: 'DeviceRGB',
    Coords: [0, 0, 300, 0],
    Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 },
    Extend: [true, true],
  }));
  return document.context.register(document.context.obj({ PatternType: 2, Shading: shading }));
}

function pageContent(page: PDFPage): string {
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray
    ? contents.asArray().map((_, index) => contents.lookup(index))
    : [contents];
  return streams
    .filter((stream): stream is PDFStream => stream instanceof PDFStream)
    .map((stream) => new TextDecoder('latin1').decode(decodeStream(stream)))
    .join('\n');
}

function patternNamesUsed(page: PDFPage): string[] {
  return [...pageContent(page).matchAll(/\/(\S+)\s+(?:scn|SCN)\b/g)].map((match) => match[1]);
}

function patternMatrix(document: PDFDocument, page: PDFPage, name: string): number[] {
  const patterns = page.node.Resources()?.lookup(PDFName.of('Pattern'));
  if (!(patterns instanceof PDFDict)) return [];
  const pattern = patterns.lookup(PDFName.of(name));
  const dict = pattern instanceof PDFStream ? pattern.dict : pattern;
  return dict instanceof PDFDict ? numbersOf(dict.lookup(PDFName.of('Matrix'))) : [];
}
