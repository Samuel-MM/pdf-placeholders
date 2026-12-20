import * as fontkit from 'fontkit';
import type { PDFDocument } from '@pdfme/pdf-lib';

type Fontkit = Parameters<PDFDocument['registerFontkit']>[0];
type FontkitFont = ReturnType<Fontkit['create']>;

const parsedFonts = new WeakMap<Uint8Array, FontkitFont>();
const viewsOfBuffers = new WeakMap<ArrayBuffer, Uint8Array>();

export function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  let view = viewsOfBuffers.get(input);
  if (!view) {
    view = new Uint8Array(input);
    viewsOfBuffers.set(input, view);
  }
  return view;
}

export function coversText(data: Uint8Array, text: string): boolean {
  const font = cachedFontkit.create(data);
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (char === ' ') continue;
    if (!font.hasGlyphForCodePoint(codePoint)) return false;
  }
  return true;
}

/**
 * Parses a font file. fontkit returns a collection for a `.ttc` file, and `null` for a name that a
 * collection does not hold. Neither can be embedded as a font.
 */
function parse(data: Uint8Array, postscriptName?: string): FontkitFont {
  // fontkit reads any Uint8Array. Its type declarations still ask for a Buffer.
  const bytes = data as Buffer;
  const font = postscriptName ? fontkit.create(bytes, postscriptName) : fontkit.create(bytes);
  if (!font) throw new Error(`The font collection has no font named ${postscriptName}.`);
  if (!('hasGlyphForCodePoint' in font)) throw new Error('The file is a collection of fonts, not a single font.');
  // fontkit and pdf-lib each describe a font with types of their own.
  return font as unknown as FontkitFont;
}

export const cachedFontkit: Fontkit = {
  create(data: Uint8Array, postscriptName?: string): FontkitFont {
    if (postscriptName) return parse(data, postscriptName);
    let font = parsedFonts.get(data);
    if (!font) {
      font = parse(data);
      parsedFonts.set(data, font);
    }
    return font;
  },
};
