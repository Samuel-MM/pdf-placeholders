import {
  EncryptedPDFError,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFStream,
  StandardFonts,
} from '@pdfme/pdf-lib';

import { type Operation, type Token, bytesToken, parseContentStream, serializeContentStream } from './contentStream.js';
import { PdfPlaceholdersError } from './errors.js';
import { cachedFontkit, coversText, toBytes } from './fontkitCache.js';
import { PdfFontInfo, decodeStream } from './fonts.js';
import {
  type ContentScope,
  type FontResolver,
  type FormReference,
  type PageText,
  type PlacedGlyph,
  interpretPage,
} from './interpreter.js';
import { type Matrix, IDENTITY, applyToPoint, invert, isIdentity, multiply } from './matrix.js';
import {
  type ResourceCategory,
  type TextRun,
  emitRun,
  kernFor,
  rebuildShowOperation,
  runFromGlyphs,
  shiftedDeviceMatrix,
} from './rewrite.js';
import {
  type Delimiters,
  GlyphIndex,
  type Occurrence,
  type SearchPattern,
  SearchText,
  type TextLine,
  type TextMatch,
  delimitedOccurrences,
  deviceMatrix,
  groupMatchesIntoLines,
  isWidenedDuplicate,
  matchProblem,
  patternOccurrences,
  resolveOverlaps,
  splitMatchByLine,
} from './search.js';
import type {
  Alignment,
  FillOptions,
  FillReport,
  FillResult,
  FontSource,
  FoundText,
  PdfWarning,
  PlaceholderInfo,
  ResolvedAlignment,
} from './types.js';

export interface SearchConfig {
  delimiters: Delimiters | null;
  patterns: SearchPattern[];
}

type ScopeOwner =
  | { kind: 'page'; page: PDFPage; resources: PDFDict }
  | { kind: 'form'; ref: PDFRef; stream: PDFStream; resources: PDFDict };

interface PageModel {
  page: PDFPage;
  text: PageText;
  matches: Occurrence[];
  search: SearchText | null;
  index: GlyphIndex | null;
  reading: ReadingLayout | null;
  warnings: PdfWarning[];
}

interface Piece extends TextMatch {
  value: string;
  first: boolean;
}

interface Replacement {
  match: Piece;
  value: string;
  fontResource: string;
  bytes: Uint8Array;
  glyphCount: number;
  spaceCount: number;
  baseWidth: (size: number) => number;
  fontSize: number;
  source: FontSource;
}

interface ScopeEdits {
  removals: Map<number, PlacedGlyph[]>;
  insertions: Map<number, Operation[]>;
}

function readPageContent(page: PDFPage): Uint8Array {
  const contents = page.node.Contents();
  const streams: PDFStream[] = [];
  if (contents instanceof PDFStream) streams.push(contents);
  if (contents instanceof PDFArray) {
    for (let index = 0; index < contents.size(); index += 1) {
      const item = contents.lookup(index);
      if (item instanceof PDFStream) streams.push(item);
    }
  }
  const parts = streams.map(decodeStream);
  const total = parts.reduce((sum, part) => sum + part.length + 1, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    joined[offset + part.length] = 0x0a;
    offset += part.length + 1;
  }
  return joined;
}

function formMatrix(stream: PDFStream): Matrix {
  return matrixOf(stream.dict.lookup(PDFName.of('Matrix')));
}

function matrixOf(matrix: unknown): Matrix {
  if (!(matrix instanceof PDFArray) || matrix.size() !== 6) return IDENTITY;
  return matrix.asArray().map((_, index) => {
    const item = matrix.lookup(index);
    return item instanceof PDFNumber ? item.asNumber() : 0;
  }) as unknown as Matrix;
}

function formBBox(stream: PDFStream): [number, number, number, number] | null {
  const bbox = stream.dict.lookup(PDFName.of('BBox'));
  if (!(bbox instanceof PDFArray) || bbox.size() !== 4) return null;
  const [x0, y0, x1, y1] = bbox.asArray().map((_, index) => {
    const item = bbox.lookup(index);
    return item instanceof PDFNumber ? item.asNumber() : 0;
  });
  return [x0, y0, x1, y1];
}

function alignmentWithin(startX: number, endX: number, left: number, right: number, tolerance: number): ResolvedAlignment | null {
  const touchesStart = Math.abs(startX - left) <= tolerance;
  const touchesEnd = Math.abs(endX - right) <= tolerance;
  const centered = Math.abs((startX + endX) / 2 - (left + right) / 2) <= tolerance;
  if (touchesStart && touchesEnd) return null;
  if (centered) return 'center';
  if (touchesStart) return 'start';
  if (touchesEnd) return 'end';
  return null;
}

function requestedAlignment(line: TextLine<Piece>, option: FillOptions['align']): Alignment {
  if (option === undefined) return 'auto';
  if (typeof option === 'string') return option;
  for (const match of line.matches) {
    const value = option[match.key];
    if (value) return value;
  }
  return 'auto';
}

function lineAlignment(line: TextLine<Piece>, page: PDFPage, requested: Alignment): ResolvedAlignment {
  if (requested !== 'auto') return requested;
  const axisAligned = Math.abs(line.frame[1]) < 1e-6 && Math.abs(line.frame[2]) < 1e-6;
  if (!axisAligned) return 'start';
  const first = applyToPoint(line.frame, line.glyphs[0].start, 0)[0];
  const last = applyToPoint(line.frame, line.glyphs[line.glyphs.length - 1].end, 0)[0];
  const startX = Math.min(first, last);
  const endX = Math.max(first, last);
  const fontSize = Math.abs(line.fontSize * line.frame[3]);

  const textBox = line.matches[0].glyphs[0].invocation.box;
  if (textBox && textBox.right - textBox.left < page.getCropBox().width * 0.98) {
    const inBox = alignmentWithin(startX, endX, textBox.left, textBox.right, Math.max(1, fontSize * 0.25));
    if (inBox) return inBox;
  }

  const box = page.getCropBox();
  const inPage = alignmentWithin(startX, endX, box.x, box.x + box.width, box.width * 0.03);
  return inPage === 'center' ? 'center' : 'start';
}

function streamPosition(glyph: PlacedGlyph): number {
  return glyph.elementIndex * 0x4000000 + glyph.byteStart;
}

const KERN_TOLERANCE = 1e-3;

// After these operators the position of text no longer depends on the text shown before.
const SETS_TEXT_POSITION = new Set(['Td', 'TD', 'Tm', 'T*', "'", '"', 'BT', 'ET']);

interface ReadingLayout {
  order: Int32Array;
  line: Int32Array;
  place: Int32Array;
  x: Float64Array;
}

function readingLayout(glyphs: PlacedGlyph[]): ReadingLayout {
  const count = glyphs.length;
  const x = new Float64Array(count);
  const heights = new Float64Array(count);
  // Pages have far fewer baselines than glyphs, so the glyphs are bucketed by height and only the
  // heights are sorted.
  const byHeight = new Map<number, number[]>();
  for (let index = 0; index < count; index += 1) {
    const glyph = glyphs[index];
    const device = deviceMatrix(glyph);
    x[index] = device[4];
    heights[index] = Math.abs(glyph.state.fontSize * Math.hypot(device[2], device[3])) || 1;
    const bucket = byHeight.get(device[5]);
    if (bucket) bucket.push(index);
    else byHeight.set(device[5], [index]);
  }
  const order = new Int32Array(count);
  const line = new Int32Array(count);
  const place = new Int32Array(count);
  let position = 0;
  let current = -1;
  let lineY = 0;
  let lineHeight = 0;
  for (const y of [...byHeight.keys()].sort((first, second) => second - first)) {
    for (const index of byHeight.get(y) ?? []) {
      if (current < 0 || !(Math.abs(lineY - y) <= Math.min(lineHeight, heights[index]) * 0.4)) {
        current += 1;
        lineY = y;
        lineHeight = heights[index];
      }
      line[index] = current;
      place[index] = position;
      order[position] = index;
      position += 1;
    }
  }
  return { order, line, place, x };
}

function readingLines(glyphs: PlacedGlyph[]): PlacedGlyph[][] {
  const { order, line, x } = readingLayout(glyphs);
  const lines: number[][] = [];
  for (const index of order) {
    if (line[index] === lines.length) lines.push([index]);
    else lines[line[index]].push(index);
  }
  return lines.map((members) => members.sort((first, second) => x[first] - x[second]).map((index) => glyphs[index]));
}

function locate(first: PlacedGlyph): Pick<FoundText, 'x' | 'y' | 'fontName' | 'fontSize'> {
  const device = deviceMatrix(first);
  const [x, y] = applyToPoint(device, 0, 0);
  return {
    x,
    y,
    fontName: first.state.font?.baseName ?? '',
    fontSize: Math.abs(first.state.fontSize * Math.hypot(device[2], device[3])),
  };
}

function countOf(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

// The label of a placeholder that wraps has the whitespace of the PDF.
function oneLine(label: string): string {
  return label.replace(/\s+/g, ' ');
}

function frameLength(frame: Matrix, glyph: PlacedGlyph, length: number): number {
  const inverse = invert(frame);
  const device = deviceMatrix(glyph);
  const [x0, y0] = applyToPoint(device, 0, 0);
  const [x1, y1] = applyToPoint(device, length, 0);
  return applyToPoint(inverse, x1, y1)[0] - applyToPoint(inverse, x0, y0)[0];
}

function replacementWidth(replacement: Replacement, size: number): number {
  const state = replacement.match.glyphs[0].state;
  return (replacement.baseWidth(size)
    + state.charSpacing * replacement.glyphCount
    + state.wordSpacing * replacement.spaceCount) * state.horizontalScale;
}

export class TemplateDocument {
  private readonly fontCache = new Map<PDFDict, PdfFontInfo>();
  private readonly embeddedFonts = new Map<string, PDFFont>();
  private readonly scopeOwners = new Map<ContentScope, ScopeOwner>();
  private readonly formScopes = new Map<PDFRef, ContentScope>();
  private readonly patternCopies = new Map<PDFDict | PDFStream, Map<string, PDFRef>>();
  private readonly pages: PageModel[];
  private consumed = false;

  private constructor(
    private readonly document: PDFDocument,
    private readonly config: SearchConfig,
    private readonly inspecting: boolean,
  ) {
    this.pages = document.getPages().map((page, index) => this.modelPage(page, index));
  }

  static async open(bytes: Uint8Array, config: SearchConfig, inspecting = true): Promise<TemplateDocument> {
    let document: PDFDocument;
    try {
      document = await PDFDocument.load(bytes, { updateMetadata: false });
    } catch (error) {
      const encrypted = error instanceof EncryptedPDFError || (error instanceof Error && /is encrypted/i.test(error.message));
      if (encrypted) {
        throw new PdfPlaceholdersError('ENCRYPTED_PDF', 'This PDF is password protected. Remove the protection and try again.', { cause: error });
      }
      throw new PdfPlaceholdersError('INVALID_PDF', 'This file could not be read as a PDF.', { cause: error });
    }
    document.registerFontkit(cachedFontkit);
    return new TemplateDocument(document, config, inspecting);
  }

  claim(): boolean {
    if (this.consumed) return false;
    this.consumed = true;
    return true;
  }

  warnings(): PdfWarning[] {
    const warnings: PdfWarning[] = [];
    this.pages.forEach((model, page) => {
      if (model.text.glyphs.length === 0) {
        warnings.push({
          code: 'NO_SELECTABLE_TEXT',
          message: `Page ${page + 1} has no selectable text. If the template was exported with text converted to outlines, its placeholders cannot be found.`,
          page,
        });
      }
      warnings.push(...model.warnings);
    });
    for (const font of this.fontCache.values()) {
      if (!font.supported) {
        warnings.push({
          code: 'UNSUPPORTED_FONT_ENCODING',
          message: `The font ${font.baseName} uses an encoding that is not supported yet, so text written with it is ignored.`,
        });
      }
    }
    return warnings;
  }

  private fontResolver(resources: PDFDict, fallback: FontResolver | null): FontResolver {
    const fonts = resources.lookup(PDFName.of('Font'));
    return (name) => {
      const dict = fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : undefined;
      if (!(dict instanceof PDFDict)) return fallback ? fallback(name) : null;
      let info = this.fontCache.get(dict);
      if (!info) {
        info = new PdfFontInfo(dict);
        this.fontCache.set(dict, info);
      }
      return info;
    };
  }

  private createScope(bytes: Uint8Array, resources: PDFDict, parentFonts: FontResolver | null, owner: ScopeOwner): ContentScope {
    const resolveFont = this.fontResolver(resources, parentFonts);
    const xObjects = resources.lookup(PDFName.of('XObject'));
    const scope: ContentScope = {
      operations: parseContentStream(bytes),
      resolveFont,
      loadForm: (name) => this.loadForm(xObjects, name, resources, resolveFont),
      ctmAt: new Map(),
      invocations: 0,
    };
    this.scopeOwners.set(scope, owner);
    return scope;
  }

  private loadForm(xObjects: unknown, name: string, parentResources: PDFDict, parentFonts: FontResolver): FormReference | null {
    if (!(xObjects instanceof PDFDict)) return null;
    const ref = xObjects.get(PDFName.of(name));
    if (!(ref instanceof PDFRef)) return null;
    const stream = this.document.context.lookup(ref);
    if (!(stream instanceof PDFStream) || stream.dict.lookup(PDFName.of('Subtype'))?.toString() !== '/Form') return null;
    let scope = this.formScopes.get(ref);
    if (!scope) {
      const ownResources = stream.dict.lookup(PDFName.of('Resources'));
      const resources = ownResources instanceof PDFDict ? ownResources : parentResources;
      scope = this.createScope(decodeStream(stream), resources, parentFonts, { kind: 'form', ref, stream, resources });
      this.formScopes.set(ref, scope);
    }
    return { scope, matrix: formMatrix(stream), bbox: formBBox(stream) };
  }

  private modelPage(page: PDFPage, pageIndex: number): PageModel {
    const resources = page.node.normalizedEntries().Resources;
    const root = this.createScope(readPageContent(page), resources, null, { kind: 'page', page, resources });
    const text = interpretPage(root);
    const { delimiters, patterns } = this.config;
    const search = this.inspecting || patterns.length > 0 ? SearchText.of(text.glyphs) : null;
    const model: PageModel = { page, text, matches: [], search, index: null, reading: null, warnings: [] };

    const delimited = delimiters ? delimitedOccurrences(text.glyphs, search, delimiters) : [];
    const candidates = [...delimited];
    if (search) {
      patterns.forEach((pattern, position) => {
        const found = patternOccurrences(text.glyphs, search, pattern, position + 1);
        if (found.length === 0) return;
        const index = this.indexOf(model);
        const fitting: Occurrence[] = [];
        let spanning = 0;
        let unsupported = 0;
        for (const occurrence of found) {
          const problem = matchProblem(occurrence, index);
          if (problem === null) fitting.push(occurrence);
          else if (problem === 'spans') spanning += 1;
          else unsupported += 1;
        }
        if (spanning > 0) {
          model.warnings.push({
            code: 'MATCH_SPANS_LINES',
            message: `${countOf(spanning, 'match', 'matches')} of "${pattern.key}" on page ${pageIndex + 1} ${spanning === 1 ? 'spans more than one line and was' : 'span more than one line and were'} left out. A match must sit on a single line.`,
            page: pageIndex,
            key: pattern.key,
          });
        }
        // A delimited placeholder in such text is kept, and filling it fails: its author put it
        // there. A pattern can match text that nobody meant to fill, and must not make every fill fail.
        if (unsupported > 0) {
          model.warnings.push({
            code: 'UNSUPPORTED_MATCH',
            message: `${countOf(unsupported, 'match', 'matches')} of "${pattern.key}" on page ${pageIndex + 1} ${unsupported === 1 ? 'is' : 'are'} in text that is drawn in a way that cannot be filled, such as mirrored text, and ${unsupported === 1 ? 'was' : 'were'} left out.`,
            page: pageIndex,
            key: pattern.key,
          });
        }
        candidates.push(...fitting);
      });
    }

    // Delimited placeholders never overlap each other and are already in drawing order.
    let kept: Occurrence[] = delimited;
    if (candidates.length > delimited.length) {
      const resolved = resolveOverlaps(candidates);
      kept = resolved.kept;
      const groups = new Map<string, { occurrence: Occurrence; winner: Occurrence; count: number }>();
      for (const { occurrence, winner } of resolved.dropped) {
        if (isWidenedDuplicate({ occurrence, winner })) continue;
        // Every delimited placeholder has matcher 0, so only the key tells two of them apart.
        const pair = JSON.stringify([occurrence.matcher, occurrence.key, winner.matcher, winner.key]);
        const group = groups.get(pair) ?? { occurrence, winner, count: 0 };
        group.count += 1;
        groups.set(pair, group);
      }
      for (const { occurrence, winner, count } of groups.values()) {
        const left = occurrence.matcher === 0
          ? `${countOf(count, 'occurrence', 'occurrences')} of the placeholder ${oneLine(occurrence.label)}`
          : `${countOf(count, 'match', 'matches')} of "${occurrence.key}"`;
        // A pattern can share its key with a delimited placeholder, so the keys do not say which it is.
        const other = winner.matcher === 0
          ? `the placeholder ${oneLine(winner.label)}`
          : winner.matcher === occurrence.matcher ? `another match of "${winner.key}"` : `a match of "${winner.key}"`;
        model.warnings.push({
          code: 'OVERLAPPING_MATCH',
          message: `${left} on page ${pageIndex + 1} ${count === 1 ? 'shares' : 'share'} text with ${other}, which comes first, and ${count === 1 ? 'was' : 'were'} left out.`,
          page: pageIndex,
          key: occurrence.key,
        });
      }
    }
    model.matches = kept;
    return model;
  }

  private indexOf(model: PageModel): GlyphIndex {
    model.index ??= new GlyphIndex(model.text.glyphs);
    return model.index;
  }

  private inReadingOrder<T>(model: PageModel, items: T[], firstGlyph: (item: T) => PlacedGlyph): T[] {
    if (items.length < 2) return items;
    model.reading ??= readingLayout(model.text.glyphs);
    const { line, place, x } = model.reading;
    return [...items].sort((first, second) => {
      const one = firstGlyph(first).sequence;
      const other = firstGlyph(second).sequence;
      return line[one] - line[other] || x[one] - x[other] || place[one] - place[other];
    });
  }

  placeholders(): PlaceholderInfo[] {
    return this.pages.flatMap((model, page) => model.matches.map((match) => ({
      key: match.key,
      label: match.label,
      page,
      ...locate(match.glyphs[0]),
    })));
  }

  pageTexts(): string[] {
    return this.pages.map((model) => readingLines(model.text.glyphs)
      .map((line) => line.map((glyph) => glyph.unicode).join(''))
      .join('\n'));
  }

  searchText(): string[] {
    return this.pages.map((model) => model.search?.text ?? '');
  }

  find(regex: RegExp): FoundText[] {
    const found: FoundText[] = [];
    this.pages.forEach((model, page) => {
      if (!model.search) return;
      const matches = patternOccurrences(model.text.glyphs, model.search, { key: '', regex }, 1);
      if (matches.length === 0) return;
      const index = this.indexOf(model);
      const { kept } = resolveOverlaps(matches.filter((occurrence) => matchProblem(occurrence, index) === null));
      for (const match of this.inReadingOrder(model, kept, (item) => item.glyphs[0])) {
        found.push({ text: match.text, captures: [...match.captures], groups: { ...match.groups }, page, ...locate(match.glyphs[0]) });
      }
    });
    return found;
  }

  private async embedFont(key: string, bytes: Uint8Array | StandardFonts): Promise<PDFFont> {
    let font = this.embeddedFonts.get(key);
    if (!font) {
      font = typeof bytes === 'string'
        ? await this.document.embedFont(bytes)
        : await this.document.embedFont(bytes, { subset: true });
      this.embeddedFonts.set(key, font);
    }
    return font;
  }

  private registerFont(scope: ContentScope, font: PDFFont): string {
    const owner = this.scopeOwners.get(scope);
    if (!owner) throw new PdfPlaceholdersError('INVALID_PDF', 'Part of this PDF could not be read, so the text could not be replaced.');
    if (owner.kind === 'page') return owner.page.node.newFontDictionary('PH', font.ref).decodeText();

    const context = this.document.context;
    if (!(owner.stream.dict.lookup(PDFName.of('Resources')) instanceof PDFDict)) {
      owner.stream.dict.set(PDFName.of('Resources'), owner.resources);
    }
    let fonts = owner.resources.lookup(PDFName.of('Font'));
    if (!(fonts instanceof PDFDict)) {
      fonts = context.obj({});
      owner.resources.set(PDFName.of('Font'), fonts as PDFDict);
    }
    const fontDict = fonts as PDFDict;
    for (const [key, value] of fontDict.entries()) {
      if (value === font.ref) return key.decodeText();
    }
    let index = 1;
    while (fontDict.has(PDFName.of(`PH${index}`))) index += 1;
    fontDict.set(PDFName.of(`PH${index}`), font.ref);
    return `PH${index}`;
  }

  private importResource(category: ResourceCategory, name: string, from: ContentScope, to: ContentScope): string {
    if (from === to) return name;
    const source = this.scopeOwners.get(from)?.resources.lookup(PDFName.of(category));
    const target = this.scopeOwners.get(to)?.resources;
    if (!(source instanceof PDFDict) || !target) return name;
    const value = source.get(PDFName.of(name));
    if (value === undefined) return name;

    let targetDict = target.lookup(PDFName.of(category));
    if (!(targetDict instanceof PDFDict)) {
      targetDict = this.document.context.obj({});
      target.set(PDFName.of(category), targetDict as PDFDict);
    }
    const dict = targetDict as PDFDict;
    for (const [key, existing] of dict.entries()) {
      if (existing === value) return key.decodeText();
    }
    let candidate = name;
    let index = 1;
    while (dict.has(PDFName.of(candidate))) {
      candidate = `${name}_${index}`;
      index += 1;
    }
    dict.set(PDFName.of(candidate), value);
    return candidate;
  }

  private importPattern(name: string, from: ContentScope, to: ContentScope, patternSpace: Matrix): string {
    if (from === to || isIdentity(patternSpace)) return this.importResource('Pattern', name, from, to);
    const source = this.scopeOwners.get(from)?.resources.lookup(PDFName.of('Pattern'));
    const target = this.scopeOwners.get(to)?.resources;
    const pattern = source instanceof PDFDict ? source.lookup(PDFName.of(name)) : undefined;
    if (!target || !(pattern instanceof PDFDict || pattern instanceof PDFStream)) return this.importResource('Pattern', name, from, to);

    const context = this.document.context;
    const cacheKey = patternSpace.join(',');
    let copies = this.patternCopies.get(pattern);
    if (!copies) {
      copies = new Map();
      this.patternCopies.set(pattern, copies);
    }
    let copyRef = copies.get(cacheKey);
    if (!copyRef) {
      const copy = pattern.clone(context);
      const dict = copy instanceof PDFStream ? copy.dict : copy;
      dict.set(PDFName.of('Matrix'), context.obj([...multiply(matrixOf(dict.lookup(PDFName.of('Matrix'))), patternSpace)]));
      copyRef = context.register(copy);
      copies.set(cacheKey, copyRef);
    }

    let patterns = target.lookup(PDFName.of('Pattern'));
    if (!(patterns instanceof PDFDict)) {
      patterns = context.obj({});
      target.set(PDFName.of('Pattern'), patterns as PDFDict);
    }
    const patternDict = patterns as PDFDict;
    for (const [key, existing] of patternDict.entries()) {
      if (existing === copyRef) return key.decodeText();
    }
    let index = 1;
    while (patternDict.has(PDFName.of(`${name}_PH${index}`))) index += 1;
    const candidate = `${name}_PH${index}`;
    patternDict.set(PDFName.of(candidate), copyRef);
    return candidate;
  }

  private async prepareReplacement(match: Piece, options: FillOptions, root: ContentScope): Promise<Replacement> {
    const { value } = match;
    const anchor = match.glyphs[0];
    const state = anchor.state;
    const original = state.font;
    const encoded = original?.encode(value);
    if (original && encoded?.ok) {
      return {
        match,
        value,
        fontResource: state.fontName ?? '',
        bytes: encoded.bytes,
        glyphCount: encoded.glyphs.length,
        spaceCount: encoded.glyphs.filter((glyph) => glyph.isWordSpace).length,
        baseWidth: (size) => encoded.glyphs.reduce((sum, glyph) => sum + glyph.width * size, 0),
        fontSize: state.fontSize,
        source: 'original',
      };
    }

    const candidates: { key: string; bytes: Uint8Array; description: string }[] = [];
    const ownFontInput = original ? options.fonts?.[original.baseName] : undefined;
    if (original && ownFontInput) {
      candidates.push({ key: `custom:${original.baseName}`, bytes: toBytes(ownFontInput), description: `The font given for ${original.baseName}` });
    }
    if (options.fallbackFont) {
      candidates.push({ key: 'custom:fallback', bytes: toBytes(options.fallbackFont), description: 'The fallback font' });
    }
    for (const candidate of candidates) {
      let covered: boolean;
      try {
        covered = coversText(candidate.bytes, value);
      } catch (error) {
        throw new PdfPlaceholdersError(
          'INVALID_FONT',
          `${candidate.description} could not be read. Provide a TrueType (.ttf) or OpenType (.otf) font file.`,
          { cause: error },
        );
      }
      if (!covered) continue;
      let font: PDFFont;
      try {
        font = await this.embedFont(candidate.key, candidate.bytes);
      } catch (error) {
        throw new PdfPlaceholdersError(
          'INVALID_FONT',
          `${candidate.description} was read but could not be embedded in the PDF. Try another version of the font file.`,
          { cause: error },
        );
      }
      const bytes = font.encodeText(value).asBytes();
      return {
        match,
        value,
        fontResource: this.registerFont(root, font),
        bytes,
        glyphCount: bytes.length / 2,
        spaceCount: 0,
        baseWidth: (size) => font.widthOfTextAtSize(value, size),
        fontSize: state.fontSize,
        source: 'custom',
      };
    }

    let font: PDFFont;
    let bytes: Uint8Array;
    try {
      font = await this.embedFont('standard', StandardFonts.Helvetica);
      bytes = font.encodeText(value).asBytes();
    } catch (error) {
      throw new PdfPlaceholdersError(
        'MISSING_GLYPHS',
        `Could not write "${value}" in place of ${match.label}: none of the available fonts includes every character of it. Provide a font that covers these characters.`,
        { cause: error },
      );
    }
    const standard = font;
    return {
      match,
      value,
      fontResource: this.registerFont(root, standard),
      bytes,
      glyphCount: bytes.length,
      spaceCount: [...value].filter((char) => char === ' ').length,
      baseWidth: (size) => standard.widthOfTextAtSize(value, size),
      fontSize: state.fontSize,
      source: 'standard',
    };
  }

  async fill(normalizedValues: Map<string, string>, options: FillOptions = {}): Promise<FillResult> {
    const onMissing = options.onMissing ?? 'keep';
    const withoutValue = [...new Set(this.pages.flatMap((model) => model.matches)
      .filter((match) => !normalizedValues.has(match.key))
      .map((match) => match.label))];
    if (onMissing === 'throw' && withoutValue.length > 0) {
      throw new PdfPlaceholdersError('MISSING_VALUE', `No value was given for ${withoutValue.join(', ')}.`);
    }
    if (onMissing === 'remove') {
      for (const model of this.pages) {
        for (const match of model.matches) {
          if (!normalizedValues.has(match.key)) normalizedValues.set(match.key, '');
        }
      }
    }

    const report: FillReport = { replaced: [], missingValues: [], unusedValues: [], warnings: [] };
    const usedKeys = new Set<string>();
    const requested = new Set<PlacedGlyph>();
    const edits = new Map<ContentScope, ScopeEdits>();
    const editsFor = (scope: ContentScope): ScopeEdits => {
      let entry = edits.get(scope);
      if (!entry) {
        entry = { removals: new Map(), insertions: new Map() };
        edits.set(scope, entry);
      }
      return entry;
    };

    for (const [pageIndex, model] of this.pages.entries()) {
      const matches = model.matches.filter((match) => {
        if (normalizedValues.has(match.key)) return true;
        if (!report.missingValues.includes(match.key)) report.missingValues.push(match.key);
        return false;
      });

      const root = model.text.scopes[0];
      const index = this.indexOf(model);
      const pieces: Piece[] = [];
      for (const match of matches) {
        const value = normalizedValues.get(match.key) ?? '';
        // A placeholder that spans lines keeps its value on the first one. The others are emptied,
        // each with its own line, so the text after them closes up.
        splitMatchByLine(match, index).forEach((glyphs, position) => {
          pieces.push({ key: match.key, label: match.label, glyphs, value: position === 0 ? match.before + value + match.after : '', first: position === 0 });
        });
      }
      for (const line of groupMatchesIntoLines(pieces, index)) {
        if (line.glyphs.length === 0) {
          throw new PdfPlaceholdersError('INVALID_PDF', `The text of ${line.matches[0].label} is drawn in a way that is not supported, so it could not be replaced.`);
        }
        const alignment = lineAlignment(line, model.page, requestedAlignment(line, options.align));
        const replacements: Replacement[] = [];
        for (const piece of line.matches) {
          usedKeys.add(piece.key);
          replacements.push(await this.prepareReplacement(piece, options, root));
        }
        const scale = this.fitScale(line, replacements, alignment, model.page, options);
        const layout = this.layoutLine(line, replacements, alignment, scale, root);

        for (const run of layout.runs) this.insertRun(run, root, editsFor(root));
        for (const glyph of layout.glyphs) {
          requested.add(glyph);
          const { removals } = editsFor(glyph.scope);
          const existing = removals.get(glyph.opIndex) ?? [];
          const duplicate = existing.some((item) => item.elementIndex === glyph.elementIndex && item.byteStart === glyph.byteStart);
          if (!duplicate) removals.set(glyph.opIndex, [...existing, glyph]);
        }
        for (const replacement of replacements) {
          if (!replacement.match.first) continue;
          report.replaced.push({ key: replacement.match.key, page: pageIndex, font: replacement.source, alignment, scale });
        }
      }
    }

    this.restoreSharedText(edits, editsFor, requested);

    for (const [scope, scopeEdits] of edits) {
      if (scope.invocations > 1 && scopeEdits.removals.size > 0 && !report.warnings.some((warning) => warning.code === 'REPEATED_TEXT_BLOCK')) {
        report.warnings.push({
          code: 'REPEATED_TEXT_BLOCK',
          message: 'A text block that was filled is drawn more than once, for example on several pages. Each copy was filled on its own.',
        });
      }
      const rewritten: Operation[] = [];
      scope.operations.forEach((op, index) => {
        const removed = scopeEdits.removals.get(index);
        rewritten.push(...(removed ? rebuildShowOperation(op, removed) : [op]));
        rewritten.push(...(scopeEdits.insertions.get(index) ?? []));
      });
      this.writeScope(scope, serializeContentStream(rewritten));
    }

    report.unusedValues = [...normalizedValues.keys()].filter((key) => !usedKeys.has(key));
    const pdf = await this.document.save({ useObjectStreams: true });
    return { pdf, report };
  }

  private insertRun(run: TextRun, root: ContentScope, rootEdits: ScopeEdits): void {
    const rename = (category: ResourceCategory, name: string) => (category === 'Pattern'
      ? this.importPattern(name, run.scope, root, run.invocationCtm)
      : this.importResource(category, name, category === 'Font' ? run.fontScope : run.scope, root));
    const block = emitRun(run, root.ctmAt.get(run.insertAfter) ?? IDENTITY, rename);
    rootEdits.insertions.set(run.insertAfter, [...(rootEdits.insertions.get(run.insertAfter) ?? []), ...block]);
  }

  // Every drawing of a form XObject shares one content stream, so a glyph taken out for one copy
  // is gone from all of them. The page writes it back for each copy that did not ask for the change.
  private restoreSharedText(
    edits: Map<ContentScope, ScopeEdits>,
    editsFor: (scope: ContentScope) => ScopeEdits,
    requested: Set<PlacedGlyph>,
  ): void {
    const shared = new Map<ContentScope, Map<number, Map<number, PlacedGlyph[]>>>();
    for (const [scope, scopeEdits] of edits) {
      if (scope.invocations > 1 && scopeEdits.removals.size > 0) shared.set(scope, new Map());
    }
    if (shared.size === 0) return;

    for (const model of this.pages) {
      for (const glyph of model.text.glyphs) {
        const byOperation = shared.get(glyph.scope);
        if (!byOperation) continue;
        let copies = byOperation.get(glyph.opIndex);
        if (!copies) {
          copies = new Map();
          byOperation.set(glyph.opIndex, copies);
        }
        const position = streamPosition(glyph);
        const list = copies.get(position);
        if (list) list.push(glyph);
        else copies.set(position, [glyph]);
      }
    }

    const removedAt = new Map<ContentScope, Map<number, Set<number>>>();
    for (const [scope, byOperation] of shared) {
      const { removals } = editsFor(scope);
      const removed = new Map<number, Set<number>>();
      removedAt.set(scope, removed);
      for (const [opIndex, glyphs] of removals) removed.set(opIndex, new Set(glyphs.map(streamPosition)));
      const remove = (opIndex: number, after: number) => {
        const positions = removed.get(opIndex) ?? new Set<number>();
        const list = removals.get(opIndex) ?? [];
        for (const [position, copies] of byOperation.get(opIndex) ?? []) {
          if (position <= after || positions.has(position)) continue;
          positions.add(position);
          list.push(copies[0]);
        }
        if (list.length > 0) {
          removed.set(opIndex, positions);
          removals.set(opIndex, list);
        }
      };

      // The stream makes up for a removed glyph with one adjustment. Where the copies need different
      // ones, because they inherit different spacing, the text after the glyph is taken out as well
      // and written back for every copy at its own position.
      for (const opIndex of [...removals.keys()].sort((first, second) => first - second)) {
        const copiesAt = byOperation.get(opIndex);
        let firstMismatch = Infinity;
        for (const position of removed.get(opIndex) ?? []) {
          // Compared by the adjustment that would be written, not by the advance: horizontal
          // scaling can make the advances of two copies equal where their spacing differs.
          let lowest = Infinity;
          let highest = -Infinity;
          for (const glyph of copiesAt?.get(position) ?? []) {
            const kern = kernFor(glyph.advance, glyph.state);
            lowest = Math.min(lowest, kern);
            highest = Math.max(highest, kern);
          }
          if (highest - lowest > KERN_TOLERANCE) firstMismatch = Math.min(firstMismatch, position);
        }
        if (firstMismatch === Infinity) continue;
        remove(opIndex, firstMismatch);
        for (let next = opIndex + 1; next < scope.operations.length; next += 1) {
          const { operator } = scope.operations[next];
          if (SETS_TEXT_POSITION.has(operator)) break;
          if (operator === 'Tj' || operator === 'TJ') remove(next, -1);
        }
      }
    }

    for (const model of this.pages) {
      const root = model.text.scopes[0];
      let group: PlacedGlyph[] = [];
      const flush = () => {
        if (group.length > 0) this.insertRun(runFromGlyphs(group, deviceMatrix(group[0]), 0), root, editsFor(root));
        group = [];
      };
      for (const glyph of model.text.glyphs) {
        const removed = removedAt.get(glyph.scope);
        if (!removed || requested.has(glyph)) continue;
        if (!removed.get(glyph.opIndex)?.has(streamPosition(glyph))) continue;
        const previous = group[group.length - 1];
        const continues = previous
          && previous.sequence + 1 === glyph.sequence
          && previous.invocation === glyph.invocation
          && previous.opIndex === glyph.opIndex
          && previous.state === glyph.state;
        if (!continues) flush();
        group.push(glyph);
      }
      flush();
    }
  }

  private fitScale(line: TextLine<Piece>, replacements: Replacement[], alignment: ResolvedAlignment, page: PDFPage, options: FillOptions): number {
    const box = page.getCropBox();
    const ratio = options.maxWidthRatio ?? 0.9;
    const frameUnit = Math.hypot(line.frame[0], line.frame[1]);
    const lineStart = line.glyphs[0].start;
    const lineEnd = line.glyphs[line.glyphs.length - 1].end;
    const startX = applyToPoint(line.frame, lineStart, 0)[0];
    const endX = applyToPoint(line.frame, lineEnd, 0)[0];
    const margin = (box.width * (1 - ratio)) / 2;
    const available = alignment === 'center'
      ? box.width * ratio
      : alignment === 'end'
        ? endX - (box.x + margin)
        : box.x + box.width - margin - startX;
    const maxWidth = available / frameUnit;

    const placeholderWidth = replacements.reduce((sum, item) => sum + this.matchWidth(line, item.match), 0);
    const fixedWidth = lineEnd - lineStart - placeholderWidth;
    const full = replacements.reduce(
      (sum, item) => sum + frameLength(line.frame, item.match.glyphs[0], replacementWidth(item, item.fontSize)),
      0,
    );
    if (fixedWidth + full <= maxWidth || full <= 0) return 1;
    return Math.max(0.3, (maxWidth - fixedWidth) / full);
  }

  private matchWidth(line: TextLine<Piece>, match: TextMatch): number {
    const members = new Set(match.glyphs);
    const positions = line.glyphs.filter((item) => members.has(item.glyph));
    if (positions.length === 0) return 0;
    return Math.max(...positions.map((item) => item.end)) - Math.min(...positions.map((item) => item.start));
  }

  private layoutLine(
    line: TextLine<Piece>,
    replacements: Replacement[],
    alignment: ResolvedAlignment,
    scale: number,
    root: ContentScope,
  ): { runs: TextRun[]; glyphs: PlacedGlyph[] } {
    const matchOf = new Map<PlacedGlyph, Replacement>();
    for (const replacement of replacements) {
      for (const glyph of replacement.match.glyphs) matchOf.set(glyph, replacement);
    }
    const deltas = new Map<Replacement, number>();
    for (const replacement of replacements) {
      const newWidth = frameLength(line.frame, replacement.match.glyphs[0], replacementWidth(replacement, replacement.fontSize * scale));
      deltas.set(replacement, newWidth - this.matchWidth(line, replacement.match));
    }
    const totalDelta = [...deltas.values()].reduce((sum, delta) => sum + delta, 0);
    const base = alignment === 'center' ? -totalDelta / 2 : alignment === 'end' ? -totalDelta : 0;
    const minimumShift = 0.01 / Math.hypot(line.frame[0], line.frame[1]);

    const glyphShift = new Map<PlacedGlyph, number>();
    const replacementShift = new Map<Replacement, number>();
    let cumulative = base;
    for (const item of line.glyphs) {
      const replacement = matchOf.get(item.glyph);
      if (replacement) {
        if (!replacementShift.has(replacement)) {
          replacementShift.set(replacement, cumulative);
          cumulative += deltas.get(replacement) ?? 0;
        }
      } else if (Math.abs(cumulative) > minimumShift) {
        glyphShift.set(item.glyph, cumulative);
      }
    }

    const runs: TextRun[] = [];
    const moved = [...glyphShift.keys()].sort((first, second) => first.sequence - second.sequence);
    let current: PlacedGlyph[] = [];
    const flush = () => {
      if (current.length > 0) runs.push(runFromGlyphs(current, line.frame, glyphShift.get(current[0]) ?? 0));
      current = [];
    };
    for (const glyph of moved) {
      const previous = current[current.length - 1];
      const continues = previous
        && previous.sequence + 1 === glyph.sequence
        && previous.scope === glyph.scope
        && previous.opIndex === glyph.opIndex
        && previous.state === glyph.state
        && glyphShift.get(previous) === glyphShift.get(glyph);
      if (!continues) flush();
      current.push(glyph);
    }
    flush();

    for (const replacement of replacements) {
      const anchor = replacement.match.glyphs[0];
      const items: Token[] = [bytesToken(replacement.bytes)];
      runs.push({
        scope: anchor.scope,
        fontScope: replacement.source === 'original' ? anchor.scope : root,
        invocationCtm: anchor.invocation.ctm,
        insertAfter: Math.max(...replacement.match.glyphs.map((glyph) => glyph.rootOp)),
        state: anchor.state,
        fontResource: replacement.fontResource,
        fontSize: replacement.fontSize * scale,
        deviceMatrix: shiftedDeviceMatrix(deviceMatrix(anchor), line.frame, replacementShift.get(replacement) ?? 0),
        items,
      });
    }

    const removed = [...moved, ...replacements.flatMap((replacement) => replacement.match.glyphs)];
    return { runs, glyphs: removed };
  }

  private writeScope(scope: ContentScope, bytes: Uint8Array): void {
    const owner = this.scopeOwners.get(scope);
    if (!owner) return;
    const context = this.document.context;
    const stream = context.flateStream(bytes);
    if (owner.kind === 'page') {
      owner.page.node.set(PDFName.of('Contents'), context.register(stream));
      return;
    }
    const skipped = new Set(['Length', 'Filter', 'DecodeParms']);
    for (const [key, value] of owner.stream.dict.entries()) {
      if (!skipped.has(key.decodeText())) stream.dict.set(key, value);
    }
    context.assign(owner.ref, stream);
  }
}
