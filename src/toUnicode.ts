const MAX_CODE = 0xffff;
const MAX_WRITES = 0x40000;

function hexToNumber(hex: string): number {
  return parseInt(hex.replace(/\s/g, '') || '0', 16);
}

function hexToUnicode(hex: string): string {
  const clean = hex.replace(/\s/g, '');
  const units: number[] = [];
  for (let index = 0; index + 4 <= clean.length; index += 4) {
    units.push(parseInt(clean.slice(index, index + 4), 16));
  }
  if (clean.length === 2) units.push(parseInt(clean, 16));
  return String.fromCharCode(...units);
}

function incrementLastUnit(text: string, offset: number): string {
  if (offset === 0 || text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1) + offset;
  return text.slice(0, -1) + String.fromCharCode(last);
}

export interface ToUnicodeMap {
  map: Map<number, string>;
  codeBytes: number;
}

export function parseToUnicode(cmap: string): ToUnicodeMap {
  const map = new Map<number, string>();
  let codeBytes = 0;
  let writes = 0;
  const tokens = cmap.match(/<[0-9a-fA-F\s]*>|\[|\]|begin\w+|end\w+/g) ?? [];
  let mode = '';
  let buffer: string[] = [];
  let arrayItems: string[] | null = null;

  for (const token of tokens) {
    if (token.startsWith('begin')) {
      mode = token;
      buffer = [];
      continue;
    }
    if (token.startsWith('end')) {
      mode = '';
      continue;
    }
    if (token === '[') {
      arrayItems = [];
      continue;
    }
    if (token === ']') {
      if (arrayItems && buffer.length === 2) {
        const low = hexToNumber(buffer[0]);
        const high = Math.min(hexToNumber(buffer[1]), MAX_CODE, low + arrayItems.length - 1);
        for (let code = low; code <= high; code += 1) map.set(code, hexToUnicode(arrayItems[code - low]));
      }
      arrayItems = null;
      buffer = [];
      continue;
    }
    const hex = token.slice(1, -1);
    if (arrayItems) {
      arrayItems.push(hex);
      continue;
    }
    buffer.push(hex);
    if (mode === 'begincodespacerange' && buffer.length === 2) {
      codeBytes = Math.max(codeBytes, Math.ceil(buffer[0].replace(/\s/g, '').length / 2));
      buffer = [];
    } else if (mode === 'beginbfchar' && buffer.length === 2) {
      map.set(hexToNumber(buffer[0]), hexToUnicode(buffer[1]));
      buffer = [];
    } else if (mode === 'beginbfrange' && buffer.length === 3) {
      const low = hexToNumber(buffer[0]);
      const high = Math.min(hexToNumber(buffer[1]), MAX_CODE);
      const start = hexToUnicode(buffer[2]);
      for (let code = low; code <= high && writes < MAX_WRITES; code += 1, writes += 1) {
        map.set(code, incrementLastUnit(start, code - low));
      }
      buffer = [];
    }
  }
  return { map, codeBytes };
}
