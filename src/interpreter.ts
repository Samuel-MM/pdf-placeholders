import type { Operation, Token } from './contentStream.js';
import { PdfPlaceholdersError } from './errors.js';
import type { PdfFontInfo } from './fonts.js';
import { IDENTITY, type Matrix, applyToPoint, isInvertible, multiply, translate } from './matrix.js';

export interface GraphicsState {
  ctm: Matrix;
  fontName: string | null;
  font: PdfFontInfo | null;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  horizontalScale: number;
  leading: number;
  rise: number;
  renderMode: number;
  fillColor: Operation[];
  strokeColor: Operation[];
  extGState: Operation[];
  lineWidth: Operation | null;
}

export interface PlacedGlyph {
  sequence: number;
  opIndex: number;
  elementIndex: number;
  byteStart: number;
  byteEnd: number;
  code: number;
  unicode: string;
  advance: number;
  textMatrix: Matrix;
  state: GraphicsState;
  textObjectEnd: number;
  scope: ContentScope;
  invocation: Invocation;
  rootOp: number;
}

export interface Invocation {
  ctm: Matrix;
  box: DeviceBox | null;
}

export type FontResolver = (resourceName: string) => PdfFontInfo | null;

export interface FormReference {
  scope: ContentScope;
  matrix: Matrix;
  bbox: [number, number, number, number] | null;
}

export interface DeviceBox {
  left: number;
  bottom: number;
  right: number;
  top: number;
}

export interface ContentScope {
  operations: Operation[];
  resolveFont: FontResolver;
  loadForm: (resourceName: string) => FormReference | null;
  ctmAt: Map<number, Matrix>;
  invocations: number;
}

function boxToDevice(bbox: [number, number, number, number], matrix: Matrix): DeviceBox {
  const [x0, y0, x1, y1] = bbox;
  const corners = [applyToPoint(matrix, x0, y0), applyToPoint(matrix, x1, y0), applyToPoint(matrix, x0, y1), applyToPoint(matrix, x1, y1)];
  return {
    left: Math.min(...corners.map(([x]) => x)),
    right: Math.max(...corners.map(([x]) => x)),
    bottom: Math.min(...corners.map(([, y]) => y)),
    top: Math.max(...corners.map(([, y]) => y)),
  };
}

export interface PageText {
  glyphs: PlacedGlyph[];
  scopes: ContentScope[];
}

const MAX_FORM_DEPTH = 12;
const MAX_OPERATIONS_PER_PAGE = 2_000_000;

interface Walk {
  glyphs: PlacedGlyph[];
  scopes: Set<ContentScope>;
  active: Set<ContentScope>;
  operations: number;
}

function tooComplex(): PdfPlaceholdersError {
  return new PdfPlaceholdersError('INVALID_PDF', 'The PDF has a page that is too complex to process. It may be damaged or crafted to exhaust resources.');
}

const FILL_COLOR_SET = new Set(['g', 'rg', 'k']);
const STROKE_COLOR_SET = new Set(['G', 'RG', 'K']);

function numberAt(operands: Token[], index: number): number {
  const token = operands[index];
  return token?.type === 'number' ? token.value : 0;
}

function initialState(): GraphicsState {
  return {
    ctm: IDENTITY,
    fontName: null,
    font: null,
    fontSize: 0,
    charSpacing: 0,
    wordSpacing: 0,
    horizontalScale: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
    fillColor: [],
    strokeColor: [],
    extGState: [],
    lineWidth: null,
  };
}

export function interpretPage(root: ContentScope): PageText {
  const walk: Walk = { glyphs: [], scopes: new Set(), active: new Set(), operations: 0 };
  interpretScope(root, initialState(), walk, 0, null, { ctm: IDENTITY, box: null });
  return { glyphs: walk.glyphs, scopes: [...walk.scopes] };
}

function interpretScope(
  scope: ContentScope,
  startState: GraphicsState,
  walk: Walk,
  depth: number,
  rootOp: number | null,
  invocation: Invocation,
): void {
  const { operations, resolveFont, ctmAt } = scope;
  const { glyphs } = walk;
  walk.operations += operations.length;
  if (walk.operations > MAX_OPERATIONS_PER_PAGE) throw tooComplex();
  scope.invocations += 1;
  walk.scopes.add(scope);
  walk.active.add(scope);
  const stack: GraphicsState[] = [];
  let state = startState;
  let textMatrix: Matrix = IDENTITY;
  let lineMatrix: Matrix = IDENTITY;
  let textObjectGlyphs: PlacedGlyph[] = [];

  const update = (changes: Partial<GraphicsState>) => {
    state = { ...state, ...changes };
  };

  const moveLine = (tx: number, ty: number) => {
    lineMatrix = multiply(translate(tx, ty), lineMatrix);
    textMatrix = lineMatrix;
  };

  const show = (bytes: Uint8Array, opIndex: number, elementIndex: number) => {
    const font = state.font;
    if (!font || !font.supported) return;
    let byteStart = 0;
    for (const glyph of font.decode(bytes)) {
      font.markUsed(glyph.code);
      const advance = (glyph.width * state.fontSize + state.charSpacing + (glyph.isWordSpace ? state.wordSpacing : 0))
        * state.horizontalScale;
      if (!isInvertible(multiply(textMatrix, state.ctm)) || state.fontSize === 0 || state.horizontalScale === 0) {
        textMatrix = multiply(translate(advance, 0), textMatrix);
        byteStart += glyph.byteLength;
        continue;
      }
      const placed: PlacedGlyph = {
        sequence: glyphs.length,
        opIndex,
        elementIndex,
        byteStart,
        byteEnd: byteStart + glyph.byteLength,
        code: glyph.code,
        unicode: glyph.unicode,
        advance,
        textMatrix,
        state,
        textObjectEnd: -1,
        scope,
        invocation,
        rootOp: rootOp ?? -1,
      };
      glyphs.push(placed);
      textObjectGlyphs.push(placed);
      textMatrix = multiply(translate(advance, 0), textMatrix);
      byteStart += glyph.byteLength;
    }
  };

  operations.forEach((op, opIndex) => {
    const { operator, operands } = op;
    switch (operator) {
      case 'q':
        stack.push(state);
        break;
      case 'Q':
        state = stack.pop() ?? state;
        break;
      case 'cm':
        update({ ctm: multiply(operands.map((token) => (token.type === 'number' ? token.value : 0)) as unknown as Matrix, state.ctm) });
        break;
      case 'w':
        update({ lineWidth: op });
        break;
      case 'gs':
        update({ extGState: [...state.extGState, op] });
        break;
      case 'cs':
        update({ fillColor: [op] });
        break;
      case 'sc':
      case 'scn':
        update({ fillColor: [...state.fillColor.filter((item) => item.operator === 'cs'), op] });
        break;
      case 'CS':
        update({ strokeColor: [op] });
        break;
      case 'SC':
      case 'SCN':
        update({ strokeColor: [...state.strokeColor.filter((item) => item.operator === 'CS'), op] });
        break;
      case 'BT':
        textMatrix = IDENTITY;
        lineMatrix = IDENTITY;
        textObjectGlyphs = [];
        break;
      case 'ET':
        closeTextObject(opIndex);
        break;
      case 'Tf': {
        const name = operands[0]?.type === 'name' ? operands[0].raw.slice(1) : null;
        update({ fontName: name, font: name ? resolveFont(name) : null, fontSize: numberAt(operands, 1) });
        break;
      }
      case 'Tc':
        update({ charSpacing: numberAt(operands, 0) });
        break;
      case 'Tw':
        update({ wordSpacing: numberAt(operands, 0) });
        break;
      case 'Tz':
        update({ horizontalScale: numberAt(operands, 0) / 100 });
        break;
      case 'TL':
        update({ leading: numberAt(operands, 0) });
        break;
      case 'Ts':
        update({ rise: numberAt(operands, 0) });
        break;
      case 'Tr':
        update({ renderMode: numberAt(operands, 0) });
        break;
      case 'Td':
        moveLine(numberAt(operands, 0), numberAt(operands, 1));
        break;
      case 'TD':
        update({ leading: -numberAt(operands, 1) });
        moveLine(numberAt(operands, 0), numberAt(operands, 1));
        break;
      case 'Tm':
        lineMatrix = operands.map((token) => (token.type === 'number' ? token.value : 0)) as unknown as Matrix;
        textMatrix = lineMatrix;
        break;
      case 'T*':
        moveLine(0, -state.leading);
        break;
      case 'Tj':
        if (operands[0]?.type === 'string') show(operands[0].bytes, opIndex, 0);
        break;
      case "'":
        moveLine(0, -state.leading);
        if (operands[0]?.type === 'string') show(operands[0].bytes, opIndex, 0);
        break;
      case '"':
        update({ wordSpacing: numberAt(operands, 0), charSpacing: numberAt(operands, 1) });
        moveLine(0, -state.leading);
        if (operands[2]?.type === 'string') show(operands[2].bytes, opIndex, 0);
        break;
      case 'TJ': {
        const array = operands[0];
        if (array?.type !== 'array') break;
        array.items.forEach((item, elementIndex) => {
          if (item.type === 'string') {
            show(item.bytes, opIndex, elementIndex);
          } else if (item.type === 'number') {
            textMatrix = multiply(translate((-item.value / 1000) * state.fontSize * state.horizontalScale, 0), textMatrix);
          }
        });
        break;
      }
      case 'Do': {
        ctmAt.set(opIndex, state.ctm);
        if (operands[0]?.type !== 'name' || depth >= MAX_FORM_DEPTH) break;
        const form = scope.loadForm(operands[0].raw.slice(1));
        if (form && !walk.active.has(form.scope)) {
          const formCtm = multiply(form.matrix, state.ctm);
          const box = form.bbox ? boxToDevice(form.bbox, formCtm) : invocation.box;
          interpretScope(form.scope, { ...state, ctm: formCtm }, walk, depth + 1, rootOp ?? opIndex, { ctm: formCtm, box });
        }
        break;
      }
      default:
        if (FILL_COLOR_SET.has(operator)) update({ fillColor: [op] });
        else if (STROKE_COLOR_SET.has(operator)) update({ strokeColor: [op] });
    }
  });
  if (textObjectGlyphs.length > 0) closeTextObject(operations.length - 1);
  walk.active.delete(scope);

  function closeTextObject(opIndex: number): void {
    for (const glyph of textObjectGlyphs) {
      glyph.textObjectEnd = opIndex;
      if (rootOp === null) glyph.rootOp = opIndex;
    }
    ctmAt.set(opIndex, state.ctm);
    textObjectGlyphs = [];
  }
}
