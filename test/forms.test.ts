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
import { compact } from './helpers.js';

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
