import { describe, expect, it } from 'vitest';

import { parseContentStream, serializeContentStream } from '../src/contentStream.js';

describe('content stream', () => {
  it('keeps operations intact when parsed and written again', () => {
    const source = Buffer.from('q 1 0 0 1 10 20 cm BT /F1 12 Tf (a\\(b\\)) Tj [<0041> -20 (x)] TJ ET Q', 'latin1');
    const operations = parseContentStream(source);
    expect(operations.map((op) => op.operator)).toEqual(['q', 'cm', 'BT', 'Tf', 'Tj', 'TJ', 'ET', 'Q']);
    const again = parseContentStream(serializeContentStream(operations));
    expect(again.map((op) => op.raw)).toEqual(operations.map((op) => op.raw));
  });

  it('skips binary data of inline images', () => {
    const source = Buffer.concat([
      Buffer.from('q BI /W 2 /H 1 /BPC 8 /CS /G ID ', 'latin1'),
      Buffer.from([0x45, 0x49, 0x28, 0xff]),
      Buffer.from(' EI Q BT (ok) Tj ET', 'latin1'),
    ]);
    const operations = parseContentStream(source);
    expect(operations.map((op) => op.operator)).toEqual(['q', 'BI', 'Q', 'BT', 'Tj', 'ET']);
  });
});
