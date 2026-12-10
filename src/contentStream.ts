export type Token =
  | { type: 'number'; value: number; raw: string }
  | { type: 'name'; raw: string }
  | { type: 'string'; bytes: Uint8Array; raw: string }
  | { type: 'array'; items: Token[]; raw: string }
  | { type: 'dict'; raw: string }
  | { type: 'keyword'; raw: string };

export interface Operation {
  operator: string;
  operands: Token[];
  raw: string;
}

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const OPERAND_KEYWORDS = new Set(['true', 'false', 'null']);

function isRegular(code: number): boolean {
  return !Number.isNaN(code) && !WHITESPACE.has(code) && !DELIMITERS.has(code);
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 === 0 ? clean : `${clean}0`;
  const bytes = new Uint8Array(padded.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(padded.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

class Lexer {
  private position = 0;

  constructor(private readonly source: string) {}

  private code(offset = 0): number {
    return this.source.charCodeAt(this.position + offset);
  }

  private skipWhitespaceAndComments(): void {
    while (this.position < this.source.length) {
      const code = this.code();
      if (WHITESPACE.has(code)) {
        this.position += 1;
      } else if (code === 0x25) {
        while (this.position < this.source.length && this.code() !== 0x0a && this.code() !== 0x0d) {
          this.position += 1;
        }
      } else {
        return;
      }
    }
  }

  private readLiteralString(): Token {
    const start = this.position;
    this.position += 1;
    const bytes: number[] = [];
    let depth = 1;
    while (this.position < this.source.length) {
      const code = this.code();
      this.position += 1;
      if (code === 0x5c) {
        const next = this.code();
        this.position += 1;
        const escapes: Record<number, number> = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c };
        if (escapes[next] !== undefined) {
          bytes.push(escapes[next]);
        } else if (next >= 0x30 && next <= 0x37) {
          let octal = String.fromCharCode(next);
          while (octal.length < 3 && this.code() >= 0x30 && this.code() <= 0x37) {
            octal += this.source[this.position];
            this.position += 1;
          }
          bytes.push(parseInt(octal, 8) & 0xff);
        } else if (next === 0x0d) {
          if (this.code() === 0x0a) this.position += 1;
        } else if (next !== 0x0a) {
          bytes.push(next);
        }
      } else if (code === 0x28) {
        depth += 1;
        bytes.push(code);
      } else if (code === 0x29) {
        depth -= 1;
        if (depth === 0) break;
        bytes.push(code);
      } else {
        bytes.push(code);
      }
    }
    return { type: 'string', bytes: Uint8Array.from(bytes), raw: this.source.slice(start, this.position) };
  }

  private readHexString(): Token {
    const start = this.position;
    const end = this.source.indexOf('>', this.position);
    const stop = end === -1 ? this.source.length : end;
    this.position = stop + 1;
    return { type: 'string', bytes: hexToBytes(this.source.slice(start + 1, stop)), raw: this.source.slice(start, this.position) };
  }

  private readRegular(): string {
    const start = this.position;
    while (this.position < this.source.length && isRegular(this.code())) this.position += 1;
    return this.source.slice(start, this.position);
  }

  readToken(): Token | null {
    this.skipWhitespaceAndComments();
    if (this.position >= this.source.length) return null;
    const code = this.code();
    const start = this.position;

    if (code === 0x28) return this.readLiteralString();
    if (code === 0x3c && this.code(1) === 0x3c) {
      this.position += 2;
      let depth = 1;
      while (this.position < this.source.length && depth > 0) {
        if (this.code() === 0x3c && this.code(1) === 0x3c) {
          depth += 1;
          this.position += 2;
        } else if (this.code() === 0x3e && this.code(1) === 0x3e) {
          depth -= 1;
          this.position += 2;
        } else if (this.code() === 0x28) {
          this.readLiteralString();
        } else {
          this.position += 1;
        }
      }
      return { type: 'dict', raw: this.source.slice(start, this.position) };
    }
    if (code === 0x3c) return this.readHexString();
    if (code === 0x5b) {
      this.position += 1;
      const items: Token[] = [];
      for (;;) {
        this.skipWhitespaceAndComments();
        if (this.position >= this.source.length) break;
        if (this.code() === 0x5d) {
          this.position += 1;
          break;
        }
        const item = this.readToken();
        if (!item) break;
        items.push(item);
      }
      return { type: 'array', items, raw: this.source.slice(start, this.position) };
    }
    if (code === 0x2f) {
      this.position += 1;
      this.readRegular();
      return { type: 'name', raw: this.source.slice(start, this.position) };
    }
    if (!isRegular(code)) {
      this.position += 1;
      return { type: 'keyword', raw: this.source[start] };
    }
    const word = this.readRegular();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      return { type: 'number', value: Number(word), raw: word };
    }
    return { type: 'keyword', raw: word };
  }

  readInlineImageData(): void {
    this.position += 1;
    const pattern = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
    pattern.lastIndex = this.position;
    const match = pattern.exec(this.source);
    this.position = match ? match.index + match[0].length : this.source.length;
  }

  get offset(): number {
    return this.position;
  }
}

export function parseContentStream(bytes: Uint8Array): Operation[] {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const lexer = new Lexer(source);
  const operations: Operation[] = [];
  let operands: Token[] = [];
  let operationStart = 0;

  for (;;) {
    const before = lexer.offset;
    const token = lexer.readToken();
    if (!token) break;
    if (operands.length === 0) operationStart = before;
    if (token.type !== 'keyword' || OPERAND_KEYWORDS.has(token.raw)) {
      operands.push(token);
      continue;
    }
    if (token.raw === 'BI') {
      for (;;) {
        const inner = lexer.readToken();
        if (!inner || (inner.type === 'keyword' && inner.raw === 'ID')) break;
      }
      lexer.readInlineImageData();
    }
    operations.push({
      operator: token.raw,
      operands,
      raw: source.slice(operationStart, lexer.offset).trimStart(),
    });
    operands = [];
  }
  return operations;
}

export function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const fixed = value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '-0' ? '0' : fixed;
}

export function numberToken(value: number): Token {
  return { type: 'number', value, raw: formatNumber(value) };
}

export function bytesToken(bytes: Uint8Array): Token {
  return { type: 'string', bytes, raw: `<${Buffer.from(bytes).toString('hex')}>` };
}

export function arrayToken(items: Token[]): Token {
  return { type: 'array', items, raw: `[${items.map((item) => item.raw).join(' ')}]` };
}

export function nameToken(name: string): Token {
  return { type: 'name', raw: name.startsWith('/') ? name : `/${name}` };
}

export function operation(operator: string, operands: Token[] = []): Operation {
  const parts = [...operands.map((operand) => operand.raw), operator];
  return { operator, operands, raw: parts.join(' ') };
}

export function serializeContentStream(operations: Operation[]): Uint8Array {
  return Buffer.from(operations.map((op) => op.raw).join('\n'), 'latin1');
}
