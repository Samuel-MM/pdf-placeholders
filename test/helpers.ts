import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { PDFDocument, PDFName, type PDFRef, StandardFonts, rgb } from '@pdfme/pdf-lib';

import { TemplateDocument } from '../src/document.js';
import { PdfTemplate } from '../src/index.js';
import { applyToPoint } from '../src/matrix.js';
import { DEFAULT_DELIMITERS, deviceMatrix } from '../src/search.js';

export const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const privateFixturesDir = path.join(fixturesDir, 'private');

export function fixture(name: string): Uint8Array {
  return readFileSync(path.join(fixturesDir, name));
}

export function hasPrivateFixture(name: string): boolean {
  return existsSync(path.join(privateFixturesDir, name));
}

export function privateFixture(name: string): Uint8Array {
  return readFileSync(path.join(privateFixturesDir, name));
}

export function font(name: string): Uint8Array {
  return readFileSync(path.join(fixturesDir, 'fonts', name));
}

export const testFonts = {
  'Lato-Regular': font('Lato-Regular.ttf'),
  'Lato-Bold': font('Lato-Bold.ttf'),
  'Lato-Italic': font('Lato-Italic.ttf'),
  'Montserrat-Regular': font('Montserrat-Regular.ttf'),
  'Montserrat-SemiBold': font('Montserrat-SemiBold.ttf'),
};

/**
 * A copy of a TrueType font in which every glyph takes an odd number of bytes, so that glyphs start
 * at odd offsets. San Francisco and STIX Two Text, among others, are stored like this.
 */
export function withUnalignedGlyphs(source: Uint8Array): Uint8Array {
  const input = Buffer.from(source);
  const tableCount = input.readUInt16BE(4);
  const tables = new Map<string, Buffer>();
  for (let index = 0; index < tableCount; index += 1) {
    const record = 12 + index * 16;
    const offset = input.readUInt32BE(record + 8);
    tables.set(input.toString('latin1', record, record + 4), input.subarray(offset, offset + input.readUInt32BE(record + 12)));
  }
  const table = (tag: string): Buffer => {
    const found = tables.get(tag);
    if (!found) throw new Error(`The font has no ${tag} table`);
    return found;
  };

  const glyf = table('glyf');
  const loca = table('loca');
  const head = Buffer.from(table('head'));
  const LOCA_FORMAT = 50;
  const longOffsets = head.readInt16BE(LOCA_FORMAT) !== 0;
  const offsetOf = (glyph: number): number => (longOffsets ? loca.readUInt32BE(glyph * 4) : loca.readUInt16BE(glyph * 2) * 2);
  const glyphCount = table('maxp').readUInt16BE(4);
  const glyphs: Buffer[] = [];
  const offsets = Buffer.alloc((glyphCount + 1) * 4);
  let end = 0;
  for (let glyph = 0; glyph < glyphCount; glyph += 1) {
    const data = glyf.subarray(offsetOf(glyph), offsetOf(glyph + 1));
    // A glyph without an outline stays empty. Any other glyph gets a byte of padding when its length is even.
    const stored = data.length > 0 && data.length % 2 === 0 ? Buffer.concat([data, Buffer.alloc(1)]) : data;
    offsets.writeUInt32BE(end, glyph * 4);
    glyphs.push(stored);
    end += stored.length;
  }
  offsets.writeUInt32BE(end, glyphCount * 4);
  // Offsets of four bytes can be odd. Offsets of two bytes hold half the position, so they cannot.
  head.writeInt16BE(1, LOCA_FORMAT);
  tables.set('glyf', Buffer.concat(glyphs)).set('loca', offsets).set('head', head);

  // The table checksums are left as they were. Nothing that reads the font here checks them.
  const directory = Buffer.from(input.subarray(0, 12 + tableCount * 16));
  const parts: Buffer[] = [directory];
  let position = directory.length;
  [...tables.values()].forEach((data, index) => {
    const record = 12 + index * 16;
    directory.writeUInt32BE(position, record + 8);
    directory.writeUInt32BE(data.length, record + 12);
    const padding = Buffer.alloc((4 - (data.length % 4)) % 4);
    parts.push(data, padding);
    position += data.length + padding.length;
  });
  return new Uint8Array(Buffer.concat(parts));
}

export const certificateValues = {
  'Nome do Aluno': 'Maria Clara Antunes de Souza',
  'Nome do Curso': 'Inglês Avançado para Negócios',
  'Data de Conclusão': '9 de dezembro de 2026',
  'Código de Verificação': 'UNI-7F3K-92QX',
};

export function compact(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

export async function makePdf(lines: { text: string; x: number; y: number; size?: number }[]): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const page = document.addPage([600, 400]);
  const helvetica = await document.embedFont(StandardFonts.Helvetica);
  page.drawRectangle({ x: 0, y: 0, width: 600, height: 400, color: rgb(0.95, 0.9, 0.8) });
  for (const line of lines) {
    page.drawText(line.text, { x: line.x, y: line.y, size: line.size ?? 18, font: helvetica });
  }
  return document.save();
}

export const ENCRYPTED_PDF = new TextEncoder().encode([
  '%PDF-1.4',
  '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
  '2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj',
  '3 0 obj << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >> endobj',
  'trailer << /Root 1 0 R /Encrypt 3 0 R >>',
  '%%EOF',
].join('\n'));

export interface RawForm {
  content: string;
  bbox: [number, number, number, number];
  matrix?: [number, number, number, number, number, number];
  /** Names of other forms of the same document that this one draws. They must be listed before it. */
  uses?: string[];
}

export interface RawPdfOptions {
  size?: [number, number];
  /** Standard fonts by resource name. `F1` is Helvetica unless it is given. */
  fonts?: Record<string, StandardFonts>;
  /** Form XObjects by resource name, available to every page and to the forms listed after them. */
  forms?: Record<string, RawForm>;
}

/** Builds a PDF from hand-written content streams, one per page, to control exactly how text is drawn. */
export async function rawPdf(pages: string | string[], options: RawPdfOptions = {}): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const { context } = document;
  const fonts: Record<string, PDFRef> = {};
  for (const [name, standard] of Object.entries({ F1: StandardFonts.Helvetica, ...options.fonts })) {
    fonts[name] = (await document.embedFont(standard)).ref;
  }
  const forms: Record<string, PDFRef> = {};
  for (const [name, form] of Object.entries(options.forms ?? {})) {
    const used = Object.fromEntries((form.uses ?? []).map((other) => [other, forms[other]]));
    forms[name] = context.register(context.stream(form.content, {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: form.bbox,
      ...(form.matrix ? { Matrix: form.matrix } : {}),
      Resources: { Font: fonts, ...(form.uses ? { XObject: used } : {}) },
    }));
  }
  for (const content of Array.isArray(pages) ? pages : [pages]) {
    const page = document.addPage(options.size ?? [600, 400]);
    for (const [name, ref] of Object.entries(fonts)) page.node.setFontDictionary(PDFName.of(name), ref);
    for (const [name, ref] of Object.entries(forms)) page.node.setXObject(PDFName.of(name), ref);
    page.node.set(PDFName.of('Contents'), context.register(context.stream(content)));
  }
  return document.save();
}

export interface LocatedText {
  page: number;
  x: number;
  y: number;
}

/**
 * Where a piece of text starts in a PDF, whatever spacing it has, in reading order. Fails unless it
 * is there exactly `count` times. The public API gives no position for text that is not a
 * placeholder, so this reads the glyphs that the library found.
 */
export async function locate(pdf: Uint8Array, text: string, count = 1): Promise<LocatedText[]> {
  const document = await TemplateDocument.open(pdf, DEFAULT_DELIMITERS);
  const wanted = compact(text);
  const found: LocatedText[] = [];
  document['pages'].forEach(({ text: { glyphs } }, page) => {
    const owners: number[] = [];
    let all = '';
    glyphs.forEach((glyph, index) => {
      const chars = compact(glyph.unicode);
      all += chars;
      for (let unit = 0; unit < chars.length; unit += 1) owners.push(index);
    });
    for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) {
      const [x, y] = applyToPoint(deviceMatrix(glyphs[owners[at]]), 0, 0);
      found.push({ page, x, y });
    }
  });
  if (found.length !== count) throw new Error(`Expected ${count} of "${text}" but found ${found.length}.`);
  return found.sort((first, second) => first.page - second.page || second.y - first.y || first.x - second.x);
}

/** The text of every page, without spacing. */
export async function compactTexts(pdf: Uint8Array): Promise<string[]> {
  return (await PdfTemplate.load(pdf)).pageTexts().map(compact);
}

let helvetica: Promise<{ widthOfTextAtSize: (text: string, size: number) => number }> | undefined;

/**
 * The width of text as a content stream draws it in a standard font: the sum of the glyph widths.
 * pdf-lib adds kerning pairs when it measures a string, and a `Tj` does not.
 */
export async function widthOf(text: string, size: number, font: StandardFonts = StandardFonts.Helvetica): Promise<number> {
  const embedded = font === StandardFonts.Helvetica
    ? await (helvetica ??= PDFDocument.create().then((document) => document.embedFont(StandardFonts.Helvetica)))
    : await (await PDFDocument.create()).embedFont(font);
  return [...text].reduce((sum, char) => sum + embedded.widthOfTextAtSize(char, size), 0);
}
