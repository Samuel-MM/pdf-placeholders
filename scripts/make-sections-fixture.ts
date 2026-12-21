import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { PDFDocument, StandardFonts, rgb } from '@pdfme/pdf-lib';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'test', 'fixtures', 'pdflib-sections.pdf');

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 72;

/** Pages per section. The one-page section is deliberate: its first page is also its last. */
const SECTION_PAGES = [3, 1, 4];

const BODY = [
  'This report is a fixture for the tests of regular expressions and replacement functions.',
  'Every page carries a footer whose total is left open in the template.',
  'The total is filled in with the number of pages of the section the page belongs to.',
];

async function main(): Promise<void> {
  const document = await PDFDocument.create();
  // Fixed dates, so that running the script again gives the same file.
  document.setCreationDate(new Date(0));
  document.setModificationDate(new Date(0));
  const font = await document.embedFont(StandardFonts.Helvetica);
  const color = rgb(0.1, 0.1, 0.1);

  let pageNumber = 0;
  SECTION_PAGES.forEach((pages, section) => {
    for (let pageOfSection = 1; pageOfSection <= pages; pageOfSection += 1) {
      pageNumber += 1;
      const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      let y = PAGE_HEIGHT - MARGIN - 24;

      // The heading appears only on the first page of a section.
      if (pageOfSection === 1) {
        page.drawText(`Section ${section + 1}`, { x: MARGIN, y, size: 24, font, color });
        y -= 40;
      }
      if (pageNumber === 1) {
        page.drawText('Prepared for [Client Name]', { x: MARGIN, y, size: 12, font, color });
        y -= 24;
      }
      const lines = [...BODY];
      // A cross-reference in the body: a search for headings must not take it for one.
      if (pageNumber === 2) lines.push('See Section 3 for details.');
      for (const line of lines) {
        page.drawText(line, { x: MARGIN, y, size: 12, font, color });
        y -= 18;
      }

      const footer = `Page ${pageOfSection} of XX`;
      const width = font.widthOfTextAtSize(footer, 10);
      page.drawText(footer, { x: (PAGE_WIDTH - width) / 2, y: 40, size: 10, font, color });
    }
  });

  writeFileSync(output, await document.save());
}

await main();
