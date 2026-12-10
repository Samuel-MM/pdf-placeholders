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

export interface TextLine {
  frame: Matrix;
  fontSize: number;
  glyphs: LineGlyph[];
  matches: PlaceholderMatch[];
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

function project(inverseFrame: Matrix, glyph: PlacedGlyph): { start: number; end: number; baseline: number } {
  const device = deviceMatrix(glyph);
  const [startX, startY] = applyToPoint(device, 0, 0);
  const [endX, endY] = applyToPoint(device, glyph.advance, 0);
  const [start, baseline] = applyToPoint(inverseFrame, startX, startY);
  const [end] = applyToPoint(inverseFrame, endX, endY);
  return { start, end, baseline };
}

export function buildLine(match: PlaceholderMatch, pageGlyphs: PlacedGlyph[]): TextLine {
  const anchor = match.glyphs[0];
  const frame = deviceMatrix(anchor);
  const inverseFrame = invert(frame);
  const fontSize = Math.abs(anchor.state.fontSize) || 1;
  const tolerance = fontSize * 0.35;
  const maxGap = fontSize * 1.5;

  const sameBaseline = pageGlyphs
    .map((glyph) => ({ glyph, ...project(inverseFrame, glyph) }))
    .filter((item) => Math.abs(item.baseline) <= tolerance && item.end >= item.start - 1e-6)
    .sort(byPosition);

  const anchorPosition = sameBaseline.findIndex((item) => item.glyph === anchor);
  let first = anchorPosition;
  while (first > 0 && sameBaseline[first].start - sameBaseline[first - 1].end <= maxGap) first -= 1;
  let last = anchorPosition;
  while (last < sameBaseline.length - 1 && sameBaseline[last + 1].start - sameBaseline[last].end <= maxGap) last += 1;

  const glyphs = sameBaseline.slice(first, last + 1).map(({ glyph, start, end }) => ({ glyph, start, end }));
  return { frame, fontSize, glyphs, matches: [match] };
}

function byPosition(first: LineGlyph, second: LineGlyph): number {
  return first.start - second.start || first.glyph.sequence - second.glyph.sequence;
}

function mergeLines(base: TextLine, extra: TextLine): TextLine {
  const inverseFrame = invert(base.frame);
  const seen = new Set(base.glyphs.map((item) => item.glyph));
  const glyphs = [...base.glyphs];
  for (const { glyph } of extra.glyphs) {
    if (seen.has(glyph)) continue;
    seen.add(glyph);
    const { start, end } = project(inverseFrame, glyph);
    glyphs.push({ glyph, start, end });
  }
  glyphs.sort(byPosition);
  return { ...base, glyphs, matches: [...base.matches, ...extra.matches] };
}

export function groupMatchesIntoLines(matches: PlaceholderMatch[], pageGlyphs: PlacedGlyph[]): TextLine[] {
  const lines: TextLine[] = [];
  const lineOf = new Map<PlacedGlyph, TextLine>();
  for (const match of matches) {
    let line = buildLine(match, pageGlyphs);
    const overlapping = new Set<TextLine>();
    for (const item of line.glyphs) {
      const other = lineOf.get(item.glyph);
      if (other) overlapping.add(other);
    }
    for (const other of overlapping) {
      line = mergeLines(other, line);
      lines.splice(lines.indexOf(other), 1);
    }
    lines.push(line);
    for (const item of line.glyphs) lineOf.set(item.glyph, line);
  }
  return lines;
}
