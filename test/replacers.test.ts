import { describe, expect, it, vi } from 'vitest';

import { TemplateDocument } from '../src/document.js';
import { type MissingValueBehavior, PdfPlaceholdersError, type PlaceholderMatch, PdfTemplate, fillPdf } from '../src/index.js';
import { compactTexts, fixture, locate, makePdf, rawPdf, widthOf } from './helpers.js';

async function textsOf(pdf: Uint8Array): Promise<string[]> {
  return (await PdfTemplate.load(pdf)).pageTexts();
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => {
    throw new Error('Expected the call to fail');
  }, (reason: unknown) => reason);
}

const BEHAVIORS: MissingValueBehavior[] = ['keep', 'remove', 'throw'];

describe('function values', () => {
  it('calls the function once per occurrence, with the details of that occurrence', async () => {
    const bytes = await makePdf([{ text: 'From [d] to [d] inclusive', x: 50, y: 300 }, { text: 'Signed on [d]', x: 50, y: 200, size: 12 }]);
    const template = await PdfTemplate.load(bytes);
    const calls: PlaceholderMatch[] = [];
    const { pdf, report } = await template.fill({
      d: (match) => {
        calls.push(match);
        return ['1 January 2026', 2, 'day three'][match.index];
      },
    });

    expect(await textsOf(pdf)).toEqual(['From 1 January 2026 to 2 inclusive\nSigned on day three']);
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => [call.key, call.index, call.count, call.text, call.page])).toEqual([
      ['d', 0, 3, '[d]', 0],
      ['d', 1, 3, '[d]', 0],
      ['d', 2, 3, '[d]', 0],
    ]);
    expect(calls[0]).toMatchObject({ captures: [], groups: {}, fontName: 'Helvetica', fontSize: 18, y: 300 });
    expect(calls[0].x).toBeCloseTo(50 + await widthOf('From ', 18), 2);
    expect(calls[2]).toMatchObject({ fontSize: 12, y: 200 });
    expect(report.replaced.map((item) => [item.key, item.index, item.text, item.page])).toEqual([
      ['d', 0, '[d]', 0],
      ['d', 1, '[d]', 0],
      ['d', 2, '[d]', 0],
    ]);
    expect(report.missingValues).toEqual([]);
    expect(report.unusedValues).toEqual([]);
  });

  it('gives the same result on a later fill, which reads the PDF again', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '[n] and [n] and [n]', x: 50, y: 300 }]));
    const numbered = { n: ({ index, count }: PlaceholderMatch) => `${index + 1}/${count}` };
    const first = await template.fill(numbered);
    const second = await template.fill(numbered);
    expect(await textsOf(first.pdf)).toEqual(['1/3 and 2/3 and 3/3']);
    expect(await textsOf(second.pdf)).toEqual(['1/3 and 2/3 and 3/3']);
    expect(second.report).toEqual(first.report);
  });

  it('awaits an async function before it calls the next one', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '[a] [b] [a] [b]', x: 50, y: 300 }]));
    let running = 0;
    const order: string[] = [];
    const slow = async ({ key, index }: PlaceholderMatch) => {
      running += 1;
      expect(running).toBe(1);
      // The first calls wait longest, so calls made in parallel would finish in another order.
      await new Promise((resolve) => setTimeout(resolve, 12 - index * 6));
      order.push(`${key}${index}`);
      running -= 1;
      return `${key}${index}`;
    };
    const { pdf } = await template.fill({ a: slow }, { replace: slow });
    expect(order).toEqual(['a0', 'b0', 'a1', 'b1']);
    expect(await textsOf(pdf)).toEqual(['a0 b0 a1 b1']);
  });

  it('keeps the values of fills that run at the same time apart', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '[name] and [name]', x: 50, y: 300 }]));
    const names = Array.from({ length: 8 }, (_, index) => `Person${index}`);
    const results = await Promise.all(names.map((name, position) => template.fill({
      name: async ({ index }) => {
        await new Promise((resolve) => setTimeout(resolve, (8 - position) * 2));
        return `${name}-${index}`;
      },
    })));
    const texts = await Promise.all(results.map((result) => textsOf(result.pdf)));
    expect(texts).toEqual(names.map((name) => [`${name}-0 and ${name}-1`]));
  });

  it('passes on an error thrown by the function as it is', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 300 }]);
    const failure = new RangeError('no such student');
    expect(await rejection(fillPdf(bytes, { a: () => { throw failure; } }))).toBe(failure);
    expect(await rejection(fillPdf(bytes, {}, { replace: async () => { throw failure; } }))).toBe(failure);
  });

  it('rejects a result that is neither text nor a number', async () => {
    const bytes = await makePdf([{ text: '[a]', x: 50, y: 300 }]);
    for (const result of [{ value: 'x' }, ['x'], true, () => 'x']) {
      const error = await rejection(fillPdf(bytes, { a: (() => result) as never }));
      expect(error).toBeInstanceOf(PdfPlaceholdersError);
      expect((error as PdfPlaceholdersError).code).toBe('INVALID_OPTIONS');
      expect((error as PdfPlaceholdersError).message).toContain('"a"');
    }
  });

  it('never calls a function whose key matches nothing, and lists the key as unused', async () => {
    let called = false;
    const { report } = await fillPdf(await makePdf([{ text: '[a]', x: 50, y: 300 }]), {
      a: 'One',
      typo: () => {
        called = true;
        return 'x';
      },
    });
    expect(called).toBe(false);
    expect(report.unusedValues).toEqual(['typo']);
  });

  it('does not let a function change the occurrence it was given', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '[a] [a]', x: 50, y: 300 }]));
    const seen: string[] = [];
    const meddle = (match: PlaceholderMatch) => {
      seen.push(match.text);
      match.text = 'changed';
      match.captures.push('extra');
      return 'x';
    };
    await template.fill({ a: meddle });
    await template.fill({ a: meddle });
    expect(seen).toEqual(['[a]', '[a]', '[a]', '[a]']);
  });

  it('still writes plain values of any type with String(), and never the source of a function', async () => {
    const bytes = await makePdf([{ text: '[paid] on [date] by [who]', x: 50, y: 300 }]);
    const date = new Date(Date.UTC(2026, 0, 2, 12));
    const { pdf } = await fillPdf(bytes, { paid: true, date, who: () => 'Ana' } as never);
    expect(await textsOf(pdf)).toEqual([`true on ${String(date)} by Ana`]);
  });
});

describe('reading order', () => {
  // The stream draws the footer first, then the right column, then the left.
  const outOfOrder = () => rawPdf([
    'BT /F1 12 Tf 250 40 Td (Page [n]) Tj ET',
    'BT /F1 12 Tf 320 300 Td (Right [k]) Tj ET',
    'BT /F1 12 Tf 40 300 Td (Left [k]) Tj ET',
    'BT /F1 12 Tf 40 200 Td (Below [k]) Tj ET',
  ].join(' '));

  it('lists placeholders, calls functions and reports replacements in reading order', async () => {
    const template = await PdfTemplate.load(await outOfOrder());
    expect(template.searchText()).toEqual(['Page [n]\nRight [k]\nLeft [k]\nBelow [k]']);
    expect(template.placeholders().map((item) => [item.key, item.x < 300 ? 'left' : 'right', item.y])).toEqual([
      ['k', 'left', 300],
      ['k', 'right', 300],
      ['k', 'left', 200],
      ['n', 'left', 40],
    ]);

    const calls: string[] = [];
    const { pdf, report } = await template.fill({}, {
      replace: ({ key, index, count }) => {
        calls.push(`${key}${index}/${count}`);
        return `${key}${index}`;
      },
    });
    expect(calls).toEqual(['k0/3', 'k1/3', 'k2/3', 'n0/1']);
    expect(report.replaced.map((item) => `${item.key}${item.index}`)).toEqual(['k0', 'k1', 'k2', 'n0']);
    expect(await textsOf(pdf)).toEqual(['Left k0Right k1\nBelow k2\nPage n0']);
  });

  it('still lays a line out from the match that is drawn first', async () => {
    // One line, centred on the page. Its right part is page text and is drawn first; its left part
    // is a text box, drawn second, that starts at the left edge of the box. Layout takes the text
    // box of the first match of a line, so in drawing order the line is centred on the page, and
    // from the left part it would be aligned to the start of the box.
    const left = '[l] and ';
    const right = 'then [r]';
    const leftWidth = await widthOf(left, 12);
    const start = 300 - (leftWidth + await widthOf(right, 12)) / 2;
    const bytes = await rawPdf(`BT /F1 12 Tf ${start + leftWidth} 110 Td (${right}) Tj ET q 1 0 0 1 ${start} 100 cm /X Do Q`, {
      forms: { X: { content: `BT /F1 12 Tf 0 10 Td (${left}) Tj ET`, bbox: [0, 0, 150, 30] } },
    });
    const template = await PdfTemplate.load(bytes);
    expect(template.placeholders().map((item) => item.key)).toEqual(['l', 'r']);

    const { pdf, report } = await template.fill({ l: 'LLLLLLLL', r: 'R' });
    expect(report.replaced.map((item) => [item.key, item.alignment])).toEqual([['l', 'center'], ['r', 'center']]);
    const [first] = await locate(pdf, 'LLLLLLLL');
    const [last] = await locate(pdf, /R$/m);
    expect((first.x + last.x + await widthOf('R', 12)) / 2).toBeCloseTo(300, 2);
  });
});

describe('the text of an occurrence', () => {
  it('reads as in searchText, with the spaces a reader sees', async () => {
    const labels: Record<string, string[]> = {};
    const texts: Record<string, string[]> = {};
    for (const name of ['pdflib-basic.pdf', 'chrome-gradient.pdf', 'inkscape-gradient.pdf', 'libreoffice-gradient.pdf', 'form-xobject.pdf']) {
      const template = await PdfTemplate.load(fixture(name));
      labels[name] = template.placeholders().map((item) => item.label);
      const seen: string[] = [];
      await template.fill({}, {
        replace: ({ text }) => {
          seen.push(text);
          return text;
        },
      });
      texts[name] = seen;
    }
    expect(Object.values(texts).flat()).toHaveLength(19);
    // The Inkscape file has no space character in its last placeholder, only gaps.
    expect(labels['inkscape-gradient.pdf'].at(-1)).toBe('[CódigodeVerificação]');
    expect(texts['inkscape-gradient.pdf'].at(-1)).toBe('[Código de Verificação]');
    labels['inkscape-gradient.pdf'][3] = '[Código de Verificação]';
    expect(texts).toEqual(labels);
  });

  it('has a line break where a placeholder spans lines', async () => {
    const bytes = await rawPdf('BT /F1 18 Tf 40 300 Td (Dear [first) Tj 0 -24 Td (last] and more text) Tj ET');
    const template = await PdfTemplate.load(bytes);
    expect(template.placeholders()).toHaveLength(1);
    // The label has a space only where the PDF has a space character, and here it has a line break.
    expect(template.placeholders()[0]).toMatchObject({ key: 'firstlast', label: '[firstlast]', y: 300 });
    const seen: string[] = [];
    const { report } = await template.fill({ 'first last': ({ text }) => (seen.push(text), 'Ana') });
    expect(seen).toEqual(['[first\nlast]']);
    expect(report.replaced.map((item) => item.text)).toEqual(['[first\nlast]']);
  });

  it('cannot be written back with its line break, and the error says why', async () => {
    const bytes = await rawPdf('BT /F1 18 Tf 40 300 Td (Dear [first) Tj 0 -24 Td (last] and more text) Tj ET');
    const template = await PdfTemplate.load(bytes);
    const error = await rejection(template.fill({ 'first last': ({ text }) => text.toUpperCase() }));
    expect(error).toMatchObject({ code: 'MISSING_GLYPHS' });
    expect((error as Error).message).toContain('it has a line break, and a value is written on one line');
    expect((error as Error).message).not.toContain('font');

    const { pdf } = await template.fill({ 'first last': ({ text }) => text.replace(/\s+/g, ' ').toUpperCase() });
    expect(await compactTexts(pdf)).toEqual(['Dear[FIRSTLAST]andmoretext']);
    // A character that no font has is still reported as one.
    expect((await rejection(template.fill({ 'first last': '王小明' })) as Error).message).toContain('none of the available fonts');
  });
});

describe('missing and untouched occurrences', () => {
  const twoKeys = () => makePdf([{ text: '[a] and [b]', x: 50, y: 300 }]);

  it('keeps the document read at load for the next fill when a value is missing', async () => {
    const template = await PdfTemplate.load(await twoKeys());
    const open = vi.spyOn(TemplateDocument, 'open');
    try {
      const error = await rejection(template.fill({ a: 'One' }, { onMissing: 'throw' }));
      expect(error).toMatchObject({ code: 'MISSING_VALUE' });
      // The first fill that goes through uses what load read. Only the one after reads the PDF again.
      const { pdf } = await template.fill({ a: 'One', b: 'Two' });
      expect(open).not.toHaveBeenCalled();
      await template.fill({ a: 'One', b: 'Two' });
      expect(open).toHaveBeenCalledTimes(1);
      expect(await textsOf(pdf)).toEqual(['One and Two']);
    } finally {
      open.mockRestore();
    }
  });

  it('reports an occurrence without a value as on 0.2.0', async () => {
    const kept = await fillPdf(await twoKeys(), { a: 'One' });
    expect(kept.report.replaced.map((item) => item.key)).toEqual(['a']);
    expect(kept.report.missingValues).toEqual(['b']);

    const removed = await fillPdf(await twoKeys(), { a: 'One' }, { onMissing: 'remove' });
    expect(removed.report.replaced.map((item) => item.key)).toEqual(['a', 'b']);
    expect(removed.report.missingValues).toEqual([]);
    expect(await textsOf(removed.pdf)).toEqual(['One and ']);
  });

  it('treats null or undefined from a function as missing, for that occurrence alone', async () => {
    const bytes = await makePdf([{ text: '[d] then [d] then [d]', x: 50, y: 300 }]);
    const onlySecond = { d: ({ index }: PlaceholderMatch) => (index === 1 ? 'two' : index === 0 ? null : undefined) };

    const kept = await fillPdf(bytes, onlySecond);
    expect(await textsOf(kept.pdf)).toEqual(['[d] then two then [d]']);
    expect(kept.report.replaced.map((item) => item.index)).toEqual([1]);
    expect(kept.report.missingValues).toEqual(['d']);

    const removed = await fillPdf(bytes, onlySecond, { onMissing: 'remove' });
    expect(await textsOf(removed.pdf)).toEqual([' then two then ']);
    expect(removed.report.replaced.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(removed.report.missingValues).toEqual([]);

    const error = await rejection(fillPdf(bytes, onlySecond, { onMissing: 'throw' }));
    expect(error).toBeInstanceOf(PdfPlaceholdersError);
    expect((error as PdfPlaceholdersError).code).toBe('MISSING_VALUE');
  });

  it('names every missing occurrence in the error: its text, key and page', async () => {
    const bytes = await rawPdf(['BT /F1 12 Tf 40 300 Td ([Student Name] on 01/02/2026) Tj ET', 'BT /F1 12 Tf 40 300 Td ([Student Name]) Tj ET']);
    const error = await rejection(fillPdf(bytes, {}, { onMissing: 'throw', patterns: { date: /\d\d\/\d\d\/\d{4}/ } }));
    expect((error as PdfPlaceholdersError).message).toBe(
      'No value was given for [Student Name] (key "StudentName", page 1), 01/02/2026 (key "date", page 1), [Student Name] (key "StudentName", page 2).',
    );
  });

  it.each(BEHAVIORS)('leaves an occurrence untouched when its function returns its text, with onMissing %s', async (onMissing) => {
    const template = await twoKeys();
    const [before] = await locate(template, '[b]');
    const { pdf, report } = await fillPdf(template, { a: 'One more', b: ({ text }) => text }, { onMissing });

    expect(await textsOf(pdf)).toEqual(['One more and [b]']);
    expect(report.replaced.map((item) => item.key)).toEqual(['a']);
    expect(report.missingValues).toEqual([]);
    expect(report.unusedValues).toEqual([]);
    // It is not written again, but it still moves with its line.
    const [after] = await locate(pdf, '[b]');
    expect(after.x - before.x).toBeCloseTo(await widthOf('One more', 18) - await widthOf('[a]', 18), 2);
  });

  it('writes a plain value that equals the text, as on 0.2.0', async () => {
    const { pdf, report } = await fillPdf(await twoKeys(), { a: '[a]', b: 'Two' });
    expect(report.replaced.map((item) => item.key)).toEqual(['a', 'b']);
    expect(await textsOf(pdf)).toEqual(['[a] and Two']);
  });

  it('leaves an occurrence untouched when the function returns a number that reads as its text', async () => {
    const bytes = await makePdf([{ text: 'Room 7 and room 12', x: 50, y: 300 }]);
    const template = await PdfTemplate.load(bytes, { patterns: { room: /\d+/ } });
    const { pdf, report } = await template.fill({ room: ({ text }) => (text === '7' ? 7 : 21) });
    expect(report.replaced.map((item) => [item.text, item.index])).toEqual([['12', 1]]);
    expect(await textsOf(pdf)).toEqual(['Room 7 and room 21']);
  });

  it('keeps a key in none of the three lists when all its occurrences are untouched', async () => {
    const { report } = await fillPdf(await twoKeys(), { a: ({ text }) => text, b: ({ text }) => text }, { onMissing: 'throw' });
    expect(report).toMatchObject({ replaced: [], missingValues: [], unusedValues: [] });
  });

  it.each(BEHAVIORS)('changes nothing in the Chrome certificate when every function returns its text, with onMissing %s', async (onMissing) => {
    const bytes = fixture('chrome-gradient.pdf');
    const template = await PdfTemplate.load(bytes);
    const { pdf, report } = await template.fill({}, { replace: ({ text }) => text, onMissing });
    expect(report.replaced).toEqual([]);
    expect(report.missingValues).toEqual([]);

    const filled = await PdfTemplate.load(pdf);
    expect(filled.placeholders()).toEqual(template.placeholders());
    // Every character is where it was, so every placeholder also has the width it had.
    expect(filled.find(/\S/gu)).toEqual(template.find(/\S/gu));
  });

  it('writes the Chrome placeholders again when their labels are given as plain values', async () => {
    const template = await PdfTemplate.load(fixture('chrome-gradient.pdf'));
    const labels = Object.fromEntries(template.placeholders().map((item) => [item.key, item.label]));
    const { pdf, report } = await template.fill(labels);
    expect(report.replaced.map((item) => item.key)).toEqual(template.placeholders().map((item) => item.key));
    // The same text, set again without the kerning of the original, so it is not where it was.
    const filled = await PdfTemplate.load(pdf);
    expect(filled.placeholders().map((item) => item.label)).toEqual(template.placeholders().map((item) => item.label));
    const moved = filled.find('com carga')[0].x - template.find('com carga')[0].x;
    expect(Math.abs(moved)).toBeGreaterThan(0.5);
  });
});

describe('the replace option', () => {
  const bytes = () => makePdf([{ text: '[a] [b] [c] [d]', x: 50, y: 300 }]);

  it('is called for keys without an entry and for entries that are null or undefined', async () => {
    const asked: string[] = [];
    const { pdf, report } = await fillPdf(await bytes(), { a: 'A', b: null, c: undefined }, {
      replace: ({ key, text }) => {
        asked.push(`${key}=${text}`);
        return key.toUpperCase();
      },
    });
    expect(asked).toEqual(['b=[b]', 'c=[c]', 'd=[d]']);
    expect(await textsOf(pdf)).toEqual(['A B C D']);
    expect(report.unusedValues).toEqual([]);
  });

  it.each(BEHAVIORS)('is not called for a key with a function, whatever that returns, with onMissing %s', async (onMissing) => {
    const asked: string[] = [];
    const run = fillPdf(await bytes(), { a: () => null, b: ({ text }) => text }, {
      onMissing,
      replace: ({ key }) => {
        asked.push(key);
        return key.toUpperCase();
      },
    });
    if (onMissing === 'throw') {
      // The function for "a" returned null, which marks its occurrence as missing.
      expect(((await rejection(run)) as PdfPlaceholdersError).message).toContain('[a] (key "a", page 1)');
    } else {
      const { pdf, report } = await run;
      expect(await textsOf(pdf)).toEqual([onMissing === 'keep' ? '[a] [b] C D' : ' [b] C D']);
      expect(report.missingValues).toEqual(onMissing === 'keep' ? ['a'] : []);
    }
    expect(asked).toEqual(['c', 'd']);
  });

  it('must be a function', async () => {
    const error = await rejection(fillPdf(await bytes(), {}, { replace: 'x' as never }));
    expect((error as PdfPlaceholdersError).code).toBe('INVALID_OPTIONS');
  });

  it('lets a filter keep what it does not change, even when missing values are removed', async () => {
    const template = await PdfTemplate.load(await makePdf([{ text: '01/02/2025 to 03/04/2026', x: 50, y: 300 }]), {
      delimiters: false,
      patterns: { date: /\d{2}\/\d{2}\/\d{4}/ },
    });
    const { pdf, report } = await template.fill({ date: ({ text }) => (text.endsWith('/2025') ? '31/12/2025' : text) }, { onMissing: 'remove' });
    expect(await compactTexts(pdf)).toEqual(['31/12/2025to03/04/2026']);
    expect(report.replaced.map((item) => item.text)).toEqual(['01/02/2025']);
  });
});
