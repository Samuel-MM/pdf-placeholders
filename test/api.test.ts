import { describe, expect, it } from 'vitest';

import { PdfPlaceholdersError, PdfTemplate, fillPdf } from '../src/index.js';
import { ENCRYPTED_PDF, compact, fixture, font, makePdf, withUnalignedGlyphs } from './helpers.js';
import { inkIn, pixelsIn, renderPage } from './render.js';

async function textOf(pdf: Uint8Array): Promise<string> {
  return compact((await PdfTemplate.load(pdf)).pageTexts().join(''));
}

async function errorOf(promise: Promise<unknown>): Promise<PdfPlaceholdersError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PdfPlaceholdersError);
  return error as PdfPlaceholdersError;
}

describe('PdfTemplate', () => {
  it('can be filled many times from a single load', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: 'Hello [name]!', x: 50, y: 200 }]));
    const first = await template.fill({ name: 'Ana' });
    const second = await template.fill({ name: 'Bruno' });
    const third = await template.fill({ name: 'Carla' });
    expect(await textOf(first.pdf)).toBe('HelloAna!');
    expect(await textOf(second.pdf)).toBe('HelloBruno!');
    expect(await textOf(third.pdf)).toBe('HelloCarla!');
  });

  it('fills concurrently without mixing values', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '[name]', x: 50, y: 200 }]));
    const names = Array.from({ length: 8 }, (_, index) => `Person ${index}`);
    const results = await Promise.all(names.map((name) => template.fill({ name })));
    const texts = await Promise.all(results.map((result) => textOf(result.pdf)));
    expect(texts).toEqual(names.map(compact));
  });

  it('accepts an ArrayBuffer', async () => {
    const bytes = await makePdf([{ text: '[name]', x: 50, y: 200 }]);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const { pdf } = await fillPdf(buffer, { name: 'Ana' });
    expect(await textOf(pdf)).toBe('Ana');
  });

  it('supports custom delimiters', async () => {
    const bytes = await makePdf([{ text: 'Dear {{ first name }}, welcome to {{course}}.', x: 40, y: 200 }]);
    const template = await PdfTemplate.load(bytes, { delimiters: ['{{', '}}'] });
    expect(template.placeholders().map((item) => item.key)).toEqual(['firstname', 'course']);
    const { pdf } = await template.fill({ 'first name': 'Ana', '{{course}}': 'Design' });
    expect(await textOf(pdf)).toBe('DearAna,welcometoDesign.');
  });

  it('accepts numbers as values', async () => {
    const { pdf } = await fillPdf(await makePdf([{ text: 'Total: [hours] h', x: 50, y: 200 }]), { hours: 60 });
    expect(await textOf(pdf)).toBe('Total:60h');
  });

  it('reports a page without selectable text', async () => {
    const template = await PdfTemplate.load(await makePdf([]));
    expect(template.warnings).toHaveLength(1);
    expect(template.warnings[0]).toMatchObject({ code: 'NO_SELECTABLE_TEXT', page: 0 });
    expect(template.warnings[0].message).toMatch(/Page 1 has no selectable text/);
  });
});

describe('missing values', () => {
  const template = () => makePdf([{ text: '[a] and [b]', x: 50, y: 200 }]);

  it('keeps placeholders without value by default and reports them', async () => {
    const { pdf, report } = await fillPdf(await template(), { a: 'One', c: 'Unused' });
    expect(await textOf(pdf)).toBe('Oneand[b]');
    expect(report.missingValues).toEqual(['b']);
    expect(report.unusedValues).toEqual(['c']);
  });

  it('removes placeholders without value when asked', async () => {
    const { pdf } = await fillPdf(await template(), { a: 'One' }, { onMissing: 'remove' });
    expect(await textOf(pdf)).toBe('Oneand');
  });

  it('throws when asked and a value is missing', async () => {
    const error = await errorOf(fillPdf(await template(), { a: 'One' }, { onMissing: 'throw' }));
    expect(error.code).toBe('MISSING_VALUE');
    expect(error.message).toContain('[b]');
  });
});

describe('alignment', () => {
  it('accepts an alignment per placeholder', async () => {
    const bytes = await makePdf([{ text: '[left]', x: 50, y: 300 }, { text: '[right]', x: 400, y: 200 }]);
    const { report } = await fillPdf(bytes, { left: 'A', right: 'B' }, { align: { right: 'end' } });
    const byKey = Object.fromEntries(report.replaced.map((item) => [item.key, item.alignment]));
    expect(byKey).toEqual({ left: 'start', right: 'end' });
  });
});

describe('errors', () => {
  it('rejects a file that is not a PDF', async () => {
    const error = await errorOf(PdfTemplate.load(new TextEncoder().encode('not a pdf')));
    expect(error.code).toBe('INVALID_PDF');
  });

  it('rejects a password protected PDF', async () => {
    const error = await errorOf(PdfTemplate.load(ENCRYPTED_PDF));
    expect(error.code).toBe('ENCRYPTED_PDF');
  });

  it('explains when no font can write the value', async () => {
    const error = await errorOf(fillPdf(fixture('pdflib-basic.pdf'), { 'Nome do Aluno': '王小明' }));
    expect(error.code).toBe('MISSING_GLYPHS');
    expect(error.message).toContain('王小明');
  });

  it('rejects a font file that cannot be read', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const error = await errorOf(fillPdf(bytes, { a: '王小明' }, { fallbackFont: new TextEncoder().encode('not a font') }));
    expect(error.code).toBe('INVALID_FONT');
    expect(error.message).toMatch(/fallback font could not be read/);
  });

  it('rejects a font collection, which holds several fonts in one file', async () => {
    // A .ttc file with one font: a 16-byte header, then the font. Table offsets count from the start of the file.
    const single = font('Lato-Regular.ttf');
    const HEADER = 16;
    const collection = new Uint8Array(HEADER + single.length);
    const view = new DataView(collection.buffer);
    collection.set(new TextEncoder().encode('ttcf'));
    view.setUint32(4, 0x00010000);
    view.setUint32(8, 1);
    view.setUint32(12, HEADER);
    collection.set(single, HEADER);
    const tableCount = view.getUint16(HEADER + 4);
    for (let table = 0; table < tableCount; table += 1) {
      const offsetAt = HEADER + 12 + table * 16 + 8;
      view.setUint32(offsetAt, view.getUint32(offsetAt) + HEADER);
    }

    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const error = await errorOf(fillPdf(bytes, { a: 'Ana ₽' }, { fallbackFont: collection }));
    expect(error.code).toBe('INVALID_FONT');
    expect(error.message).toMatch(/fallback font could not be read/);
    expect((error.cause as Error).message).toMatch(/collection of fonts/);
  });

  it('moves on to the fallback font when the given font lacks a character', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const { pdf, report } = await fillPdf(bytes, { a: 'Ana ₽' }, {
      fonts: { Helvetica: font('Lato-Regular.ttf') },
      fallbackFont: font('Montserrat-Regular.ttf'),
    });
    expect(report.replaced[0].font).toBe('custom');
    expect(await textOf(pdf)).toBe('Ana₽');
  });

  it('does not write characters missing from every custom font with blank boxes', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const error = await errorOf(fillPdf(bytes, { a: '王小明' }, { fallbackFont: font('Lato-Regular.ttf') }));
    expect(error.code).toBe('MISSING_GLYPHS');
  });

  it('checks every kind of space when deciding whether a font can write a value', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const error = await errorOf(fillPdf(bytes, { a: '12\u202F345' }, { fallbackFont: font('Montserrat-Regular.ttf') }));
    expect(error.code).toBe('MISSING_GLYPHS');
  });

  it('rejects invalid options', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    expect((await errorOf(PdfTemplate.load(bytes, { delimiters: ['', ']'] }))).code).toBe('INVALID_OPTIONS');
    expect((await errorOf(fillPdf(bytes, { a: 'x' }, { maxWidthRatio: 2 }))).code).toBe('INVALID_OPTIONS');
  });
});

describe('custom fonts', () => {
  it('keeps the text of a letter that an earlier document used only with an accent', async () => {
    // "ú" is drawn with the glyph of "u" and the glyph of the accent. A parsed font is reused from one
    // fill to the next, and the "u" it met inside "ú" must still read as "u" when it is used on its own.
    const lato = font('Lato-Regular.ttf');
    const fill = async (value: string) => fillPdf(await makePdf([{ text: '[a]', x: 50, y: 200 }]), { a: value }, { fallbackFont: lato });
    await fill('ú ł');
    const { pdf, report } = await fill('um ł');
    expect(report.replaced[0].font).toBe('custom');
    expect(await textOf(pdf)).toBe('umł');
  });

  it('draws every glyph of a font that stores glyphs at odd offsets', async () => {
    // Only the glyphs in use are embedded. A font library that halves their offsets loses the odd ones,
    // and a reader then draws the wrong shapes.
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 200 }]);
    const regular = font('Lato-Regular.ttf');
    const value = 'Łódź ąęśćżń';
    const expected = await fillPdf(bytes, { a: value }, { fallbackFont: regular });
    const { pdf, report } = await fillPdf(bytes, { a: value }, { fallbackFont: withUnalignedGlyphs(regular) });
    expect(report.replaced[0].font).toBe('custom');

    const region = [40, 185, 300, 225] as const;
    const reference = pixelsIn(await renderPage(expected.pdf), ...region);
    expect(inkIn(reference)).toBeGreaterThan(500);
    expect(pixelsIn(await renderPage(pdf), ...region)).toEqual(reference);
  });
});
