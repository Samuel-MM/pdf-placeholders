import { describe, expect, it } from 'vitest';

import { PdfPlaceholdersError, type PdfWarning, type PlaceholderMatch, PdfTemplate, fillPdf } from '../src/index.js';
import { patternHits, searchRegex } from '../src/search.js';
import { certificateValues, compact, compactTexts, fixture, locate, makePdf, rawPdf, testFonts, widthOf } from './helpers.js';

async function textsOf(pdf: Uint8Array): Promise<string[]> {
  return (await PdfTemplate.load(pdf)).pageTexts();
}

async function optionsError(promise: Promise<unknown>): Promise<PdfPlaceholdersError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PdfPlaceholdersError);
  expect((error as PdfPlaceholdersError).code).toBe('INVALID_OPTIONS');
  return error as PdfPlaceholdersError;
}

function warningsOf(template: PdfTemplate, code: PdfWarning['code']): PdfWarning[] {
  return template.warnings.filter((warning) => warning.code === code);
}

describe('a report with sections and "Page n of XX" footers', () => {
  const bytes = fixture('pdflib-sections.pdf');
  const SECTION_FOOTERS = [
    'Page 1 of 3', 'Page 2 of 3', 'Page 3 of 3',
    'Page 1 of 1',
    'Page 1 of 4', 'Page 2 of 4', 'Page 3 of 4', 'Page 4 of 4',
  ];

  async function footersOf(pdf: Uint8Array): Promise<(string | undefined)[]> {
    return (await textsOf(pdf)).map((text) => text.split('\n').at(-1));
  }

  /** The number of pages of the section a page is in, from the headings that only first pages have. */
  function sectionLengths(template: PdfTemplate): (page: number) => number {
    const starts = template.find(/Section \d+/)
      .filter((found) => found.fontSize >= 20)    // headings, not "See Section 3" in the body
      .map((found) => found.page);
    const pageCount = template.pageTexts().length;
    return (page) => {
      const start = Math.max(...starts.filter((first) => first <= page));
      const end = Math.min(pageCount, ...starts.filter((first) => first > page));
      return end - start;
    };
  }

  it('fills every footer with a fixed value', async () => {
    const { pdf, report } = await fillPdf(bytes, { total: '8' }, { patterns: { total: /(?<=Page \d+ of )XX/ } });
    expect(report.replaced.map((item) => [item.key, item.page])).toEqual(Array.from({ length: 8 }, (_, page) => ['total', page]));
    expect(await footersOf(pdf)).toEqual(['1', '2', '3', '1', '1', '2', '3', '4'].map((n) => `Page ${n} of 8`));
  });

  it('fills each footer with the page count of its section', async () => {
    const template = await PdfTemplate.load(bytes, {
      patterns: { total: /(?<=Page \d+ of )XX/ },   // only "XX" is rewritten
    });
    const sectionLength = sectionLengths(template);
    const calls: PlaceholderMatch[] = [];

    const { pdf, report } = await template.fill({
      'Client Name': 'ACME Ltd',
      total: (match) => {
        calls.push(match);
        return sectionLength(match.page);
      },
    });

    expect(report.replaced.filter((item) => item.key === 'total')).toHaveLength(8);
    expect(report.missingValues).toEqual([]);
    expect(report.unusedValues).toEqual([]);
    expect(await footersOf(pdf)).toEqual(SECTION_FOOTERS);
    expect((await textsOf(pdf))[0]).toContain('Prepared for ACME Ltd');

    expect(calls.map((call) => [call.index, call.count, call.page, call.text])).toEqual(
      Array.from({ length: 8 }, (_, page) => [page, 8, page, 'XX']),
    );
  });

  it('replaces the whole footer from its capture groups', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { footer: /Page (?<n>\d+) of XX/ } });
    const sectionLength = sectionLengths(template);
    const { pdf } = await template.fill({
      footer: ({ captures: [n], groups, page }) => {
        expect(groups).toEqual({ n });
        return `Page ${n} of ${sectionLength(page)}`;
      },
    });
    expect(await footersOf(pdf)).toEqual(SECTION_FOOTERS);
  });

  it('keeps every footer centred when "XX" becomes one digit', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { total: /(?<=Page \d+ of )XX/ } });
    const { pdf, report } = await template.fill({ total: sectionLengths(template)(0) });
    const footers = report.replaced.filter((item) => item.key === 'total');
    expect(footers.map((item) => item.alignment)).toEqual(Array(8).fill('center'));

    const before = template.find(/Page \d+ of XX/);
    const after = (await PdfTemplate.load(pdf)).find(/Page \d+ of 3/);
    expect(after).toHaveLength(8);
    for (const [page, found] of after.entries()) {
      const centreBefore = before[page].x + await widthOf(before[page].text, 10) / 2;
      const centreAfter = found.x + await widthOf(found.text, 10) / 2;
      expect(centreAfter).toBeCloseTo(centreBefore, 2);
      // pdf-lib measured the footer with kerning and drew it without, so it is 0.2 pt off the page centre.
      expect(Math.abs(centreAfter - 595 / 2)).toBeLessThan(0.25);
    }
  });

  it('gives the same footers on a second fill, which reads the PDF again', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { total: /(?<=Page \d+ of )XX/ } });
    const total = ({ page }: PlaceholderMatch) => sectionLengths(template)(page);
    const first = await template.fill({ total });
    const second = await template.fill({ total });
    expect(await footersOf(first.pdf)).toEqual(SECTION_FOOTERS);
    expect(await footersOf(second.pdf)).toEqual(SECTION_FOOTERS);
    expect(second.report).toEqual(first.report);
  });

  it('finds the headings without making them placeholders', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { total: /(?<=Page \d+ of )XX/ } });
    const found = template.find(/Section \d+/);
    expect(found.map((item) => [item.page, item.text, item.fontSize])).toEqual([
      [0, 'Section 1', 24],
      [1, 'Section 3', 12],
      [3, 'Section 2', 24],
      [4, 'Section 3', 24],
    ]);
    expect(found.filter((item) => item.fontSize >= 20).map((item) => item.page)).toEqual([0, 3, 4]);
    expect(template.placeholders().map((item) => item.key)).toEqual(['ClientName', ...Array(8).fill('total')]);

    // Nothing that was only found is touched, also when missing values are removed.
    const { pdf } = await template.fill({ total: '8' }, { onMissing: 'remove' });
    expect((await PdfTemplate.load(pdf)).find(/Section \d+/)).toEqual(found);
  });

  it('trims whitespace from a match, so the text it gives is the text it replaces', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { total: /\s+XX/ } });
    const texts: string[] = [];
    const untouched = await template.fill({ 'Client Name': 'ACME Ltd', total: ({ text }) => (texts.push(text), text) });
    expect(texts).toEqual(Array(8).fill('XX'));
    expect(untouched.report.replaced.map((item) => item.key)).toEqual(['ClientName']);
    expect(untouched.report.missingValues).toEqual([]);
    expect((await PdfTemplate.load(untouched.pdf)).find(/Page \d+ of XX/)).toEqual(template.find(/Page \d+ of XX/));

    const lowered = await template.fill({ total: ({ text }) => text.toLowerCase() });
    // One space before "xx": the space the match started with was not replaced, and not doubled.
    expect(await footersOf(lowered.pdf)).toEqual(['1', '2', '3', '1', '1', '2', '3', '4'].map((n) => `Page ${n} of xx`));
    expect((await PdfTemplate.load(lowered.pdf)).searchText().map((text) => text.split('\n').at(-1))).toEqual(
      ['1', '2', '3', '1', '1', '2', '3', '4'].map((n) => `Page ${n} of xx`),
    );
  });
});

describe('patterns and word gaps', () => {
  it.each([
    ['a space character', '(Hello World) Tj'],
    ['a gap inside one show operation', '[(Hello) -280 (World)] TJ'],
    ['a move between two show operations', '(Hello) Tj 46 0 Td (World) Tj'],
  ])('match across %s', async (_, content) => {
    const bytes = await rawPdf(`BT /F1 18 Tf 40 300 Td ${content} ET`);
    for (const pattern of [/Hello World/, /\bWorld\b/, 'Hello World', 'HelloWorld'.replace('oW', 'o W')]) {
      const template = await PdfTemplate.load(bytes, { patterns: { greeting: pattern } });
      expect(template.placeholders().map((item) => item.label)).toEqual([pattern === 'Hello World' || String(pattern).includes('Hello') ? 'Hello World' : 'World']);
    }
    const { pdf } = await fillPdf(bytes, { greeting: 'Goodbye' }, { patterns: { greeting: 'Hello World' } });
    expect(await compactTexts(pdf)).toEqual(['Goodbye']);
  });

  it('matches a literal string with a gap or none where it has a space, and escapes its special characters', async () => {
    const bytes = await makePdf([{ text: 'ACME Ltda owes R$ 5.00 (net) to ACMELtda, not R$ 5x00', x: 40, y: 300, size: 12 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { company: 'ACME Ltda', amount: '  R$  5.00 (net) ' } });
    expect(template.placeholders().map((item) => [item.key, item.label])).toEqual([
      ['company', 'ACME Ltda'],
      ['amount', 'R$ 5.00 (net)'],
      ['company', 'ACMELtda'],
    ]);
  });

  it('matches a literal string without a space only where the text has no gap', async () => {
    // The last line is letter-spaced. With four letters, their spacing cannot be told from word gaps.
    const bytes = await rawPdf('BT /F1 18 Tf 40 300 Td (ACME Ltda) Tj 0 -30 Td (ACMELtda) Tj 0 -30 Td [(A) -400 (C) -400 (M) -400 (E)] TJ ET');
    const template = await PdfTemplate.load(bytes);
    expect(template.searchText()).toEqual(['ACME Ltda\nACMELtda\nA C M E']);
    const found = (pattern: string) => template.find(pattern).map((item) => item.text);
    expect(found('ACMELtda')).toEqual(['ACMELtda']);
    expect(found('ACME Ltda')).toEqual(['ACME Ltda', 'ACMELtda']);
    expect(found('ACME')).toEqual(['ACME', 'ACME']);
    expect(found('A C M E')).toEqual(['ACME', 'ACME', 'A C M E']);
  });

  it('finds a word whose accent is a glyph of its own, and takes the accent out with it', async () => {
    // The acute accent (octal 264) is drawn back over the "e", and the text goes on where the "e" ended.
    const bytes = await rawPdf('BT /F1 18 Tf 40 300 Td [(Jose) 444 (\\264) -111 ( Silva and Jos\\351 Souza)] TJ ET');
    const template = await PdfTemplate.load(bytes, { patterns: { name: 'José' } });
    expect(template.searchText()).toEqual(['José Silva and José Souza']);
    expect(template.placeholders().map((item) => item.key)).toEqual(['name', 'name']);
    const { pdf } = await template.fill({ name: 'Ana' });
    expect(await textsOf(pdf)).toEqual(['Ana Silva and Ana Souza']);
  });

  it('drops a match that joins two halves of a line drawn right to left, although layout sees one line', async () => {
    // "LEFT" ends 6 pt before "RIGHT" starts, so layout puts both in one line. The search text is in
    // drawing order and has a line break between them, and a match must not have one.
    const bytes = await rawPdf('BT /F1 18 Tf 300 300 Td (RIGHT) Tj -50 0 Td (LEFT) Tj ET');
    const template = await PdfTemplate.load(bytes, { patterns: { both: /RIGHT\s+LEFT/, left: /LEFT/ } });
    expect(template.searchText()).toEqual(['RIGHT\nLEFT']);
    expect(template.placeholders().map((item) => item.key)).toEqual(['left']);
    expect(warningsOf(template, 'MATCH_SPANS_LINES')).toEqual([expect.objectContaining({ key: 'both', page: 0 })]);
  });
});

describe('patterns and wrapped text', () => {
  const paragraph = () => rawPdf('BT /F1 14 Tf 40 300 Td (This agreement is made with John) Tj 0 -18 Td (Smith of Lisbon.) Tj ET');

  it('does not match across a line break with a space', async () => {
    const template = await PdfTemplate.load(await paragraph(), { patterns: { name: /John Smith/ } });
    expect(template.placeholders()).toEqual([]);
    expect(template.warnings).toEqual([]);
  });

  it('drops a match that spans the line break, with a warning that names the key and the count', async () => {
    const template = await PdfTemplate.load(await paragraph(), { patterns: { name: /John\s+Smith/ } });
    expect(template.placeholders()).toEqual([]);
    expect(template.warnings).toEqual([{
      code: 'MATCH_SPANS_LINES',
      message: '1 match of "name" on page 1 spans more than one line and was left out. A match must sit on a single line.',
      page: 0,
      key: 'name',
    }]);
    expect(template.find(/John\s+Smith/)).toEqual([]);
    expect(template.warnings).toHaveLength(1);
  });

  it('takes a match that spans lines out before overlaps are resolved', async () => {
    const template = await PdfTemplate.load(await paragraph(), { patterns: { name: /John\s+Smith/, last: /Smith/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['last']);
    expect(template.warnings.map((warning) => [warning.code, warning.key])).toEqual([['MATCH_SPANS_LINES', 'name']]);
    const { pdf, report } = await template.fill({ last: 'Silva' });
    expect(await textsOf(pdf)).toEqual(['This agreement is made with John\nSilva of Lisbon.']);
    expect(report.warnings).toEqual(template.warnings);
  });
});

describe('an invoice table', () => {
  const ROWS = [
    ['Blue Widget', '12', '$1,250.00', '$15,000.00'],
    ['Red Widget', '3', '$3.50', '$10.50'],
    ['Green Widget', '40', '$0.25', '$10.00'],
  ];
  const RIGHT_EDGES = [0, 300, 400, 520];

  async function invoice(): Promise<Uint8Array> {
    const cells: string[] = [];
    const draw = async (text: string, column: number, y: number) => {
      const x = column === 0 ? 50 : RIGHT_EDGES[column] - await widthOf(text, 12);
      cells.push(`BT /F1 12 Tf ${x} ${y} Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`);
    };
    for (const [row, values] of ROWS.entries()) {
      for (const [column, text] of values.entries()) await draw(text, column, 300 - row * 20);
    }
    await draw('Total', 0, 220);
    await draw('$15,020.50', 3, 220);
    return rawPdf(cells.join('\n'));
  }

  const AMOUNT = /\$([\d,]+)\.(\d{2})/;
  const halved = ({ captures: [whole = '', cents = ''] }: PlaceholderMatch) => `€${(Number(`${whole.replaceAll(',', '')}.${cents}`) / 2).toFixed(2)}`;

  it('shows each cell on a line of its own in the search text', async () => {
    const template = await PdfTemplate.load(await invoice());
    expect(template.searchText()[0].split('\n').slice(0, 5)).toEqual(['Blue Widget', '12', '$1,250.00', '$15,000.00', 'Red Widget']);
  });

  it('fills every amount from a function and keeps the right edges with align end', async () => {
    const template = await PdfTemplate.load(await invoice(), { patterns: { amount: AMOUNT } });
    expect(template.placeholders()).toHaveLength(7);
    const { pdf, report } = await template.fill({ amount: halved }, { align: { amount: 'end' } });

    expect(report.replaced.map((item) => item.alignment)).toEqual(Array(7).fill('end'));
    expect((await textsOf(pdf))[0].split('\n').map(compact)).toEqual([
      'BlueWidget12€625.00€7500.00',
      'RedWidget3€1.75€5.25',
      'GreenWidget40€0.13€5.00',
      'Total€7510.25',
    ]);
    const amounts = await locate(pdf, /€[\d.]+/, 7);
    for (const amount of amounts) {
      const right = amount.x + await widthOf(amount.text, 12);
      expect(Math.min(Math.abs(right - 400), Math.abs(right - 520))).toBeLessThan(0.01);
    }
  });

  it('gives two occurrences for a row with two amounts, and changing one column does not move the other', async () => {
    const bytes = await invoice();
    const template = await PdfTemplate.load(bytes, { patterns: { amount: AMOUNT } });
    const firstRow = template.placeholders().filter((item) => item.y === 300);
    expect(firstRow.map((item) => item.label)).toEqual(['$1,250.00', '$15,000.00']);

    // Only the unit prices, which end at x = 400.
    const { pdf, report } = await template.fill({ amount: (match) => (match.x < 400 ? 'on request' : match.text) });
    expect(report.replaced).toHaveLength(3);
    const totals = (await locate(bytes, AMOUNT, 7)).filter((item) => item.x > 400);
    expect((await locate(pdf, AMOUNT, 4))).toEqual(totals);
  });

  it('cannot join a cell to the next one, and reports the rows where a pattern tried', async () => {
    const bytes = await invoice();
    expect((await PdfTemplate.load(bytes, { patterns: { item: /Widget \d+/ } })).placeholders()).toEqual([]);

    const template = await PdfTemplate.load(bytes, { patterns: { item: /Widget\s+\d+/ } });
    expect(template.placeholders()).toEqual([]);
    expect(template.warnings).toEqual([{
      code: 'MATCH_SPANS_LINES',
      message: '3 matches of "item" on page 1 span more than one line and were left out. A match must sit on a single line.',
      page: 0,
      key: 'item',
    }]);
  });
});

describe('a fill-in-the-blank form', () => {
  it('fills blanks by their index, also a long blank with a short value', async () => {
    const bytes = await makePdf([{ text: 'Name: ______________', x: 40, y: 300, size: 12 }, { text: 'Date: ___/___/______ (dd/mm/yyyy)', x: 40, y: 270, size: 12 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { blank: /_{3,}/ } });
    expect(template.placeholders().map((item) => [item.label.length, item.y])).toEqual([[14, 300], [3, 270], [3, 270], [6, 270]]);

    const { pdf } = await template.fill({ blank: ({ index }) => ['Ana', 18, 12, 2026][index] });
    expect(await textsOf(pdf)).toEqual(['Name: Ana\nDate: 18/12/2026 (dd/mm/yyyy)']);
  });
});

describe('patterns on the existing fixtures', () => {
  it.each(['pdflib-basic.pdf', 'chrome-gradient.pdf', 'inkscape-gradient.pdf', 'libreoffice-gradient.pdf', 'form-xobject.pdf'])(
    'finds and fills the same occurrences in %s with a pattern as with the delimiters',
    async (name) => {
      const bytes = fixture(name);
      const delimited = await PdfTemplate.load(bytes);
      const patterned = await PdfTemplate.load(bytes, { delimiters: false, patterns: { any: /\[[^\]]+\]/ } });
      const where = (template: PdfTemplate) => template.placeholders().map(({ page, x, y, fontName, fontSize }) => ({ page, x, y, fontName, fontSize }));
      expect(where(patterned)).toEqual(where(delimited));
      expect(patterned.warnings).toEqual([]);

      const byKey = Object.fromEntries(Object.entries(certificateValues).map(([key, value]) => [compact(key), value]));
      const expected = await delimited.fill(certificateValues, { fonts: testFonts });
      const actual = await patterned.fill({ any: ({ text }) => byKey[compact(text).slice(1, -1)] }, { fonts: testFonts });
      expect(actual.report.missingValues).toEqual([]);
      expect(actual.report.replaced.map(({ page, font, alignment, scale }) => ({ page, font, alignment, scale })))
        .toEqual(expected.report.replaced.map(({ page, font, alignment, scale }) => ({ page, font, alignment, scale })));
      const filled = await PdfTemplate.load(actual.pdf);
      expect(filled.pageTexts()).toEqual((await PdfTemplate.load(expected.pdf)).pageTexts());
      expect(filled.find(/\S+/g)).toEqual((await PdfTemplate.load(expected.pdf)).find(/\S+/g));
    },
  );

  it('reads past a glyph that has no text in the Inkscape certificate', async () => {
    const template = await PdfTemplate.load(fixture('inkscape-gradient.pdf'));
    expect(template.find(/certificado/i)).toEqual([]);
    expect(template.find(/Cer.ficado/).map((item) => item.text)).toEqual(['Cer\uFFFDficado']);
  });
});

describe('a match that starts or ends inside a ligature', () => {
  const bytes = fixture('chrome-gradient.pdf');

  it('keeps the letters of the glyph that are outside the match', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { start: /Certif/ } });
    const matches = template.placeholders().filter((item) => item.key === 'start');
    expect(matches.map((item) => item.label)).toEqual(['Certif', 'Certif']);

    const texts: string[] = [];
    const { pdf } = await template.fill({ start: ({ text }) => (texts.push(text), 'Qual') }, { fonts: testFonts });
    expect(texts).toEqual(['Certif', 'Certif']);
    // The "fi" glyph was removed whole, and its "i" was written back after the value.
    expect((await textsOf(pdf))[0].split('\n').slice(1, 3)).toEqual(['Qualicado de Conclusão', 'Qualicamos que']);

    const removed = await template.fill({}, { onMissing: 'remove' });
    expect((await textsOf(removed.pdf))[0].split('\n').slice(1, 3)).toEqual(['icado de Conclusão', 'icamos que']);
  });

  it('drops the second of two matches that share the glyph, and doubles no letter', async () => {
    const template = await PdfTemplate.load(bytes, { patterns: { start: /Certif/, rest: /icado/ } });
    expect(warningsOf(template, 'OVERLAPPING_MATCH')).toEqual([{
      code: 'OVERLAPPING_MATCH',
      message: '1 match of "rest" on page 1 shares text with a match of "start", which comes first, and was left out.',
      page: 0,
      key: 'rest',
    }]);
    expect(template.placeholders().filter((item) => item.key === 'rest')).toEqual([]);

    const { pdf, report } = await template.fill({ start: 'Qual', rest: 'never written' }, { fonts: testFonts });
    expect((await textsOf(pdf))[0].split('\n')[1]).toBe('Qualicado de Conclusão');
    expect(report.unusedValues).toEqual(['rest']);
  });

  it('applies the same rule to the matches of one pattern, in find() without a warning', async () => {
    const plain = await PdfTemplate.load(bytes);
    const found = plain.find(/Certif|icado/);
    expect(found.map((item) => item.text)).toEqual(['Certif', 'Certif']);
    expect(plain.warnings).toEqual([]);

    const template = await PdfTemplate.load(bytes, { patterns: { both: /Certif|icado/ } });
    const matches = template.placeholders().filter((item) => item.key === 'both');
    expect(matches.map(({ label, x, y }) => ({ text: label, x, y }))).toEqual(found.map(({ text, x, y }) => ({ text, x, y })));
    expect(template.warnings).toEqual([expect.objectContaining({
      code: 'OVERLAPPING_MATCH',
      key: 'both',
      message: '1 match of "both" on page 1 shares text with another match of "both", which comes first, and was left out.',
    })]);
  });
});

describe('mixed font sizes on one line', () => {
  it('drops a match that layout would split, and fills one that it would not', async () => {
    // A 10 pt "a", then 20 pt text with a gap of 19.66 pt before "WORDS". The search text has one
    // line. From the 10 pt "a" the gap is over 1.5 font sizes, so layout ends the line there.
    const x = 40 + await widthOf('a ', 10) + await widthOf('BIG', 20) + 19.66;
    const bytes = await rawPdf(`BT /F1 10 Tf 40 300 Td (a ) Tj /F1 20 Tf (BIG) Tj ET BT /F1 20 Tf ${x} 300 Td (WORDS) Tj ET`);
    const template = await PdfTemplate.load(bytes, { patterns: { all: /a BIG WORDS/, big: /BIG WORDS/ } });

    expect(template.searchText()).toEqual(['a BIG WORDS']);
    expect(template.placeholders().map((item) => [item.key, item.label])).toEqual([['big', 'BIG WORDS']]);
    expect(template.warnings.map((warning) => [warning.code, warning.key])).toEqual([['MATCH_SPANS_LINES', 'all']]);
    expect(template.find(/a BIG WORDS/)).toEqual([]);
    expect(template.find(/BIG WORDS/)).toHaveLength(1);

    const { pdf } = await template.fill({ big: 'small' });
    expect(await textsOf(pdf)).toEqual(['a small']);
  });
});

describe('characters that take two UTF-16 code units', () => {
  const page = (text: string) => rawPdf(`BT /E 18 Tf 40 300 Td ${text} ET`, { emojiFont: 'E' });

  it('widens a match to the whole character, in the code the patterns and find() share', () => {
    const hits = (regex: RegExp) => patternHits('a😀b', searchRegex(regex)).map(({ start, end }) => 'a😀b'.slice(start, end));
    // Without the u flag, "." matches half of the emoji. The duplicate is dropped later, by the overlap rule.
    expect(hits(/./)).toEqual(['a', '😀', '😀', 'b']);
    expect(hits(/../)).toEqual(['a😀', '😀b']);
    expect(hits(/./u)).toEqual(['a', '😀', 'b']);
    for (const regex of [/./, /../, /.{3}/, /[^a]/, /\W/]) {
      for (const text of hits(regex)) expect(text).not.toMatch(/\p{Surrogate}/u);   // no half of a pair
    }
  });

  it('matches an emoji once, with no warning for the duplicate', async () => {
    const template = await PdfTemplate.load(await page('(a\\001b) Tj'), { delimiters: false, patterns: { char: /./g } });
    expect(template.searchText()).toEqual(['a😀b']);
    expect(template.placeholders().map((item) => item.label)).toEqual(['a', '😀', 'b']);
    expect(template.warnings).toEqual([]);
    expect(template.find(/./g).map((item) => item.text)).toEqual(['a', '😀', 'b']);

    const { pdf } = await template.fill({ char: ({ text }) => (text === '😀' ? '-' : text) });
    expect(await textsOf(pdf)).toEqual(['a-b']);
  });

  it('keeps characters whole but still scans by code unit, unlike the u flag', async () => {
    const bytes = await page('(a\\001bcd) Tj');
    const labels = async (regex: RegExp) => (await PdfTemplate.load(bytes, { delimiters: false, patterns: { pair: regex } })).placeholders().map((item) => item.label);
    expect(await labels(/../g)).toEqual(['a😀', 'cd']);
    expect(await labels(/../gu)).toEqual(['a😀', 'bc']);
  });

  it('drops the duplicate after the line checks, so the other match survives', async () => {
    // "A", and the emoji on the next line. The first alternative matches "A", the line break and half
    // of the emoji; widened, it spans two lines and is dropped. The second match is the emoji itself.
    const bytes = await page('(A) Tj 0 -24 Td (\\001) Tj');
    const template = await PdfTemplate.load(bytes, { delimiters: false, patterns: { any: /A\s+.|./g } });
    expect(template.searchText()).toEqual(['A\n😀']);
    expect(template.placeholders().map((item) => item.label)).toEqual(['😀']);
    expect(template.warnings.map((warning) => [warning.code, warning.key])).toEqual([['MATCH_SPANS_LINES', 'any']]);
    expect(template.find(/A\s+.|./g).map((item) => item.text)).toEqual(['😀']);
  });
});

describe('overlaps', () => {
  it('compares matches by glyph, not by their offsets in two different texts', async () => {
    // "[k]" is at characters 5 to 7 of the text without spaces, and character 6 of the search text is "d".
    const bytes = await makePdf([{ text: 'a b c d e [k]', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { letter: /d/ } });
    expect(template.warnings).toEqual([]);
    const { pdf } = await template.fill({ letter: 'D', k: 'K' });
    expect(await textsOf(pdf)).toEqual(['a b c D e K']);
  });

  it('keeps the match that starts first, and reports the dropped one under its key', async () => {
    const bytes = await makePdf([{ text: 'Dear [name] and friends', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { greeting: /Dear \[na/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['greeting']);
    expect(template.warnings).toEqual([{
      code: 'OVERLAPPING_MATCH',
      message: '1 occurrence of the placeholder [name] on page 1 shares text with a match of "greeting", which comes first, and was left out.',
      page: 0,
      key: 'name',
    }]);
    const { pdf, report } = await template.fill({ greeting: 'Hi ', name: 'Ana' });
    expect(await textsOf(pdf)).toEqual(['Hi me] and friends']);
    expect(report.unusedValues).toEqual(['name']);
  });

  it('prefers the delimiters, then the patterns in the order given, among matches that start together', async () => {
    const bytes = await makePdf([{ text: '[name] and more', x: 40, y: 300 }, { text: 'Invoice 2026', x: 40, y: 200 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { wide: /\[name\] and/, word: /Invoice/, line: /Invoice \d+/ } });
    expect(template.placeholders().map((item) => [item.key, item.label])).toEqual([['name', '[name]'], ['word', 'Invoice']]);
    expect(template.warnings.map((warning) => [warning.code, warning.key])).toEqual([
      ['OVERLAPPING_MATCH', 'wide'],
      ['OVERLAPPING_MATCH', 'line'],
    ]);
  });

  it('gives one warning for each pair of keys on a page, with the number of matches dropped', async () => {
    const bytes = await makePdf([{ text: 'From 01/02/2026 to 03/04/2026, see [note 1 2 3]', x: 40, y: 300, size: 12 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { date: /\d{2}\/\d{2}\/\d{4}/, number: /\d+/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['date', 'date', 'note123']);
    expect(template.warnings).toEqual([
      {
        code: 'OVERLAPPING_MATCH',
        message: '6 matches of "number" on page 1 share text with a match of "date", which comes first, and were left out.',
        page: 0,
        key: 'number',
      },
      {
        code: 'OVERLAPPING_MATCH',
        message: '3 matches of "number" on page 1 share text with the placeholder [note 1 2 3], which comes first, and were left out.',
        page: 0,
        key: 'number',
      },
    ]);
  });

  it('names each delimited placeholder that a pattern match takes', async () => {
    // Every delimited placeholder comes from the same matcher, so the two must not be counted as one.
    const bytes = await makePdf([{ text: 'Ref[a] and Ref[b]', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { ref: /Ref\S+/ } });
    expect(template.placeholders().map((item) => item.label)).toEqual(['Ref[a]', 'Ref[b]']);
    expect(template.warnings).toEqual(['a', 'b'].map((key) => ({
      code: 'OVERLAPPING_MATCH',
      message: `1 occurrence of the placeholder [${key}] on page 1 shares text with a match of "ref", which comes first, and was left out.`,
      page: 0,
      key,
    })));
  });

  it('says that a placeholder comes first when a pattern of the same name loses to it', async () => {
    const bytes = await makePdf([{ text: 'Sum [total] here', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { total: /total/ } });
    expect(template.placeholders().map((item) => item.label)).toEqual(['[total]']);
    expect(template.warnings.map((warning) => warning.message)).toEqual([
      '1 match of "total" on page 1 shares text with the placeholder [total], which comes first, and was left out.',
    ]);
  });

  it('does not look for a dropped match again in the text that is left', async () => {
    const bytes = await makePdf([{ text: 'abcdef', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { first: /abc/, second: /bcde?/, third: /def/ } });
    // "second" loses to "first". Its match "bcde" also covered the "d" that "third" starts at, but a
    // dropped match takes nothing with it.
    expect(template.placeholders().map((item) => item.label)).toEqual(['abc', 'def']);
  });
});

describe('pattern names and keys', () => {
  it('normalises a pattern name like a key', async () => {
    const bytes = await makePdf([{ text: 'Due 01/02/2026', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { 'due date': /\d{2}\/\d{2}\/\d{4}/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['duedate']);
    const { pdf, report } = await template.fill({ ' due  date ': 'tomorrow' }, { align: { 'due date': 'end' } });
    expect(await textsOf(pdf)).toEqual(['Due tomorrow']);
    expect(report.replaced.map((item) => [item.key, item.alignment])).toEqual([['duedate', 'end']]);
  });

  it('shares a key and its value between a pattern and a delimited placeholder of the same name', async () => {
    const bytes = await makePdf([{ text: '[date] or 01/02/2026', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { date: /\d{2}\/\d{2}\/\d{4}/ } });
    const calls: string[] = [];
    const { pdf } = await template.fill({ date: ({ index, count, text }) => (calls.push(`${index}/${count} ${text}`), 'today') });
    expect(calls).toEqual(['0/2 [date]', '1/2 01/02/2026']);
    expect(await textsOf(pdf)).toEqual(['today or today']);
  });

  it('looks for patterns only when the delimiters are turned off', async () => {
    const bytes = await makePdf([{ text: '[name] owes 100', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { delimiters: false, patterns: { amount: /\d+/ } });
    expect(template.placeholders().map((item) => item.key)).toEqual(['amount']);
    const { pdf, report } = await template.fill({ amount: 250, '[name]': 'Ana' });
    expect(await textsOf(pdf)).toEqual(['[name] owes 250']);
    expect(report.unusedValues).toEqual(['[name]']);
  });

  it('rejects invalid patterns', async () => {
    const bytes = await makePdf([{ text: '[a] 123', x: 40, y: 300 }]);
    const load = (options: object) => PdfTemplate.load(bytes, options as never);
    await optionsError(load({ patterns: { empty: '' } }));
    await optionsError(load({ patterns: { blank: '   ' } }));
    await optionsError(load({ patterns: { number: 5 } }));
    await optionsError(load({ patterns: { nothing: null } }));
    await optionsError(load({ patterns: [/a/] }));
    // These are objects without entries to list. Their patterns would be ignored without a word.
    await optionsError(load({ patterns: new Map([['number', /\d+/]]) }));
    await optionsError(load({ patterns: new Set([/\d+/]) }));
    await optionsError(load({ patterns: /\d+/ }));
    await optionsError(load({ patterns: 'number' }));
    await optionsError(load({ patterns: { ' ': /a/ } }));
    await optionsError(load({ delimiters: false }));
    await optionsError(load({ delimiters: false, patterns: {} }));

    const same = await optionsError(load({ patterns: { 'my date': /a/, mydate: /b/ } }));
    expect(same.message).toContain('"my date"');
    expect(same.message).toContain('"mydate"');
    // JavaScript lists keys made of digits first, so their order in the code would not count.
    expect((await optionsError(load({ patterns: { word: /a/, 2026: /b/ } }))).message).toContain('"2026"');
    await optionsError(load({ patterns: { ' 0 7 ': /b/ } }));
  });

  it('accepts patterns in an object without a prototype', async () => {
    const patterns = Object.assign(Object.create(null) as Record<string, RegExp>, { number: /\d+/ });
    const template = await PdfTemplate.load(await makePdf([{ text: '[a] 123', x: 40, y: 300 }]), { patterns });
    expect(template.placeholders().map((item) => item.key)).toEqual(['a', 'number']);
  });

  it('still fills a delimited placeholder whose key is made of digits', async () => {
    const { pdf } = await fillPdf(await makePdf([{ text: 'Year [2026]', x: 40, y: 300 }]), { 2026: 'now' });
    expect(await textsOf(pdf)).toEqual(['Year now']);
  });
});

describe('the regex of a pattern', () => {
  const letters = () => makePdf([{ text: 'aaaa xx b', x: 40, y: 300 }]);
  const labelsWith = async (pattern: RegExp) => (await PdfTemplate.load(await letters(), { patterns: { found: pattern } })).placeholders().map((item) => item.label);

  it('finds every match with or without the g flag, and with the y flag', async () => {
    expect(await labelsWith(/a/)).toEqual(['a', 'a', 'a', 'a']);
    expect(await labelsWith(/a/g)).toEqual(['a', 'a', 'a', 'a']);
    expect(await labelsWith(/b/y)).toEqual(['b']);
    expect(await labelsWith(/A+/i)).toEqual(['aaaa']);
  });

  it('skips empty matches', async () => {
    expect(await labelsWith(/x*/)).toEqual(['xx']);
    expect(await labelsWith(/(?=a)/)).toEqual([]);
    expect(await labelsWith(/\s*/)).toEqual([]);
  });

  it('ignores a lastIndex that the caller left set', async () => {
    const used = /a/g;
    used.lastIndex = 2;
    expect(await labelsWith(used)).toEqual(['a', 'a', 'a', 'a']);
    expect(used.lastIndex).toBe(2);
  });

  it('keeps the patterns it was loaded with, whatever happens to the object afterwards', async () => {
    const regex = /a/g;
    const patterns: Record<string, RegExp> = { found: regex };
    const template = await PdfTemplate.load(await letters(), { patterns });
    const first = await template.fill({ found: 'A', late: 'B' });

    patterns.late = /b/;
    regex.lastIndex = 3;
    regex.compile('x');
    const second = await template.fill({ found: 'A', late: 'B' });
    expect(await textsOf(second.pdf)).toEqual(['AAAA xx b']);
    expect(await textsOf(second.pdf)).toEqual(await textsOf(first.pdf));
    expect(second.report).toEqual(first.report);
    expect(second.report.unusedValues).toEqual(['late']);
  });

  it('cannot remove whitespace at its own ends', async () => {
    const template = await PdfTemplate.load(await letters(), { patterns: { found: /xx\s*/ } });
    expect(template.placeholders().map((item) => item.label)).toEqual(['xx']);
    const { pdf } = await template.fill({ found: '' });
    expect((await PdfTemplate.load(pdf)).searchText()).toEqual(['aaaa b']);
    expect(await textsOf(pdf)).toEqual(['aaaa  b']);
  });
});

describe('find', () => {
  it('returns matches in reading order with their position and font', async () => {
    const bytes = await rawPdf('BT /F1 12 Tf 40 100 Td (Note 2) Tj ET BT /F1 18 Tf 40 300 Td (Note 1) Tj ET');
    const template = await PdfTemplate.load(bytes);
    expect(template.find(/Note (?<n>\d)/)).toEqual([
      { text: 'Note 1', captures: ['1'], groups: { n: '1' }, page: 0, x: 40, y: 300, fontName: 'Helvetica', fontSize: 18 },
      { text: 'Note 2', captures: ['2'], groups: { n: '2' }, page: 0, x: 40, y: 100, fontName: 'Helvetica', fontSize: 12 },
    ]);
    expect(template.find('note  1')).toEqual([]);
    expect(template.find('Note  1').map((item) => item.text)).toEqual(['Note 1']);
  });

  it('is a pure query: it records nothing and is not compared with the placeholders', async () => {
    const bytes = await makePdf([{ text: 'Dear [name] and friends', x: 40, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { friends: /friends/ } });
    const before = [template.placeholders(), template.warnings];
    expect(template.find(/\[name\] and friends/).map((item) => item.text)).toEqual(['[name] and friends']);
    expect(template.find(/nothing like this/)).toEqual([]);
    expect([template.placeholders(), template.warnings]).toEqual(before);
  });

  it('still answers after the template has been filled', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: 'Dear [name]', x: 40, y: 300 }]));
    const before = template.find('Dear');
    await template.fill({ name: 'Ana' });
    await template.fill({ name: 'Bruno' });
    expect(template.find('Dear')).toEqual(before);
    expect(template.searchText()).toEqual(['Dear [name]']);
  });

  it('rejects a pattern that is neither a regular expression nor text', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: 'Dear [name]', x: 40, y: 300 }]));
    for (const pattern of [5, null, undefined, '', '  ', {}]) {
      expect(() => template.find(pattern as never)).toThrowError(expect.objectContaining({ code: 'INVALID_OPTIONS' }));
    }
  });
});
