import { StandardFonts } from '@pdfme/pdf-lib';
import { describe, expect, it } from 'vitest';

import { PdfTemplate } from '../src/index.js';
import { type RawPdfOptions, fixture, rawPdf, widthOf } from './helpers.js';

/** The search text of a one-page PDF with the given content stream. */
async function searchOf(content: string, options?: RawPdfOptions): Promise<string> {
  const [text] = (await PdfTemplate.load(await rawPdf(content, options))).searchText();
  return text;
}

describe('searchText', () => {
  it('returns one string per page, also for a page without text', async () => {
    const template = await PdfTemplate.load(await rawPdf(['BT /F1 12 Tf 40 300 Td (First) Tj ET', '', 'BT /F1 12 Tf 40 300 Td (Third) Tj ET']));
    expect(template.searchText()).toEqual(['First', '', 'Third']);
  });

  it('follows the order the PDF draws the text in, where pageTexts follows reading order', async () => {
    const template = await PdfTemplate.load(await rawPdf('BT /F1 12 Tf 40 100 Td (Footer) Tj ET BT /F1 12 Tf 40 300 Td (Heading) Tj ET'));
    expect(template.searchText()).toEqual(['Footer\nHeading']);
    expect(template.pageTexts()).toEqual(['Heading\nFooter']);
  });

  it('normalises ligatures and other compatibility characters', async () => {
    // In WinAnsi, octal 223 and 224 are curly quotes; the font below maps code 1 to an emoji.
    expect(await searchOf('BT /F1 12 Tf 40 300 Td (caf\\351 \\223ok\\224) Tj ET')).toBe('café \u201Cok\u201D');
    expect(await searchOf('BT /E 12 Tf 40 300 Td (a\\001b) Tj ET', { emojiFont: 'E' })).toBe('a😀b');
  });
});

describe('word gaps', () => {
  it.each([
    ['a space character', '(Hello World) Tj'],
    ['a gap inside one show operation', '[(Hello) -280 (World)] TJ'],
    ['a move between two show operations', `(Hello) Tj 46 0 Td (World) Tj`],
  ])('reads %s as one space', async (_, content) => {
    expect(await searchOf(`BT /F1 18 Tf 40 300 Td ${content} ET`)).toBe('Hello World');
  });

  it('collapses a run of spaces and drops spaces at the ends of a line', async () => {
    expect(await searchOf('BT /F1 18 Tf 40 300 Td (  two   words  ) Tj 0 -24 Td ( next ) Tj ET')).toBe('two words\nnext');
  });

  it('does not read kerning as a space or as a line break', async () => {
    expect(await searchOf('BT /F1 18 Tf 40 300 Td [(W) 60 (orld)] TJ ET')).toBe('World');
    expect(await searchOf('BT /F1 18 Tf 40 300 Td [(W) -100 (orld)] TJ ET')).toBe('World');
  });

  it('keeps a word whole when its letters are set tighter than their widths', async () => {
    expect(await searchOf('BT /F1 18 Tf -1 Tc 40 300 Td (tight words here) Tj ET')).toBe('tight words here');
  });

  it('keeps a word whole when an accent is drawn back over a wide letter', async () => {
    // "W" is 0.944 em wide. The acute accent (octal 264) is drawn 0.64 em back, over the letter, and
    // the next letter then starts where the "W" ended. NFKC gives the accent as a combining mark,
    // which joins its letter: the two glyphs read as U+1E82.
    expect(await searchOf('BT /F1 18 Tf 40 300 Td [(W) 640 (\\264) -307 (orld)] TJ ET')).toBe('\u1E82orld');
  });

  it('joins an accent only with a letter drawn just before it', async () => {
    // After a space the accent stands alone, and at the start of a line there is no letter before it.
    expect(await searchOf('BT /F1 18 Tf 40 300 Td (Jose \\264 and) Tj 0 -30 Td (\\264Jose) Tj ET')).toBe('Jose \u0301 and\n\u0301Jose');
    // An accent with no composed form for its letter stays a mark of its own.
    expect(await searchOf('BT /F1 18 Tf 40 300 Td [(x) 400 (\\264) -67 (y)] TJ ET')).toBe('x\u0301y');
  });

  it('starts a new line when the right half of a line is drawn before the left half', async () => {
    expect(await searchOf('BT /F1 18 Tf 300 300 Td (RIGHT) Tj -200 0 Td (LEFT) Tj ET')).toBe('RIGHT\nLEFT');
  });

  it('starts a new line at a baseline change and at a gap wider than one and a half font sizes', async () => {
    expect(await searchOf('BT /F1 18 Tf 40 300 Td (Dear John ) Tj 0 -24 Td (Smith and more) Tj ET')).toBe('Dear John\nSmith and more');
    expect(await searchOf('BT /F1 18 Tf 40 300 Td (Widget) Tj 200 0 Td (12) Tj 100 0 Td ($3.50) Tj ET')).toBe('Widget\n12\n$3.50');
  });

  it('keeps a raised, smaller glyph on its line', async () => {
    expect(await searchOf('BT /F1 18 Tf 40 300 Td (E=mc) Tj /F1 10 Tf 6 Ts (2) Tj 0 Ts /F1 18 Tf ( ok) Tj ET')).toBe('E=mc2 ok');
  });

  it('measures the gap that ends a line with the font size of the glyph before it', async () => {
    // A 10 pt "a", then 20 pt text with a gap of 19.66 pt: under 1.5 x 20 pt, so it is one line here.
    // Layout measures from the first glyph of a match, so for a match that starts at the "a" it is two.
    const x = 40 + await widthOf('a ', 10) + await widthOf('BIG', 20) + 19.66;
    expect(await searchOf(`BT /F1 10 Tf 40 300 Td (a ) Tj /F1 20 Tf (BIG) Tj ET BT /F1 20 Tf ${x} 300 Td (WORDS) Tj ET`)).toBe('a BIG WORDS');
  });
});

describe('letter-spaced text', () => {
  // Letter spacing of 0.3 em, set the way Chrome does it: every glyph is positioned on its own.
  const spaced = (text: string, gap = 300) => `[${[...text].map((char) => `(${char})`).join(` -${gap} `)}] TJ`;

  it('reads a heading as words when it has space characters between them', async () => {
    expect(await searchOf(`BT /F1 18 Tf 40 300 Td ${spaced('HEAD ONE')} ET`)).toBe('HEAD ONE');
  });

  it('reads a heading as words when only a wider gap separates them', async () => {
    expect(await searchOf(`BT /F1 18 Tf 40 300 Td [${spaced('HEAD').slice(1, -4)} -878 ${spaced('TWO').slice(1, -4)}] TJ ET`)).toBe('HEAD TWO');
  });

  it('measures each font of a line on its own, so a spaced label can sit beside ordinary text', async () => {
    const fonts = { F2: StandardFonts.HelveticaBold };
    expect(await searchOf(`BT /F2 18 Tf 40 300 Td ${spaced('LABEL:')} /F1 18 Tf ( John Smith) Tj ET`, { fonts })).toBe('LABEL: John Smith');
    // A part too short to measure takes the spacing of the whole line.
    expect(await searchOf(`BT /F1 18 Tf 40 300 Td ${spaced('SPACED ')} /F2 18 Tf [-300 ${spaced('OUT').slice(1)} ET`, { fonts })).toBe('SPACED OUT');
  });

  it('cannot tell letter spacing from word gaps on a line with fewer than five letters', async () => {
    // A known limit: with too few gaps there is no letter spacing to measure.
    expect(await searchOf(`BT /F1 18 Tf 40 300 Td ${spaced('HEAD')} ET`)).toBe('H E A D');
  });
});

describe('the fixtures', () => {
  it('reads the Chrome certificate, whose heading has letter spacing of 4pt on 14pt text', async () => {
    const [text] = (await PdfTemplate.load(fixture('chrome-gradient.pdf'))).searchText();
    expect(text.split('\n')).toEqual([
      'ESCOLA DE IDIOMAS HORIZONTE',
      'Certificado de Conclusão',
      'Certificamos que',
      '[Nome do Aluno]',
      'concluiu o curso [Nome do Curso] em [Data de Conclusão], com carga horária de 60 horas.',
      'Código: [Código de Verificação]',
    ]);
  });

  it('reads the Inkscape certificate, which has word gaps without space characters and a ligature without text', async () => {
    const [text] = (await PdfTemplate.load(fixture('inkscape-gradient.pdf'))).searchText();
    expect(text.split('\n')).toEqual([
      'Cer\uFFFDficado',
      'Conferimos a',
      '[Nome do Aluno]',
      'o cer\uFFFDficado do curso [Nome do Curso], concluído em [Data de Conclusão].',
      'Verificação: [Código de Verificação]',
    ]);
  });

  it('reads the LibreOffice certificate', async () => {
    const [text] = (await PdfTemplate.load(fixture('libreoffice-gradient.pdf'))).searchText();
    expect(text.split('\n')).toEqual([
      'Certificado',
      'Conferimos a',
      '[Nome do Aluno]',
      'o certificado do curso [Nome do Curso], concluído em [Data de Conclusão].',
      'Verificação: [Código de Verificação]',
    ]);
  });

  it.each(['pdflib-basic.pdf', 'chrome-gradient.pdf', 'libreoffice-gradient.pdf', 'form-xobject.pdf'])('adds no space or line break inside a word of %s', async (name) => {
    const template = await PdfTemplate.load(fixture(name));
    // These files have a space character in every word gap, and pageTexts joins the glyphs of a line
    // as they are, so every word of the search text must be a word there too.
    const words = new Set(template.pageTexts().join('\n').normalize('NFKC').split(/\s+/));
    expect(template.searchText().join('\n').split(/\s+/).filter((word) => !words.has(word))).toEqual([]);
  });
});
