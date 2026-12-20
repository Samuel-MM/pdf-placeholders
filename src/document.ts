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

import { type Operation, type Token, bytesToken, nameToken, operation, parseContentStream, serializeContentStream } from './contentStream.js';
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
  PlaceholderMatch,
  ReplacedPlaceholder,
  ResolvedAlignment,
} from './types.js';

/** What to look for in a template: the delimiters, unless they are turned off, and the patterns. */
export interface SearchConfig {
  delimiters: Delimiters | null;
  patterns: SearchPattern[];
}

/** An occurrence that got no value. `onMissing` decides what happens to it. */
export const MISSING = Symbol('missing');
/** An occurrence whose function returned its own text. It is left exactly as it is. */
export const UNTOUCHED = Symbol('untouched');
/** What a fill does with one occurrence: the text to write, or one of the two marks. */
export type Resolution = string | typeof MISSING | typeof UNTOUCHED;

/** An occurrence as the load found it. A later fill reads the PDF again and finds it by `id`. */
export interface OccurrenceInfo {
  /** Its place in load order: page by page, in the order the PDF draws the text. */
  id: number;
  /** Its place in reading order across the document. */
  rank: number;
  label: string;
  match: PlaceholderMatch;
}

export interface FillPlan {
  /** By occurrence id. */
  resolutions: Resolution[];
  /** By occurrence id. */
  occurrences: OccurrenceInfo[];
  /** The normalised keys that were given a value or a function. */
  givenKeys: string[];
}

type ScopeOwner =
  | { kind: 'page'; page: PDFPage; resources: PDFDict }
  | { kind: 'form'; ref: PDFRef; stream: PDFStream; resources: PDFDict };

interface LocatedOccurrence extends Occurrence {
  id: number;
}

interface PageModel {
  page: PDFPage;
  text: PageText;
  /** In the order the PDF draws them, which is the order layout works through them. */
  matches: LocatedOccurrence[];
  /** Built at load for every template, and on a later fill only when there are patterns to run. */
  search: SearchText | null;
  index: GlyphIndex | null;
  reading: ReadingLayout | null;
  warnings: PdfWarning[];
}

/** What layout fills: a match, or one line of a match that spans several. */
interface Piece extends TextMatch {
  id: number;
  value: string;
  /** False for the later lines of a match. They are emptied, and only the first line is reported. */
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
  /** Operations written in place of the ones at these positions. */
  swaps: Map<number, Operation>;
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

/** Where a glyph sits in the content stream of its scope, within its show operation. */
function streamPosition(glyph: PlacedGlyph): number {
  return glyph.elementIndex * 0x4000000 + glyph.byteStart;
}

/** How far the adjustments of two copies may differ, in thousandths of the font size, before they disagree. */
const KERN_TOLERANCE = 1e-3;

/** Operators after which the position of text no longer depends on the text shown before. */
const SETS_TEXT_POSITION = new Set(['Td', 'TD', 'Tm', 'T*', "'", '"', 'BT', 'ET']);

/** Where each glyph of a page falls in reading order. The arrays are indexed by glyph sequence. */
interface ReadingLayout {
  /** The glyphs from top to bottom; glyphs at the same height keep the order they are drawn in. */
  order: Int32Array;
  /** The line of each glyph, counted from the top of the page. */
  line: Int32Array;
  /** The place of each glyph in `order`. */
  place: Int32Array;
  x: Float64Array;
}

/**
 * Groups the glyphs of a page into lines from top to bottom. A glyph joins the line above it when its
 * baseline is within 0.4 of the smaller of the two glyph heights from the first glyph of that line.
 */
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

/** The glyphs of a page as lines from top to bottom, each from left to right. */
function readingLines(glyphs: PlacedGlyph[]): PlacedGlyph[][] {
  const { order, line, x } = readingLayout(glyphs);
  const lines: number[][] = [];
  for (const index of order) {
    if (line[index] === lines.length) lines.push([index]);
    else lines[line[index]].push(index);
  }
  return lines.map((members) => members.sort((first, second) => x[first] - x[second]).map((index) => glyphs[index]));
}

/** Where a piece of text starts and how it is set, from its first glyph. */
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

/** A label on one line. The label of a placeholder that wraps has the whitespace of the PDF. */
function oneLine(label: string): string {
  return label.replace(/\s+/g, ' ');
}

/** At most this many occurrences are named in the message of a `MISSING_VALUE` error. */
const MAX_NAMED_MISSING = 20;

/**
 * Rejects a plan that leaves an occurrence without a value, for `onMissing: 'throw'`. It reads the
 * plan alone, so it runs before a document is taken for the fill: a fill that fails here costs the
 * next one nothing.
 */
export function assertNoMissingValues(plan: FillPlan): void {
  const missing = plan.occurrences
    .filter((info) => plan.resolutions[info.id] === MISSING)
    .sort((first, second) => first.rank - second.rank);
  if (missing.length === 0) return;
  const named = missing.slice(0, MAX_NAMED_MISSING).map(({ label, match }) => {
    return `${oneLine(label)} (key "${match.key}", page ${match.page + 1})`;
  });
  const more = missing.length > named.length ? ` and ${missing.length - named.length} more` : '';
  throw new PdfPlaceholdersError('MISSING_VALUE', `No value was given for ${named.join(', ')}${more}.`);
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
  /** The occurrences in reading order. Only the document that was read at load has them. */
  private readonly described: OccurrenceInfo[];
  private consumed = false;

  private constructor(
    private readonly document: PDFDocument,
    private readonly config: SearchConfig,
    private readonly inspecting: boolean,
  ) {
    this.pages = document.getPages().map((page, index) => this.modelPage(page, index));
    let id = 0;
    for (const model of this.pages) {
      for (const match of model.matches) {
        match.id = id;
        id += 1;
      }
    }
    this.described = inspecting ? this.describe() : [];
  }

  /**
   * Reads a PDF and finds its occurrences. `inspecting` is true for the read at load, which also
   * builds what `placeholders()`, `searchText()`, `find()` and the functions of a fill need. A later
   * fill reads the PDF again only to write into it.
   */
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
    model.matches = kept.map((occurrence) => ({ ...occurrence, id: -1 }));
    return model;
  }

  private indexOf(model: PageModel): GlyphIndex {
    model.index ??= new GlyphIndex(model.text.glyphs);
    return model.index;
  }

  /** Sorts items of one page into reading order by the glyph each one starts at. */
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

  /** Gives every occurrence its place in reading order, and its `index` and `count` among those of its key. */
  private describe(): OccurrenceInfo[] {
    const ordered: { match: LocatedOccurrence; page: number }[] = [];
    this.pages.forEach((model, page) => {
      for (const match of this.inReadingOrder(model, model.matches, (item) => item.glyphs[0])) ordered.push({ match, page });
    });
    const counts = new Map<string, number>();
    for (const { match } of ordered) counts.set(match.key, (counts.get(match.key) ?? 0) + 1);
    const seen = new Map<string, number>();
    return ordered.map(({ match, page }, rank) => {
      const index = seen.get(match.key) ?? 0;
      seen.set(match.key, index + 1);
      return {
        id: match.id,
        rank,
        label: match.label,
        match: {
          key: match.key,
          index,
          count: counts.get(match.key) ?? 1,
          text: match.text,
          captures: match.captures,
          groups: match.groups,
          page,
          ...locate(match.glyphs[0]),
        },
      };
    });
  }

  /** The occurrences found at load, in reading order. */
  occurrences(): OccurrenceInfo[] {
    return this.described;
  }

  placeholders(): PlaceholderInfo[] {
    return this.described.map(({ label, match }) => ({
      key: match.key,
      label,
      page: match.page,
      x: match.x,
      y: match.y,
      fontName: match.fontName,
      fontSize: match.fontSize,
    }));
  }

  pageTexts(): string[] {
    return this.pages.map((model) => readingLines(model.text.glyphs)
      .map((line) => line.map((glyph) => glyph.unicode).join(''))
      .join('\n'));
  }

  searchText(): string[] {
    return this.pages.map((model) => model.search?.text ?? '');
  }

  /**
   * What a pattern would match if it were the only matcher: the same trimming, line checks and
   * overlap rule, applied to its own matches. Nothing is recorded.
   */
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
      // The text a function is given has a line break where a delimited placeholder spans lines, so
      // a value built from it can have one too. No font has a glyph for it.
      const reason = /[\n\r\u2028\u2029]/.test(value)
        ? 'it has a line break, and a value is written on one line. Replace the line break with a space.'
        : 'none of the available fonts includes every character of it. Provide a font that covers these characters.';
      throw new PdfPlaceholdersError('MISSING_GLYPHS', `Could not write "${value}" in place of ${match.label}: ${reason}`, { cause: error });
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

  async fill(plan: FillPlan, options: FillOptions = {}): Promise<FillResult> {
    const onMissing = options.onMissing ?? 'keep';
    const found = this.pages.reduce((sum, model) => sum + model.matches.length, 0);
    if (found !== plan.resolutions.length) {
      throw new PdfPlaceholdersError('INVALID_PDF', 'The template did not read the same way twice, so it could not be filled.');
    }
    const report: FillReport = { replaced: [], missingValues: [], unusedValues: [], warnings: [] };
    const written: { rank: number; entry: ReplacedPlaceholder }[] = [];
    const missingKeys = new Set<string>();
    const foundKeys = new Set<string>();
    // The glyphs each line takes out of the stream for its own copy of the text.
    const requested = new Set<PlacedGlyph>();
    const edits = new Map<ContentScope, ScopeEdits>();
    const editsFor = (scope: ContentScope): ScopeEdits => {
      let entry = edits.get(scope);
      if (!entry) {
        entry = { removals: new Map(), insertions: new Map(), swaps: new Map() };
        edits.set(scope, entry);
      }
      return entry;
    };

    for (const [pageIndex, model] of this.pages.entries()) {
      const root = model.text.scopes[0];
      const pieces: Piece[] = [];
      for (const match of model.matches) {
        foundKeys.add(match.key);
        const resolution = plan.resolutions[match.id];
        // An untouched occurrence is not laid out, like a kept one: its glyphs stay in the stream
        // and move with their line when another replacement shifts it.
        if (resolution === UNTOUCHED) continue;
        if (resolution === MISSING && onMissing !== 'remove') {
          missingKeys.add(match.key);
          continue;
        }
        const value = resolution === MISSING ? '' : resolution;
        // A placeholder that spans lines keeps its value on the first one. The others are emptied,
        // each with its own line, so the text after them closes up.
        const parts = splitMatchByLine(match, this.indexOf(model));
        parts.forEach((glyphs, position) => {
          pieces.push({
            id: match.id,
            key: match.key,
            label: match.label,
            glyphs,
            value: position === 0 ? match.before + value + match.after : '',
            first: position === 0,
          });
        });
      }
      if (pieces.length === 0) continue;
      const index = this.indexOf(model);
      for (const line of groupMatchesIntoLines(pieces, index)) {
        if (line.glyphs.length === 0) {
          throw new PdfPlaceholdersError('INVALID_PDF', `The text of ${line.matches[0].label} is drawn in a way that is not supported, so it could not be replaced.`);
        }
        const alignment = lineAlignment(line, model.page, requestedAlignment(line, options.align));
        const replacements: Replacement[] = [];
        for (const piece of line.matches) replacements.push(await this.prepareReplacement(piece, options, root));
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
          const info = plan.occurrences[replacement.match.id];
          written.push({
            rank: info.rank,
            entry: {
              key: info.match.key,
              text: info.match.text,
              index: info.match.index,
              page: pageIndex,
              font: replacement.source,
              alignment,
              scale,
            },
          });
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
        rewritten.push(...(removed ? rebuildShowOperation(op, removed) : [scopeEdits.swaps.get(index) ?? op]));
        rewritten.push(...(scopeEdits.insertions.get(index) ?? []));
      });
      this.writeScope(scope, serializeContentStream(rewritten));
    }

    // Layout goes through the lines in drawing order, and moves merged lines to the end.
    report.replaced = written.sort((first, second) => first.rank - second.rank).map((item) => item.entry);
    report.missingValues = [...missingKeys];
    report.unusedValues = plan.givenKeys.filter((key) => !foundKeys.has(key));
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

  /**
   * Every copy of a text box that is drawn more than once shares one content stream, so a glyph taken
   * out for one copy is gone from all of them.
   *
   * A copy in which nothing was asked for is drawn from a copy of the box as it was. It then looks
   * exactly as before, with the clipping of the box and with what the box draws over its text.
   *
   * A copy that was filled keeps the shared stream, and the glyphs it did not ask to change are
   * written back in place by the page. The stream also makes up for a removed glyph with one
   * adjustment. Where the copies need different ones, because they inherit different spacing, the
   * text that follows the glyph is taken out as well and written back for every copy at its own
   * position.
   */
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

    const kept = this.keepUnchangedCopies(shared, editsFor, requested);
    for (const model of this.pages) {
      const unchanged = kept.get(model);
      for (const glyph of model.text.glyphs) {
        const byOperation = shared.get(glyph.scope);
        if (!byOperation || unchanged?.has(glyph.rootOp)) continue;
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
      const unchanged = kept.get(model);
      let group: PlacedGlyph[] = [];
      const flush = () => {
        if (group.length > 0) this.insertRun(runFromGlyphs(group, deviceMatrix(group[0]), 0), root, editsFor(root));
        group = [];
      };
      for (const glyph of model.text.glyphs) {
        const removed = removedAt.get(glyph.scope);
        if (!removed || requested.has(glyph) || unchanged?.has(glyph.rootOp)) continue;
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

  /**
   * Points every drawing of a box in which nothing was asked for, but whose text another drawing
   * changed, at a copy of the box as it was. Returns the operations of each page that now draw such
   * a copy: the positions of their `Do` in the content of the page.
   */
  private keepUnchangedCopies(
    shared: Map<ContentScope, unknown>,
    editsFor: (scope: ContentScope) => ScopeEdits,
    requested: Set<PlacedGlyph>,
  ): Map<PageModel, Set<number>> {
    // The boxes that hold changed text, and the boxes that draw one of those.
    const users = new Map<ContentScope, ContentScope[]>();
    for (const scope of this.formScopes.values()) {
      for (const [, ref] of this.xObjectsListedBy(scope)) {
        const used = this.formScopes.get(ref);
        if (!used) continue;
        const list = users.get(used);
        if (list) list.push(scope);
        else users.set(used, [scope]);
      }
    }
    const changed = new Set<ContentScope>(shared.keys());
    const pending = [...changed];
    for (let scope = pending.pop(); scope; scope = pending.pop()) {
      for (const user of users.get(scope) ?? []) {
        if (changed.has(user)) continue;
        changed.add(user);
        pending.push(user);
      }
    }

    const originals = new Map<PDFRef, PDFRef>();
    // The names given in each list of XObjects, and the number to try next. A page can draw hundreds
    // of boxes, and pages can share one list, so the list is not searched for every one of them.
    const names = new Map<PDFDict, { byForm: Map<PDFRef, string>; next: number }>();
    const kept = new Map<PageModel, Set<number>>();
    for (const model of this.pages) {
      const root = model.text.scopes[0];
      // A glyph inside a box carries the position of the `Do` of the page that led to it.
      const affected = new Set<number>();
      const touched = new Set<number>();
      for (const glyph of model.text.glyphs) {
        if (glyph.scope === root) continue;
        if (shared.has(glyph.scope)) affected.add(glyph.rootOp);
        if (requested.has(glyph)) touched.add(glyph.rootOp);
      }
      const xObjects = this.scopeOwners.get(root)?.resources.lookup(PDFName.of('XObject'));
      if (!(xObjects instanceof PDFDict)) continue;
      let given = names.get(xObjects);
      if (!given) {
        given = { byForm: new Map(), next: 1 };
        names.set(xObjects, given);
      }
      for (const opIndex of affected) {
        if (touched.has(opIndex)) continue;
        const [name] = root.operations[opIndex].operands;
        const ref = name?.type === 'name' ? xObjects.get(PDFName.of(name.raw.slice(1))) : undefined;
        if (!(ref instanceof PDFRef)) continue;
        const original = this.originalForm(ref, changed, originals);
        if (original === ref) continue;
        let newName = given.byForm.get(original);
        if (!newName) {
          // A template that this library filled before can hold such names already.
          do {
            newName = `PHKept${given.next}`;
            given.next += 1;
          } while (xObjects.has(PDFName.of(newName)));
          xObjects.set(PDFName.of(newName), original);
          given.byForm.set(original, newName);
        }
        editsFor(root).swaps.set(opIndex, operation('Do', [nameToken(newName)]));
        const unchanged = kept.get(model);
        if (unchanged) unchanged.add(opIndex);
        else kept.set(model, new Set([opIndex]));
      }
    }
    return kept;
  }

  /** The XObjects that the resources of a scope list, by name. Only some of them are forms. */
  private xObjectsListedBy(scope: ContentScope): [name: PDFName, ref: PDFRef][] {
    const xObjects = this.scopeOwners.get(scope)?.resources.lookup(PDFName.of('XObject'));
    if (!(xObjects instanceof PDFDict)) return [];
    const listed: [PDFName, PDFRef][] = [];
    for (const [name, value] of xObjects.entries()) {
      if (value instanceof PDFRef) listed.push([name, value]);
    }
    return listed;
  }

  /**
   * A form as it was before this fill: the form itself when neither it nor a form it draws is among
   * the changed ones, and otherwise a copy that draws the same content and the original of every
   * form it lists. The streams read from the file are not modified by a fill, which writes new ones
   * in their place, so they can be copied at any time.
   */
  private originalForm(ref: PDFRef, changed: Set<ContentScope>, originals: Map<PDFRef, PDFRef>): PDFRef {
    const known = originals.get(ref);
    if (known) return known;
    const scope = this.formScopes.get(ref);
    const owner = scope && this.scopeOwners.get(scope);
    if (!scope || !changed.has(scope) || owner?.kind !== 'form') return ref;

    const { context } = this.document;
    const copyRef = context.nextRef();
    // Recorded before its forms are looked at, so that a form that lists itself ends here.
    originals.set(ref, copyRef);
    const copy = owner.stream.clone(context) as PDFStream;
    let xObjects: PDFDict | null = null;
    for (const [name, listed] of this.xObjectsListedBy(scope)) {
      const original = this.originalForm(listed, changed, originals);
      if (original === listed) continue;
      if (!xObjects) {
        const resources = owner.resources.clone(context);
        xObjects = (owner.resources.lookup(PDFName.of('XObject')) as PDFDict).clone(context);
        resources.set(PDFName.of('XObject'), xObjects);
        copy.dict.set(PDFName.of('Resources'), resources);
      }
      xObjects.set(name, original);
    }
    context.assign(copyRef, copy);
    return copyRef;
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
