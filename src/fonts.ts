import { Encodings, Font as StandardFont } from '@pdf-lib/standard-fonts';
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from '@pdfme/pdf-lib';

import { parseToUnicode } from './toUnicode.js';

export interface DecodedGlyph {
  code: number;
  byteLength: number;
  unicode: string;
  width: number;
  isWordSpace: boolean;
}

export type EncodeResult =
  | { ok: true; bytes: Uint8Array; glyphs: DecodedGlyph[] }
  | { ok: false; missing: string[] };

const STANDARD_FONT_ALIASES: Record<string, string> = {
  Helvetica: 'Helvetica',
  'Helvetica-Bold': 'Helvetica-Bold',
  'Helvetica-Oblique': 'Helvetica-Oblique',
  'Helvetica-BoldOblique': 'Helvetica-BoldOblique',
  Arial: 'Helvetica',
  'Arial-Bold': 'Helvetica-Bold',
  'Arial,Bold': 'Helvetica-Bold',
  ArialMT: 'Helvetica',
  'Times-Roman': 'Times-Roman',
  'Times-Bold': 'Times-Bold',
  'Times-Italic': 'Times-Italic',
  'Times-BoldItalic': 'Times-BoldItalic',
  TimesNewRoman: 'Times-Roman',
  TimesNewRomanPSMT: 'Times-Roman',
  Courier: 'Courier',
  'Courier-Bold': 'Courier-Bold',
  'Courier-Oblique': 'Courier-Oblique',
  'Courier-BoldOblique': 'Courier-BoldOblique',
  CourierNew: 'Courier',
  Symbol: 'Symbol',
  ZapfDingbats: 'ZapfDingbats',
};

interface CodeEntry {
  unicode: string;
  name: string;
}

function buildWinAnsiTable(): { byCode: Map<number, CodeEntry>; byName: Map<string, string> } {
  const byCode = new Map<number, CodeEntry>();
  const byName = new Map<string, string>();
  for (const encoding of [Encodings.WinAnsi, Encodings.Symbol]) {
    for (const codePoint of encoding.supportedCodePoints) {
      const { code, name } = encoding.encodeUnicodeCodePoint(codePoint);
      const unicode = String.fromCodePoint(codePoint);
      if (encoding === Encodings.WinAnsi && !byCode.has(code)) byCode.set(code, { unicode, name });
      if (!byName.has(name)) byName.set(name, unicode);
    }
  }
  byName.set('fi', 'ﬁ');
  byName.set('fl', 'ﬂ');
  byName.set('ff', 'ﬀ');
  return { byCode, byName };
}

const WIN_ANSI = buildWinAnsiTable();

function glyphNameToUnicode(name: string): string {
  const known = WIN_ANSI.byName.get(name);
  if (known) return known;
  const uni = /^uni([0-9A-Fa-f]{4})+$/.exec(name);
  if (uni) {
    const hex = name.slice(3);
    const units: number[] = [];
    for (let index = 0; index < hex.length; index += 4) units.push(parseInt(hex.slice(index, index + 4), 16));
    return String.fromCharCode(...units);
  }
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) return String.fromCodePoint(parseInt(u[1], 16));
  const base = name.split('.')[0];
  if (base !== name) return glyphNameToUnicode(base);
  return '';
}

function lookup(dict: PDFDict | undefined, key: string): PDFObject | undefined {
  return dict?.lookup(PDFName.of(key));
}

function lookupName(dict: PDFDict | undefined, key: string): string | undefined {
  const value = lookup(dict, key);
  return value instanceof PDFName ? value.decodeText() : undefined;
}

function lookupNumber(dict: PDFDict | undefined, key: string): number | undefined {
  const value = lookup(dict, key);
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function lookupDict(dict: PDFDict | undefined, key: string): PDFDict | undefined {
  const value = lookup(dict, key);
  return value instanceof PDFDict ? value : undefined;
}

function lookupArray(dict: PDFDict | undefined, key: string): PDFArray | undefined {
  const value = lookup(dict, key);
  return value instanceof PDFArray ? value : undefined;
}

function arrayNumbers(array: PDFArray | undefined): number[] {
  if (!array) return [];
  const numbers: number[] = [];
  for (let index = 0; index < array.size(); index += 1) {
    const item = array.lookup(index);
    numbers.push(item instanceof PDFNumber ? item.asNumber() : 0);
  }
  return numbers;
}

export function decodeStream(stream: PDFStream): Uint8Array {
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
  const withContents = stream as unknown as { getUnencodedContents?: () => Uint8Array };
  if (withContents.getUnencodedContents) return withContents.getUnencodedContents();
  return stream.getContents();
}

const MAX_CID = 0xffff;
const MAX_WIDTH_WRITES = 0x40000;

function parseCidWidths(array: PDFArray | undefined): Map<number, number> {
  const widths = new Map<number, number>();
  if (!array) return widths;
  let index = 0;
  let writes = 0;
  while (index < array.size()) {
    const first = array.lookup(index);
    const second = array.lookup(index + 1);
    if (!(first instanceof PDFNumber)) break;
    const start = Math.max(0, Math.trunc(first.asNumber()));
    if (second instanceof PDFArray) {
      const items = arrayNumbers(second);
      const end = Math.min(MAX_CID, start + items.length - 1);
      for (let code = start; code <= end; code += 1) widths.set(code, items[code - start]);
      index += 2;
    } else {
      const end = Math.min(MAX_CID, second instanceof PDFNumber ? Math.trunc(second.asNumber()) : start);
      const third = array.lookup(index + 2);
      const width = third instanceof PDFNumber ? third.asNumber() : 0;
      for (let code = start; code <= end && writes < MAX_WIDTH_WRITES; code += 1, writes += 1) widths.set(code, width);
      index += 3;
    }
  }
  return widths;
}

export type FontKind = 'type0' | 'type3' | 'simple';

export class PdfFontInfo {
  readonly usedCodes = new Set<number>();
  readonly kind: FontKind;
  readonly baseName: string;
  readonly codeBytes: 1 | 2;
  readonly embedded: boolean;
  readonly supported: boolean;
  private readonly toUnicode: Map<number, string> | null;
  private readonly differences = new Map<number, string>();
  private readonly widthOf: (code: number) => number;
  private reverse: Map<string, number> | null = null;
  private winAnsiBase = false;

  constructor(dict: PDFDict) {
    const subtype = lookupName(dict, 'Subtype');
    const rawBaseName = lookupName(dict, 'BaseFont')
      ?? lookupName(lookupDict(dict, 'FontDescriptor'), 'FontName')
      ?? lookupName(dict, 'Name')
      ?? 'Unnamed';
    this.baseName = rawBaseName.replace(/^[A-Z]{6}\+/, '');
    this.kind = subtype === 'Type0' ? 'type0' : subtype === 'Type3' ? 'type3' : 'simple';
    this.codeBytes = this.kind === 'type0' ? 2 : 1;

    const toUnicodeStream = lookup(dict, 'ToUnicode');
    this.toUnicode = toUnicodeStream instanceof PDFStream
      ? parseToUnicode(Buffer.from(decodeStream(toUnicodeStream)).toString('latin1')).map
      : null;

    if (this.kind === 'type0') {
      const encoding = lookupName(dict, 'Encoding');
      this.supported = encoding === 'Identity-H';
      const descendant = lookupArray(dict, 'DescendantFonts')?.lookup(0);
      const cidFont = descendant instanceof PDFDict ? descendant : undefined;
      const defaultWidth = lookupNumber(cidFont, 'DW') ?? 1000;
      const widths = parseCidWidths(lookupArray(cidFont, 'W'));
      const descriptor = lookupDict(cidFont, 'FontDescriptor');
      this.embedded = ['FontFile', 'FontFile2', 'FontFile3'].some((key) => lookup(descriptor, key) !== undefined);
      this.widthOf = (code) => (widths.get(code) ?? defaultWidth) / 1000;
      return;
    }

    this.supported = true;
    const encodingName = lookupName(dict, 'Encoding') ?? lookupName(lookupDict(dict, 'Encoding'), 'BaseEncoding');
    this.winAnsiBase = encodingName === 'WinAnsiEncoding';
    this.readDifferences(dict);
    const descriptor = lookupDict(dict, 'FontDescriptor');
    this.embedded = this.kind === 'type3'
      || ['FontFile', 'FontFile2', 'FontFile3'].some((key) => lookup(descriptor, key) !== undefined);
    const firstChar = lookupNumber(dict, 'FirstChar') ?? 0;
    const widths = arrayNumbers(lookupArray(dict, 'Widths'));
    const missingWidth = lookupNumber(descriptor, 'MissingWidth') ?? 0;

    if (this.kind === 'type3') {
      const scale = arrayNumbers(lookupArray(dict, 'FontMatrix'))[0] ?? 0.001;
      this.widthOf = (code) => (widths[code - firstChar] ?? 0) * scale;
      return;
    }

    const standardName = STANDARD_FONT_ALIASES[this.baseName];
    if (widths.length === 0 && standardName) {
      const metrics = StandardFont.load(standardName as never);
      this.widthOf = (code) => ((metrics.getWidthOfGlyph(this.glyphName(code)) ?? 0) as number) / 1000;
      return;
    }
    this.widthOf = (code) => (widths[code - firstChar] ?? missingWidth) / 1000;
  }

  private readDifferences(dict: PDFDict): void {
    const encoding = lookupDict(dict, 'Encoding');
    const differences = lookupArray(encoding, 'Differences');
    if (!differences) return;
    let code = 0;
    for (let index = 0; index < differences.size(); index += 1) {
      const item = differences.lookup(index);
      if (item instanceof PDFNumber) {
        code = item.asNumber();
      } else if (item instanceof PDFName) {
        this.differences.set(code, item.decodeText());
        code += 1;
      }
    }
  }

  private glyphName(code: number): string {
    return this.differences.get(code) ?? WIN_ANSI.byCode.get(code)?.name ?? '';
  }

  unicodeOf(code: number): string {
    const mapped = this.toUnicode?.get(code);
    if (mapped !== undefined) return mapped;
    if (this.codeBytes === 2) return '';
    const difference = this.differences.get(code);
    if (difference) return glyphNameToUnicode(difference);
    return WIN_ANSI.byCode.get(code)?.unicode ?? '';
  }

  decode(bytes: Uint8Array): DecodedGlyph[] {
    const glyphs: DecodedGlyph[] = [];
    for (let index = 0; index + this.codeBytes <= bytes.length; index += this.codeBytes) {
      const code = this.codeBytes === 2 ? (bytes[index] << 8) | bytes[index + 1] : bytes[index];
      glyphs.push({
        code,
        byteLength: this.codeBytes,
        unicode: this.unicodeOf(code),
        width: this.widthOf(code),
        isWordSpace: this.codeBytes === 1 && code === 32,
      });
    }
    return glyphs;
  }

  markUsed(code: number): void {
    if (this.usedCodes.has(code)) return;
    this.usedCodes.add(code);
    this.reverse = null;
  }

  private reverseMap(): Map<string, number> {
    if (this.reverse) return this.reverse;
    const reverse = new Map<string, number>();
    const candidates = this.embedded || this.kind !== 'simple' || !this.winAnsiBase
      ? [...this.usedCodes].sort((first, second) => first - second)
      : Array.from({ length: 256 }, (_, code) => code);
    for (const code of candidates) {
      const unicode = this.unicodeOf(code);
      if (unicode && !reverse.has(unicode)) reverse.set(unicode, code);
    }
    this.reverse = reverse;
    return reverse;
  }

  encode(text: string): EncodeResult {
    const reverse = this.reverseMap();
    const codes: number[] = [];
    const missing: string[] = [];
    let index = 0;
    while (index < text.length) {
      let matched = false;
      for (let length = Math.min(3, text.length - index); length >= 1; length -= 1) {
        const code = reverse.get(text.slice(index, index + length));
        if (code !== undefined) {
          codes.push(code);
          index += length;
          matched = true;
          break;
        }
      }
      if (!matched) {
        const codePoint = text.codePointAt(index) ?? 0;
        const char = String.fromCodePoint(codePoint);
        if (!missing.includes(char)) missing.push(char);
        index += char.length;
      }
    }
    if (missing.length > 0) return { ok: false, missing };
    const bytes = new Uint8Array(codes.length * this.codeBytes);
    codes.forEach((code, position) => {
      if (this.codeBytes === 2) {
        bytes[position * 2] = code >> 8;
        bytes[position * 2 + 1] = code & 0xff;
      } else {
        bytes[position] = code;
      }
    });
    return { ok: true, bytes, glyphs: this.decode(bytes) };
  }
}
