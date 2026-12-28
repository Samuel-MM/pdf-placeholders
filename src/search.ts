import type { PlacedGlyph } from './interpreter.js';
import { type Matrix, applyToPoint, invert, multiply } from './matrix.js';

export interface PlaceholderMatch {
  key: string;
  label: string;
  glyphs: PlacedGlyph[];
}

export interface LineGlyph {
  glyph: PlacedGlyph;
  start: number;
  end: number;
}

export interface LineShape {
  frame: Matrix;
  fontSize: number;
  glyphs: LineGlyph[];
}

export interface TextLine<T extends PlaceholderMatch = PlaceholderMatch> extends LineShape {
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

export function normalizeKey(text: string, [open, close]: Delimiters = DEFAULT_DELIMITERS): string {
  let key = compact(text);
  const start = compact(open);
  const end = compact(close);
  if (key.startsWith(start) && key.endsWith(end) && key.length > start.length + end.length) {
    key = key.slice(start.length, key.length - end.length);
  }
  return key;
}

export function deviceMatrix(glyph: PlacedGlyph): Matrix {
  return multiply(glyph.textMatrix, glyph.state.ctm);
}

export function findPlaceholders(glyphs: PlacedGlyph[], delimiters: Delimiters = DEFAULT_DELIMITERS): PlaceholderMatch[] {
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
  const matches: PlaceholderMatch[] = [];
  for (const match of searchable.matchAll(placeholderPattern(delimiters))) {
    const startChar = charAtUnit[match.index];
    const endChar = charAtUnit[match.index + match[0].length] - 1;
    const matched = glyphs.slice(owners[startChar], owners[endChar] + 1);
    const label = matched.map((glyph) => glyph.unicode).join('').normalize('NFKC').replace(/\s+/g, ' ').trim();
    matches.push({ key: normalizeKey(match[0], delimiters), label, glyphs: matched });
  }
  return matches;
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

  // The line is the same for every match that starts at the glyph, so it is kept: a match is split
  // by line before it is grouped, and both steps ask for it.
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
  const tolerance = fontSize * 0.35;
  const maxGap = fontSize * 1.5;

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

export function buildLine<T extends PlaceholderMatch>(match: T, index: GlyphIndex): TextLine<T> {
  return { ...index.lineAround(match.glyphs[0]), matches: [match] };
}

// A glyph that no line can place, because its advance runs backwards, stays with the piece of the
// glyph drawn before it, or after it when it comes first.
export function splitMatchByLine(match: PlaceholderMatch, index: GlyphIndex): PlacedGlyph[][] {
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

function mergeLines<T extends PlaceholderMatch>(base: TextLine<T>, extra: TextLine<T>, index: GlyphIndex): TextLine<T> {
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

export function groupMatchesIntoLines<T extends PlaceholderMatch>(matches: T[], index: GlyphIndex): TextLine<T>[] {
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
