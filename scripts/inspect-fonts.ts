import { readFileSync } from 'node:fs';

import { PDFDict, PDFDocument, PDFName } from '@pdfme/pdf-lib';

const bytes = readFileSync(process.argv[2]);
const document = await PDFDocument.load(bytes, { updateMetadata: false });
const fonts = document.getPage(0).node.normalizedEntries().Resources.lookup(PDFName.of('Font'));
if (fonts instanceof PDFDict) {
  for (const [key, value] of fonts.entries()) {
    const dict = document.context.lookup(value);
    if (!(dict instanceof PDFDict)) continue;
    const descriptor = dict.lookup(PDFName.of('FontDescriptor'));
    const summary = [...dict.entries()]
      .filter(([name]) => !['Widths', 'CharProcs', 'ToUnicode', 'Resources'].includes(name.decodeText()))
      .map(([name, item]) => `${name.decodeText()}=${String(item).slice(0, 80)}`);
    console.log(key.decodeText(), summary.join(' | '));
    if (descriptor instanceof PDFDict) console.log('   descriptor', String(descriptor.get(PDFName.of('FontName'))));
  }
}
