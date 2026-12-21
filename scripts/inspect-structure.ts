import { readFileSync } from 'node:fs';

import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from '@pdfme/pdf-lib';

const document = await PDFDocument.load(readFileSync(process.argv[2]), { updateMetadata: false });

function describe(resources: PDFDict | undefined, depth: number, seen: Set<PDFRef>): void {
  const xObjects = resources?.lookup(PDFName.of('XObject'));
  const fonts = resources?.lookup(PDFName.of('Font'));
  const pad = '  '.repeat(depth);
  if (fonts instanceof PDFDict) console.log(`${pad}fontes: ${fonts.keys().map((key) => key.decodeText()).join(', ')}`);
  if (!(xObjects instanceof PDFDict)) return;
  for (const [key, value] of xObjects.entries()) {
    const stream = document.context.lookup(value);
    if (!(stream instanceof PDFRawStream)) continue;
    const subtype = stream.dict.lookup(PDFName.of('Subtype'));
    const size = decodePDFRawStream(stream).decode().length;
    console.log(`${pad}${key.decodeText()} ${String(subtype)} ${size} bytes ${String(value)}`);
    if (String(subtype) === '/Form' && value instanceof PDFRef && !seen.has(value)) {
      seen.add(value);
      console.log(`${pad}  dict: ${[...stream.dict.keys()].map((item) => item.decodeText()).join(', ')}`);
      console.log(`${pad}  conteúdo: ${Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1').replace(/\s+/g, ' ').slice(0, 700)}`);
      const inner = stream.dict.lookup(PDFName.of('Resources'));
      describe(inner instanceof PDFDict ? inner : undefined, depth + 1, seen);
    }
  }
}

const page = document.getPage(0);
const content = page.node.Contents();
console.log('conteúdo da página:', content instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(content).decode()).toString('latin1').slice(0, 300) : String(content));
describe(page.node.normalizedEntries().Resources, 0, new Set());
