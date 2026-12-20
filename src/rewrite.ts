import {
  type Operation,
  type Token,
  arrayToken,
  bytesToken,
  nameToken,
  numberToken,
  operation,
} from './contentStream.js';
import type { ContentScope, GraphicsState, PlacedGlyph } from './interpreter.js';
import { type Matrix, applyToPoint, invert, isIdentity, multiply } from './matrix.js';
import { deviceMatrix } from './search.js';

export interface TextRun {
  scope: ContentScope;
  fontScope: ContentScope;
  invocationCtm: Matrix;
  insertAfter: number;
  state: GraphicsState;
  fontResource: string;
  fontSize: number;
  deviceMatrix: Matrix;
  items: Token[];
}

function showOperand(op: Operation): Token | undefined {
  if (op.operator === 'TJ' || op.operator === 'Tj' || op.operator === "'") return op.operands[0];
  if (op.operator === '"') return op.operands[2];
  return undefined;
}

export function elementBytes(op: Operation, elementIndex: number): Uint8Array {
  const operand = showOperand(op);
  if (operand?.type === 'array') {
    const item = operand.items[elementIndex];
    return item?.type === 'string' ? item.bytes : new Uint8Array();
  }
  return operand?.type === 'string' ? operand.bytes : new Uint8Array();
}

/** The `TJ` adjustment that moves the text position by an advance, in thousandths of the font size. */
export function kernFor(advance: number, state: GraphicsState): number {
  const scale = state.fontSize * state.horizontalScale;
  return scale === 0 ? 0 : (-advance * 1000) / scale;
}

class ItemBuilder {
  readonly items: Token[] = [];

  number(value: number): void {
    if (Math.abs(value) < 1e-4) return;
    const last = this.items[this.items.length - 1];
    if (last?.type === 'number') {
      this.items[this.items.length - 1] = numberToken(last.value + value);
    } else {
      this.items.push(numberToken(value));
    }
  }

  bytes(bytes: Uint8Array): void {
    if (bytes.length > 0) this.items.push(bytesToken(bytes));
  }

  token(token: Token): void {
    this.items.push(token);
  }
}

export function rebuildShowOperation(op: Operation, removals: PlacedGlyph[]): Operation[] {
  const operand = showOperand(op);
  const elements: Token[] = operand?.type === 'array' ? operand.items : operand ? [operand] : [];
  const byElement = new Map<number, PlacedGlyph[]>();
  for (const glyph of removals) {
    const list = byElement.get(glyph.elementIndex) ?? [];
    list.push(glyph);
    byElement.set(glyph.elementIndex, list);
  }

  const builder = new ItemBuilder();
  elements.forEach((element, elementIndex) => {
    if (element.type === 'number') {
      builder.number(element.value);
      return;
    }
    if (element.type !== 'string') {
      builder.token(element);
      return;
    }
    const removed = (byElement.get(elementIndex) ?? []).sort((first, second) => first.byteStart - second.byteStart);
    if (removed.length === 0) {
      builder.token(element);
      return;
    }
    let cursor = 0;
    for (const glyph of removed) {
      builder.bytes(element.bytes.slice(cursor, glyph.byteStart));
      // Its own state: in a text box drawn more than once, the removed glyphs of one operation can
      // come from different copies, and each copy has its own advance and scaling.
      builder.number(kernFor(glyph.advance, glyph.state));
      cursor = glyph.byteEnd;
    }
    builder.bytes(element.bytes.slice(cursor));
  });

  const showAll = operation('TJ', [arrayToken(builder.items)]);
  if (op.operator === "'") return [operation('T*'), showAll];
  if (op.operator === '"') {
    return [operation('Tw', [op.operands[0]]), operation('Tc', [op.operands[1]]), operation('T*'), showAll];
  }
  return [showAll];
}

export function shiftedDeviceMatrix(device: Matrix, frame: Matrix, shift: number): Matrix {
  const [a, b, c, d, e, f] = device;
  return [a, b, c, d, e + shift * frame[0], f + shift * frame[1]];
}

export function runFromGlyphs(glyphs: PlacedGlyph[], frame: Matrix, shift: number): TextRun {
  const first = glyphs[0];
  const state = first.state;
  const { operations } = first.scope;
  const device = deviceMatrix(first);
  const inverseFirst = invert(device);
  const builder = new ItemBuilder();
  let expected = 0;
  for (const glyph of glyphs) {
    const [startX, startY] = applyToPoint(deviceMatrix(glyph), 0, 0);
    const [x] = applyToPoint(inverseFirst, startX, startY);
    builder.number(kernFor(x - expected, state));
    builder.bytes(elementBytes(operations[glyph.opIndex], glyph.elementIndex).slice(glyph.byteStart, glyph.byteEnd));
    expected = x + glyph.advance;
  }
  return {
    scope: first.scope,
    fontScope: first.scope,
    invocationCtm: first.invocation.ctm,
    insertAfter: Math.max(...glyphs.map((glyph) => glyph.rootOp)),
    state,
    fontResource: state.fontName ?? '',
    fontSize: state.fontSize,
    deviceMatrix: shiftedDeviceMatrix(device, frame, shift),
    items: mergeAdjacentStrings(builder.items),
  };
}

function mergeAdjacentStrings(items: Token[]): Token[] {
  const merged: Token[] = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (item.type === 'string' && last?.type === 'string') {
      const bytes = new Uint8Array(last.bytes.length + item.bytes.length);
      bytes.set(last.bytes);
      bytes.set(item.bytes, last.bytes.length);
      merged[merged.length - 1] = bytesToken(bytes);
    } else {
      merged.push(item);
    }
  }
  return merged;
}

export type ResourceCategory = 'Font' | 'ExtGState' | 'ColorSpace' | 'Pattern';
export type ResourceRenamer = (category: ResourceCategory, name: string) => string;

const DEVICE_COLOR_SPACES = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);

function renameOperand(token: Token, category: ResourceCategory, rename: ResourceRenamer): Token {
  if (token.type !== 'name') return token;
  const name = token.raw.slice(1);
  if (category === 'ColorSpace' && DEVICE_COLOR_SPACES.has(name)) return token;
  return nameToken(rename(category, name));
}

function renameStateOperation(op: Operation, rename: ResourceRenamer): Operation {
  const { operator, operands } = op;
  if (operator === 'gs') return operation('gs', operands.map((token) => renameOperand(token, 'ExtGState', rename)));
  if (operator === 'cs' || operator === 'CS') {
    return operation(operator, operands.map((token) => renameOperand(token, 'ColorSpace', rename)));
  }
  if (operator === 'scn' || operator === 'SCN') {
    return operation(operator, operands.map((token) => renameOperand(token, 'Pattern', rename)));
  }
  return op;
}

export function emitRun(run: TextRun, insertionCtm: Matrix, rename: ResourceRenamer): Operation[] {
  const { state } = run;
  const placement = multiply(state.ctm, invert(insertionCtm));
  const textMatrix = multiply(run.deviceMatrix, invert(state.ctm));
  const ops: Operation[] = [operation('q')];
  if (!isIdentity(placement)) ops.push(operation('cm', placement.map(numberToken)));
  const stateStart = ops.length;
  ops.push(...state.extGState);
  if (state.lineWidth) ops.push(state.lineWidth);
  ops.push(...(state.fillColor.length > 0 ? state.fillColor : [operation('g', [numberToken(0)])]));
  ops.push(...(state.strokeColor.length > 0 ? state.strokeColor : [operation('G', [numberToken(0)])]));
  for (let index = stateStart; index < ops.length; index += 1) ops[index] = renameStateOperation(ops[index], rename);
  ops.push(
    operation('BT'),
    operation('Tf', [nameToken(rename('Font', run.fontResource)), numberToken(run.fontSize)]),
    operation('Tc', [numberToken(state.charSpacing)]),
    operation('Tw', [numberToken(state.wordSpacing)]),
    operation('Tz', [numberToken(state.horizontalScale * 100)]),
    operation('Ts', [numberToken(state.rise)]),
    operation('Tr', [numberToken(state.renderMode)]),
    operation('Tm', textMatrix.map(numberToken)),
    operation('TJ', [arrayToken(run.items)]),
    operation('ET'),
    operation('Q'),
  );
  return ops;
}
