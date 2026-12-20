import fontkit from '@pdf-lib/fontkit';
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

export const cachedFontkit: Fontkit = {
  create(data: Uint8Array, postscriptName?: string): FontkitFont {
    if (postscriptName) return fontkit.create(data, postscriptName);
    let font = parsedFonts.get(data);
    if (!font) {
      font = fontkit.create(data);
      parsedFonts.set(data, font);
    }
    return font;
  },
};
