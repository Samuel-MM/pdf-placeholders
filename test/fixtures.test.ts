import { describe, expect, it } from 'vitest';

import { PdfTemplate, fillPdf } from '../src/index.js';
import { certificateValues, compact, fixture, hasPrivateFixture, privateFixture, testFonts } from './helpers.js';

const ALL_KEYS = ['CódigodeVerificação', 'DatadeConclusão', 'NomedoAluno', 'NomedoCurso'];

describe.each([
  ['pdflib-basic.pdf', ALL_KEYS],
  ['chrome-gradient.pdf', ALL_KEYS],
  ['inkscape-gradient.pdf', ALL_KEYS],
  ['libreoffice-gradient.pdf', ALL_KEYS],
  ['form-xobject.pdf', ['DatadeConclusão', 'NomedoAluno', 'NomedoCurso']],
])('template %s', (name, keys) => {
  const bytes = fixture(name);

  it('finds every placeholder', async () => {
    const template = await PdfTemplate.load(bytes);
    expect(template.placeholders().map((item) => item.key).sort()).toEqual(keys);
    expect(template.warnings).toEqual([]);
  });

  it('replaces every placeholder and leaves no trace of the old text', async () => {
    const values = Object.fromEntries(Object.entries(certificateValues).filter(([key]) => keys.includes(compact(key))));
    const { pdf, report } = await fillPdf(bytes, values, { fonts: testFonts });
    expect(report.missingValues).toEqual([]);
    expect(report.unusedValues).toEqual([]);
    expect(report.replaced).toHaveLength(keys.length);

    const filled = await PdfTemplate.load(pdf);
    expect(filled.placeholders()).toEqual([]);
    const text = compact(filled.pageTexts().join(''));
    for (const value of Object.values(values)) expect(text).toContain(compact(value));
  });
});

describe('font selection', () => {
  it('reuses the template font when it has every character', async () => {
    const { report } = await fillPdf(fixture('pdflib-basic.pdf'), certificateValues);
    expect(report.replaced.every((item) => item.font === 'original')).toBe(true);
  });

  it('uses the font given for the template font name', async () => {
    const bytes = fixture('form-xobject.pdf');
    const fonts = await fontsByTemplateName(bytes);
    const { report } = await fillPdf(bytes, certificateValues, { fonts, onMissing: 'keep' });
    expect(report.replaced.every((item) => item.font === 'custom')).toBe(true);
  });

  it('falls back to a standard font when nothing better is available', async () => {
    const { report } = await fillPdf(fixture('form-xobject.pdf'), certificateValues);
    expect(report.replaced.every((item) => item.font === 'standard')).toBe(true);
  });
});

describe('layout', () => {
  it('keeps centered lines centered inside text boxes', async () => {
    const bytes = fixture('form-xobject.pdf');
    const { report } = await fillPdf(bytes, certificateValues, { fonts: await fontsByTemplateName(bytes) });
    expect(report.replaced.map((item) => item.alignment)).toEqual(['center', 'center', 'center']);
  });

  it('moves the rest of the line when a value is longer than its placeholder', async () => {
    const bytes = fixture('form-xobject.pdf');
    const { pdf } = await fillPdf(bytes, certificateValues, { fonts: await fontsByTemplateName(bytes) });
    const text = compact((await PdfTemplate.load(pdf)).pageTexts().join(''));
    expect(text).toContain(compact('Course: Inglês Avançado para Negócios'));
  });
});

describe.skipIf(!hasPrivateFixture('canva-certificate.pdf'))('private Canva template', () => {
  it('fills every placeholder with the given fonts, keeping lines centered', async () => {
    const bytes = privateFixture('canva-certificate.pdf');
    const { pdf, report } = await fillPdf(bytes, certificateValues, { fonts: testFonts });
    expect(report.replaced.map((item) => item.font)).toEqual(['custom', 'custom', 'custom']);
    expect(report.replaced.map((item) => item.alignment)).toEqual(['center', 'center', 'center']);
    expect((await PdfTemplate.load(pdf)).placeholders()).toEqual([]);
  });
});

async function fontsByTemplateName(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  const template = await PdfTemplate.load(bytes);
  return Object.fromEntries(template.placeholders().map((item) => [
    item.fontName,
    item.fontName.startsWith('Montserrat-SemiBold') ? testFonts['Montserrat-SemiBold'] : testFonts['Montserrat-Regular'],
  ]));
}
