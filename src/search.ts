import type { PlacedGlyph } from './interpreter.js';
import { type Matrix, applyToPoint, invert, multiply } from './matrix.js';

/** A run of glyphs to replace: a delimited placeholder, a pattern match, or one line of either. */
export interface TextMatch {
  key: string;
  label: string;
  glyphs: PlacedGlyph[];
}

/** A delimited placeholder or a pattern match, as found when the template is read. */
export interface Occurrence extends TextMatch {
  /** Which matcher found it: 0 for the delimiters, then the patterns in the order given. */
  matcher: number;
  /** The text of the occurrence in the search text. */
  text: string;
  captures: (string | undefined)[];
  groups: Record<string, string | undefined>;
  /** Where the occurrence starts and ends in the search text of its page. */
  start: number;
  end: number;
  /**
   * The characters of the first and last glyph that are outside the match. A glyph that stands for
   * several characters, such as a ligature, is removed whole, so these are written back with the value.
   */
  before: string;
  after: string;
}

/** A pattern as the search runs it: its key, and a copy of the regex that is global and not sticky. */
export interface SearchPattern {
  key: string;
  regex: RegExp;
}

export interface LineGlyph {
  glyph: PlacedGlyph;
  start: number;
  end: number;
}

/** The glyphs that layout treats as one line, in the text space of the glyph the line was built around. */
export interface LineShape {
  frame: Matrix;
  fontSize: number;
  glyphs: LineGlyph[];
}

export interface TextLine<T extends TextMatch = TextMatch> extends LineShape {
  matches: T[];
}

export type Delimiters = readonly [open: string, close: string];

export const DEFAULT_DELIMITERS: Delimiters = ['[', ']'];

function compact(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function placeholderPattern([open, close]: Delimiters): RegExp {
  const start = escapeRegExp(compact(open));
  const end = escapeRegExp(compact(close));
  return new RegExp(`${start}((?:(?!${start}|${end}).){1,120})${end}`, 'gsu');
}

export function normalizeKey(text: string, delimiters: Delimiters | null = DEFAULT_DELIMITERS): string {
  let key = compact(text);
  if (!delimiters) return key;
  const start = compact(delimiters[0]);
  const end = compact(delimiters[1]);
  if (key.startsWith(start) && key.endsWith(end) && key.length > start.length + end.length) {
    key = key.slice(start.length, key.length - end.length);
  }
  return key;
}

export function deviceMatrix(glyph: PlacedGlyph): Matrix {
  return multiply(glyph.textMatrix, glyph.state.ctm);
}

export function findPlaceholders(glyphs: PlacedGlyph[], delimiters: Delimiters = DEFAULT_DELIMITERS): TextMatch[] {
  const chars: string[] = [];
  const owners: number[] = [];
  glyphs.forEach((glyph, index) => {
    const text = glyph.unicode === '' ? '�' : glyph.unicode.normalize('NFKC');
    for (const char of text) {
      if (/\s/.test(char)) continue;
      chars.push(char);
      owners.push(index);
    }
  });

  const searchable = chars.join('');
  const charAtUnit = new Int32Array(searchable.length + 1);
  let unit = 0;
  chars.forEach((char, charIndex) => {
    for (let offset = 0; offset < char.length; offset += 1) charAtUnit[unit + offset] = charIndex;
    unit += char.length;
  });
  charAtUnit[unit] = chars.length;
  const matches: TextMatch[] = [];
  for (const match of searchable.matchAll(placeholderPattern(delimiters))) {
    const startChar = charAtUnit[match.index];
    const endChar = charAtUnit[match.index + match[0].length] - 1;
    const matched = glyphs.slice(owners[startChar], owners[endChar] + 1);
    const label = matched.map((glyph) => glyph.unicode).join('').normalize('NFKC').replace(/\s+/g, ' ').trim();
    matches.push({ key: normalizeKey(match[0], delimiters), label, glyphs: matched });
  }
  return matches;
}

/** How far from the baseline of a line a glyph may sit, as a share of the font size. */
const BASELINE_TOLERANCE = 0.35;
/** The widest gap inside a line, as a share of the font size. A wider one separates columns. */
const MAX_LINE_GAP = 1.5;
/** The gap that reads as a space, in ems, on top of the letter spacing of the line. */
const WORD_GAP = 0.12;
/** How far back, in ems, the next glyph must start before the move counts as a new line and not as kerning. */
const BACKWARD_JUMP = 0.5;
/** A line needs this many gaps between letters before their median is taken as its letter spacing. */
const MIN_SPACING_SAMPLES = 4;

function median(values: number[]): number {
  values.sort((first, second) => first - second);
  const middle = values.length >> 1;
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function sameStyle(first: PlacedGlyph, second: PlacedGlyph): boolean {
  return first.state === second.state || first.state.font === second.state.font;
}

/** The text a glyph adds to the search text. Empty for a glyph that is only whitespace. */
function searchable(glyph: PlacedGlyph): string {
  const { unicode } = glyph;
  if (unicode.length === 1) {
    const code = unicode.charCodeAt(0);
    if (code > 0x20 && code < 0x7f) return unicode;
  }
  if (unicode === '') return '\uFFFD';
  // NFKC turns a spacing accent such as U+00B4 into a space and a combining mark. That space is not
  // a gap between words, so whitespace at the ends is dropped.
  return unicode.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/** Whether a piece of text starts with a combining mark, such as the accent U+0301. */
function startsWithMark(text: string): boolean {
  return text.charCodeAt(0) >= 0x300 && /^\p{M}/u.test(text);
}

/**
 * The text of a page as the patterns see it: the glyphs in the order the PDF draws them, with a
 * space where a reader sees a gap between words and a line break where a line ends. It also records
 * which part of the text each glyph stands for.
 */
export class SearchText {
  private constructor(
    readonly text: string,
    private readonly starts: Int32Array,
    private readonly ends: Int32Array,
  ) {}

  static of(glyphs: PlacedGlyph[]): SearchText {
    const count = glyphs.length;
    const texts = new Array<string>(count);
    const breakBefore = new Uint8Array(count);
    const gaps = new Float64Array(count);
    const sizes = new Float64Array(count);

    // Line breaks first, because the letter spacing of a line is measured over the whole line.
    // Everything is measured in the text space of the previous glyph, where its font size applies.
    let a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;
    let determinant = 1;
    let advance = 0;
    let fontSize = 1;
    // The point a line has reached. An accent drawn back over a letter ends before the letter does,
    // and the gap to the next letter is measured from the end of the letter.
    let reachX = 0;
    let reachY = 0;
    let hasReach = false;
    for (let index = 0; index < count; index += 1) {
      const glyph = glyphs[index];
      texts[index] = searchable(glyph);
      const device = deviceMatrix(glyph);
      if (index > 0) {
        const dx = device[4] - e;
        const dy = device[5] - f;
        const x = (dx * d - dy * c) / determinant;
        const baseline = (dy * a - dx * b) / determinant;
        let reach = advance;
        if (hasReach) {
          const reachDx = reachX - e;
          const reachDy = reachY - f;
          reach = Math.max(reach, (reachDx * d - reachDy * c) / determinant);
        }
        if (reach === advance) {
          reachX = e + advance * a;
          reachY = f + advance * b;
          hasReach = true;
        }
        const gap = (x - reach) / fontSize;
        const jumpsBack = x < advance - BACKWARD_JUMP * fontSize && x < 0;
        gaps[index] = gap;
        if (Math.abs(baseline) > BASELINE_TOLERANCE * fontSize || jumpsBack || gap > MAX_LINE_GAP) {
          breakBefore[index] = 1;
          hasReach = false;
        }
      }
      a = device[0];
      b = device[1];
      c = device[2];
      d = device[3];
      e = device[4];
      f = device[5];
      determinant = a * d - b * c;
      advance = glyph.advance;
      fontSize = Math.abs(glyph.state.fontSize) || 1;
      sizes[index] = Math.round(fontSize * Math.hypot(c, d) * 100);
    }

    const spacings = new Float64Array(count);
    const letterSpacing = (from: number, to: number, fallback: number): number => {
      const samples: number[] = [];
      for (let index = from + 1; index < to; index += 1) {
        if (texts[index] !== '' && texts[index - 1] !== '') samples.push(gaps[index]);
      }
      return samples.length >= MIN_SPACING_SAMPLES ? Math.max(0, median(samples)) : fallback;
    };

    const starts = new Int32Array(count);
    const ends = new Int32Array(count);
    const parts: string[] = [];
    let length = 0;
    let separator = '';
    // The first glyph of the piece of text added last. An accent that joins it stands for it too.
    let partStart = 0;
    let lineStart = 0;
    while (lineStart < count) {
      let lineEnd = lineStart + 1;
      while (lineEnd < count && breakBefore[lineEnd] === 0) lineEnd += 1;

      // The letter spacing of the line, and of each part of it set in one font and size. A part with
      // too few letters to tell takes the spacing of the line, so that a line can mix a letter-spaced
      // label with ordinary text.
      const lineSpacing = letterSpacing(lineStart, lineEnd, 0);
      let runStart = lineStart;
      for (let index = lineStart + 1; index <= lineEnd; index += 1) {
        if (index < lineEnd && sameStyle(glyphs[index - 1], glyphs[index]) && sizes[index - 1] === sizes[index]) continue;
        spacings.fill(letterSpacing(runStart, index, lineSpacing), runStart, index);
        runStart = index;
      }

      for (let index = lineStart; index < lineEnd; index += 1) {
        const text = texts[index];
        if (index > lineStart && separator === '' && (text === '' || texts[index - 1] === '' || gaps[index] >= spacings[index - 1] + WORD_GAP)) {
          separator = ' ';
        }
        if (text === '') {
          starts[index] = length;
          ends[index] = length;
          continue;
        }
        // An accent drawn as a glyph of its own reads as a combining mark. It joins the letter
        // before it, as it does in a string, so that "é" is one character however the PDF draws it.
        // The glyphs of the letter and of the accent then all stand for that character.
        if (separator === '' && parts.length > 0 && startsWithMark(text)) {
          const previous = parts[parts.length - 1];
          const joined = (previous + text).normalize('NFKC');
          if (joined.length < previous.length + text.length) {
            parts[parts.length - 1] = joined;
            length += joined.length - previous.length;
            starts[index] = starts[partStart];
            ends.fill(length, partStart, index + 1);
            continue;
          }
        }
        if (length > 0 && separator !== '') {
          parts.push(separator);
          length += 1;
        }
        separator = '';
        starts[index] = length;
        parts.push(text);
        length += text.length;
        ends[index] = length;
        partStart = index;
      }
      separator = '\n';
      lineStart = lineEnd;
    }
    return new SearchText(parts.join(''), starts, ends);
  }

  /** Where the text of a glyph starts. A glyph that is only whitespace has no text of its own. */
  startOf(glyph: PlacedGlyph): number {
    return this.starts[glyph.sequence];
  }

  endOf(glyph: PlacedGlyph): number {
    return this.ends[glyph.sequence];
  }

  /** The text from the start of one glyph to the end of another. */
  between(first: PlacedGlyph, last: PlacedGlyph): string {
    return this.text.slice(this.starts[first.sequence], this.ends[last.sequence]);
  }

  /** The first and last glyph, by their place in drawing order, that hold part of a range of the text. */
  glyphRange(start: number, end: number): [first: number, last: number] {
    let low = 0;
    let high = this.ends.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ends[middle] > start) high = middle;
      else low = middle + 1;
    }
    const first = low;
    high = this.starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.starts[middle] < end) low = middle + 1;
      else high = middle;
    }
    return [first, low - 1];
  }
}

/** A copy of a regex that finds every match from the start of the text, whatever its `lastIndex` and flags. */
export function searchRegex(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, '')}g`);
}

/** A regex for a literal string: the same characters, with any or no whitespace where the string has some. */
export function literalRegex(text: string): RegExp {
  const words = text.normalize('NFKC').trim().split(/\s+/).map(escapeRegExp);
  return new RegExp(words.join('\\s*'), 'gu');
}

export interface PatternHit {
  start: number;
  end: number;
  captures: (string | undefined)[];
  groups: Record<string, string | undefined>;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

const WHITESPACE = /\s/;

/**
 * Runs a regex made by {@link searchRegex} over a text. Empty matches are skipped, whitespace is
 * trimmed from both ends of a match, and a boundary between the two halves of a surrogate pair moves
 * outward to the whole character. Two matches of a regex without the `u` flag can then cover the same
 * character; the overlap rule drops the later one.
 */
export function patternHits(text: string, regex: RegExp): PatternHit[] {
  const hits: PatternHit[] = [];
  for (const match of text.matchAll(regex)) {
    let start = match.index;
    let end = start + match[0].length;
    while (start < end && WHITESPACE.test(text[start])) start += 1;
    while (end > start && WHITESPACE.test(text[end - 1])) end -= 1;
    if (start === end) continue;
    if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) start -= 1;
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end += 1;
    hits.push({ start, end, captures: match.slice(1), groups: { ...match.groups } });
  }
  return hits;
}

/** The delimited placeholders of a page as occurrences, with their text taken from the search text. */
export function delimitedOccurrences(glyphs: PlacedGlyph[], search: SearchText | null, delimiters: Delimiters): Occurrence[] {
  return findPlaceholders(glyphs, delimiters).map((match) => {
    const first = match.glyphs[0];
    const last = match.glyphs[match.glyphs.length - 1];
    return {
      ...match,
      matcher: 0,
      text: search ? search.between(first, last) : match.label,
      captures: [],
      groups: {},
      start: search ? search.startOf(first) : 0,
      end: search ? search.endOf(last) : 0,
      before: '',
      after: '',
    };
  });
}

/** The matches of one pattern on a page. `matcher` is its place in the order of the matchers. */
export function patternOccurrences(glyphs: PlacedGlyph[], search: SearchText, pattern: SearchPattern, matcher: number): Occurrence[] {
  const occurrences: Occurrence[] = [];
  for (const hit of patternHits(search.text, pattern.regex)) {
    const [first, last] = search.glyphRange(hit.start, hit.end);
    if (last < first) continue;
    const text = search.text.slice(hit.start, hit.end);
    occurrences.push({
      key: pattern.key,
      label: text,
      glyphs: glyphs.slice(first, last + 1),
      matcher,
      text,
      captures: hit.captures,
      groups: hit.groups,
      start: hit.start,
      end: hit.end,
      before: search.text.slice(search.startOf(glyphs[first]), hit.start),
      after: search.text.slice(hit.end, search.endOf(glyphs[last])),
    });
  }
  return occurrences;
}

/**
 * Why a pattern match cannot be filled, or `null` when it can.
 *
 * `unsupported`: layout has no line for the glyph the match starts at, because the advance of that
 * glyph runs backwards, as in mirrored text. A fill would have nothing to rebuild around the value.
 *
 * `spans`: the match is not one line. Its text must have no line break, and layout must see its
 * glyphs as one line. Both are needed: the search text can break where layout does not, as when the
 * right half of a line is drawn before the left half, and layout can break where the search text
 * does not, because it measures gaps with the font size of the first glyph of the match.
 */
export function matchProblem(occurrence: Occurrence, index: GlyphIndex): 'unsupported' | 'spans' | null {
  if (index.lineAround(occurrence.glyphs[0]).glyphs.length === 0) return 'unsupported';
  if (occurrence.text.includes('\n') || splitMatchByLine(occurrence, index).length !== 1) return 'spans';
  return null;
}

export interface DroppedOccurrence {
  occurrence: Occurrence;
  winner: Occurrence;
}

/**
 * Keeps, of the occurrences that share a glyph, the one whose first glyph is drawn first, and among
 * those that start at the same glyph the one whose matcher is listed first. The result is in drawing
 * order. Occurrences are compared by glyph because delimited placeholders are found in the compact
 * text and pattern matches in the search text, so their offsets cannot be compared.
 */
export function resolveOverlaps(candidates: Occurrence[]): { kept: Occurrence[]; dropped: DroppedOccurrence[] } {
  const sorted = candidates
    .map((occurrence, order) => ({ occurrence, order }))
    .sort((first, second) => first.occurrence.glyphs[0].sequence - second.occurrence.glyphs[0].sequence
      || first.occurrence.matcher - second.occurrence.matcher
      || first.order - second.order);
  const kept: Occurrence[] = [];
  const dropped: DroppedOccurrence[] = [];
  let winner: Occurrence | null = null;
  let taken = -1;
  for (const { occurrence } of sorted) {
    if (winner && occurrence.glyphs[0].sequence <= taken) {
      dropped.push({ occurrence, winner });
      continue;
    }
    kept.push(occurrence);
    winner = occurrence;
    taken = occurrence.glyphs[occurrence.glyphs.length - 1].sequence;
  }
  return { kept, dropped };
}

/**
 * Whether a dropped match only repeats its winner: both are matches of one pattern and their ranges
 * in the search text overlap. Matches of one regex never overlap on their own, so this comes from a
 * boundary that was moved out of a surrogate pair, and is nothing the caller wrote.
 */
export function isWidenedDuplicate({ occurrence, winner }: DroppedOccurrence): boolean {
  return occurrence.matcher === winner.matcher && occurrence.matcher > 0
    && occurrence.start < winner.end && winner.start < occurrence.end;
}

interface PositionedGlyph {
  glyph: PlacedGlyph;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

const AXIS_EPSILON = 1e-6;

export class GlyphIndex {
  private readonly byY: PositionedGlyph[];
  private readonly ys: Float64Array;
  private readonly positions = new Map<PlacedGlyph, PositionedGlyph>();
  private readonly shapes = new Map<PlacedGlyph, LineShape>();

  constructor(glyphs: PlacedGlyph[]) {
    for (const glyph of glyphs) {
      const device = deviceMatrix(glyph);
      const [startX, startY] = applyToPoint(device, 0, 0);
      const [endX, endY] = applyToPoint(device, glyph.advance, 0);
      this.positions.set(glyph, { glyph, startX, startY, endX, endY });
    }
    this.byY = [...this.positions.values()].sort((first, second) => first.startY - second.startY);
    this.ys = Float64Array.from(this.byY, (item) => item.startY);
  }

  positionOf(glyph: PlacedGlyph): PositionedGlyph {
    const position = this.positions.get(glyph);
    if (position) return position;
    const device = deviceMatrix(glyph);
    const [startX, startY] = applyToPoint(device, 0, 0);
    const [endX, endY] = applyToPoint(device, glyph.advance, 0);
    return { glyph, startX, startY, endX, endY };
  }

  /**
   * The line that layout builds around a glyph. It is the same for every match that starts at that
   * glyph, so it is kept: a match is split by line before it is grouped, and both steps ask for it.
   */
  lineAround(anchor: PlacedGlyph): LineShape {
    let shape = this.shapes.get(anchor);
    if (!shape) {
      shape = shapeAround(anchor, this);
      this.shapes.set(anchor, shape);
    }
    return shape;
  }

  near(frame: Matrix, tolerance: number): PositionedGlyph[] {
    const axisAligned = Math.abs(frame[1]) < AXIS_EPSILON && Math.abs(frame[2]) < AXIS_EPSILON;
    if (!axisAligned) return this.byY;
    const margin = tolerance * Math.abs(frame[3]) + AXIS_EPSILON;
    return this.byY.slice(this.lowerBound(frame[5] - margin), this.lowerBound(frame[5] + margin + AXIS_EPSILON));
  }

  private lowerBound(value: number): number {
    let low = 0;
    let high = this.ys.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ys[middle] < value) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

function project(inverseFrame: Matrix, position: PositionedGlyph): { start: number; end: number; baseline: number } {
  const [start, baseline] = applyToPoint(inverseFrame, position.startX, position.startY);
  const [end] = applyToPoint(inverseFrame, position.endX, position.endY);
  return { start, end, baseline };
}

function shapeAround(anchor: PlacedGlyph, index: GlyphIndex): LineShape {
  const frame = deviceMatrix(anchor);
  const inverseFrame = invert(frame);
  const fontSize = Math.abs(anchor.state.fontSize) || 1;
  const tolerance = fontSize * BASELINE_TOLERANCE;
  const maxGap = fontSize * MAX_LINE_GAP;

  const sameBaseline = index.near(frame, tolerance)
    .map((position) => ({ glyph: position.glyph, ...project(inverseFrame, position) }))
    .filter((item) => Math.abs(item.baseline) <= tolerance && item.end >= item.start - 1e-6)
    .sort(byPosition);

  // A glyph whose advance runs backwards, as in mirrored text, is not in its own line.
  const anchorPosition = sameBaseline.findIndex((item) => item.glyph === anchor);
  if (anchorPosition < 0) return { frame, fontSize, glyphs: [] };
  let first = anchorPosition;
  while (first > 0 && sameBaseline[first].start - sameBaseline[first - 1].end <= maxGap) first -= 1;
  let last = anchorPosition;
  while (last < sameBaseline.length - 1 && sameBaseline[last + 1].start - sameBaseline[last].end <= maxGap) last += 1;

  const glyphs = sameBaseline.slice(first, last + 1).map(({ glyph, start, end }) => ({ glyph, start, end }));
  return { frame, fontSize, glyphs };
}

export function buildLine<T extends TextMatch>(match: T, index: GlyphIndex): TextLine<T> {
  return { ...index.lineAround(match.glyphs[0]), matches: [match] };
}

/**
 * Splits the glyphs of a match into one piece per layout line, in the order the lines are reached.
 * A match on a single line gives one piece. A glyph that no line can place, because its advance runs
 * backwards, stays with the piece of the glyph drawn before it, or after it when it comes first.
 */
export function splitMatchByLine(match: TextMatch, index: GlyphIndex): PlacedGlyph[][] {
  const pieceOf = new Map<PlacedGlyph, number>();
  let pieces = 0;
  let unplaced = 0;
  let remaining = match.glyphs;
  while (remaining.length > 0) {
    const wanted = new Set(remaining);
    const members = index.lineAround(remaining[0]).glyphs.filter((item) => wanted.has(item.glyph));
    if (members.length === remaining.length && pieces === 0 && unplaced === 0) return [match.glyphs];
    if (members.length === 0) {
      unplaced += 1;
      remaining = remaining.slice(1);
      continue;
    }
    for (const item of members) pieceOf.set(item.glyph, pieces);
    pieces += 1;
    remaining = remaining.filter((glyph) => !pieceOf.has(glyph));
  }
  if (pieces <= 1) return [match.glyphs];

  const result: PlacedGlyph[][] = Array.from({ length: pieces }, () => []);
  const leading: PlacedGlyph[] = [];
  let previous = -1;
  for (const glyph of match.glyphs) {
    const piece = pieceOf.get(glyph) ?? previous;
    if (piece < 0) {
      leading.push(glyph);
      continue;
    }
    if (leading.length > 0) result[piece].push(...leading.splice(0));
    result[piece].push(glyph);
    previous = piece;
  }
  return result;
}

function byPosition(first: LineGlyph, second: LineGlyph): number {
  return first.start - second.start || first.glyph.sequence - second.glyph.sequence;
}

function mergeLines<T extends TextMatch>(base: TextLine<T>, extra: TextLine<T>, index: GlyphIndex): TextLine<T> {
  const inverseFrame = invert(base.frame);
  const seen = new Set(base.glyphs.map((item) => item.glyph));
  const glyphs = [...base.glyphs];
  for (const { glyph } of extra.glyphs) {
    if (seen.has(glyph)) continue;
    seen.add(glyph);
    const { start, end } = project(inverseFrame, index.positionOf(glyph));
    glyphs.push({ glyph, start, end });
  }
  glyphs.sort(byPosition);
  return { ...base, glyphs, matches: [...base.matches, ...extra.matches] };
}

export function groupMatchesIntoLines<T extends TextMatch>(matches: T[], index: GlyphIndex): TextLine<T>[] {
  const lines: TextLine<T>[] = [];
  const lineOf = new Map<PlacedGlyph, TextLine<T>>();
  for (const match of matches) {
    let line = buildLine(match, index);
    const overlapping = new Set<TextLine<T>>();
    for (const item of line.glyphs) {
      const other = lineOf.get(item.glyph);
      if (other) overlapping.add(other);
    }
    for (const other of overlapping) {
      line = mergeLines(other, line, index);
      lines.splice(lines.indexOf(other), 1);
    }
    lines.push(line);
    for (const item of line.glyphs) lineOf.set(item.glyph, line);
  }
  return lines;
}
