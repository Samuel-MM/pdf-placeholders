# pdf-placeholders

[![npm version](https://img.shields.io/npm/v/pdf-placeholders.svg)](https://www.npmjs.com/package/pdf-placeholders)
[![CI](https://github.com/Samuel-MM/pdf-placeholders/actions/workflows/ci.yml/badge.svg)](https://github.com/Samuel-MM/pdf-placeholders/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/Samuel-MM/pdf-placeholders.svg)](LICENSE)

**Find and replace text in PDF templates with Node.js and TypeScript.** pdf-placeholders fills `[placeholders]` in an existing PDF **in place**: the background, images, fonts and layout of the template stay exactly as they were, and no white box is drawn over gradients or photos.

![A PDF certificate template with [Full Name] and the generated PDF with the name filled in place](https://raw.githubusercontent.com/Samuel-MM/pdf-placeholders/main/docs/hero.png)

Design a template anywhere (Canva, Word, Google Docs, Figma, Illustrator, LibreOffice, a browser), type `[Student Name]` where the value should go, export it as a regular PDF and generate personalized documents from your server. Certificates, diplomas, invoices, contracts, badges, tickets and letters, in bulk. No Acrobat form fields, no paid SDK, no headless browser, no native dependencies.

Text without delimiters can be found with [regular expressions](#regular-expressions), and a value can be a [function](#replacement-functions) that is called for each occurrence, for example to write `Page 2 of 3` with the page count of each section.

## Why

Most PDF libraries cannot edit text that is already on a page. They can only draw new content on top of it, so "replacing" a placeholder means painting a rectangle over it and writing the new text. On a gradient, a photo or a pattern, the rectangle shows.

pdf-placeholders rewrites the page content itself. It finds the characters of the placeholder, removes them, and writes the new value in the same spot, using the original font, size and color whenever possible. Nothing is painted over the background, because nothing needs to be hidden.

## Install

```sh
npm install pdf-placeholders
```

Node.js 20.19 or newer (on Node 22, 22.12 or newer). Works with ESM and CommonJS, and ships its own type definitions.

## Quick start

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { fillPdf } from 'pdf-placeholders';

const template = await readFile('certificate.pdf');

const { pdf, report } = await fillPdf(template, {
  'Student Name': 'Maria Clara Souza',
  'Course': 'Advanced English',
  'Date': 'December 9, 2026',
});

await writeFile('maria.pdf', pdf);
console.log(report.replaced);
```

Keys match the text between the delimiters. Spacing is ignored, so `Student Name`, `StudentName` and `[Student Name]` all match `[ Student Name ]`. Matching is case sensitive.

## Generating many documents

Load the template once and fill it as many times as needed. Every call returns a new, independent PDF, and calls can run in parallel.

```ts
import { PdfTemplate } from 'pdf-placeholders';

const template = await PdfTemplate.load(await readFile('certificate.pdf'));

for (const student of students) {
  const { pdf } = await template.fill({ 'Student Name': student.name, 'Course': student.course });
  await writeFile(`${student.id}.pdf`, pdf);
}
```

## Inspecting a template

Useful to validate an uploaded template before saving it.

```ts
const template = await PdfTemplate.load(bytes);

template.placeholders();   // every occurrence, in reading order
// [{ key: 'StudentName', label: '[Student Name]', page: 0, x: 255.9, y: 325.7, fontName: 'Montserrat-SemiBold', fontSize: 38 }, ...]

template.warnings;
// [{ code: 'NO_SELECTABLE_TEXT', page: 0, message: 'Page 1 has no selectable text. If the template was exported with text converted to outlines, its placeholders cannot be found.' }]
```

| Warning code | Meaning |
|---|---|
| `NO_SELECTABLE_TEXT` | A page has no readable text, usually because text was converted to outlines. |
| `UNSUPPORTED_FONT_ENCODING` | A template font uses an encoding that is not supported yet; its text is ignored. |
| `REPEATED_TEXT_BLOCK` | A text block that was filled is drawn more than once, for example on several pages. Each copy is filled on its own. |
| `MATCH_SPANS_LINES` | Matches of a pattern span more than one line and were left out. |
| `UNSUPPORTED_MATCH` | Matches of a pattern are in text drawn in a way that cannot be filled, such as mirrored text, and were left out. |
| `OVERLAPPING_MATCH` | Matches or placeholders share text with a match that comes first and were left out. |

A warning about one page has a `page`. The two warnings about matches also have a `key`, the pattern name or placeholder key of the matches that were left out, and their message gives the number of matches.

## Regular expressions

Text does not need delimiters to be replaced. Give each thing to find a name in `patterns`. Every match becomes an occurrence with that name as its key, and it is filled, aligned and reported like a delimited placeholder.

```ts
const template = await PdfTemplate.load(bytes, {
  patterns: {
    total: /(?<=Page \d+ of )XX/,   // only "XX" is replaced
    date: /\d{2}\/\d{2}\/\d{4}/,
    company: 'ACME Ltda',           // a string is matched literally
  },
});

await template.fill({ total: 8, date: '19/12/2026', company: 'Globex', 'Client Name': 'Maria Souza' });
```

Patterns work together with the delimiters. Pass `delimiters: false` to look for patterns only.

### What a pattern sees

A regular expression runs on the text of one page at a time, as `template.searchText()` returns it. Write and debug patterns against that text.

```ts
template.searchText()[0];
// 'Section 1\nPrepared for [Client Name]\n…\nPage 1 of XX'
```

- There is one space where a reader sees a gap between words, whether or not the PDF has a space character there.
- There is a line break (`\n`) where a line ends. A gap wider than one and a half times the font size also ends the line, so each cell of a table row is a line of its own.
- The text follows the order in which the PDF draws it, which is not always reading order. `template.pageTexts()` gives reading order, but it is not what the patterns see.
- The text is NFKC-normalised: the ligature `ﬁ` reads as `fi`, full-width digits read as ASCII digits and `™` reads as `TM`. An accent drawn as a glyph of its own, after its letter, joins it: `e` and then `´` read as `é`. A character that the PDF gives no text for reads as `\uFFFD` (`�`), which `.` matches.

### Rules

- Every match on a page is found, with or without the `g` flag. Empty matches are skipped.
- A match must sit on a single line. A match that spans lines is left out and reported with `MATCH_SPANS_LINES`. `\s` also matches a line break, so `/John\s+Smith/` matches a name that wraps, and that match is left out. `/John Smith/` only matches on one line.
- A match in text that cannot be filled, such as mirrored text, is left out and reported with `UNSUPPORTED_MATCH`. A delimited placeholder in such text is kept, and filling it fails with `INVALID_PDF`.
- Whitespace at the ends of a match is not part of it. `/\s+XX/` replaces `XX` and leaves the space before it.
- Greedy patterns merge matches. `/\[.*\]/` on `[a] and [b]` is one match that covers both. Use `/\[[^\]]*\]/` or `/\[.*?\]/`.
- Where two matches share text, the one that starts first is kept. Of two that start together, a delimited placeholder is kept, then the pattern listed first. The other is left out and reported with `OVERLAPPING_MATCH`. It can be a delimited placeholder, when a pattern match starts before it.
- A string is matched literally and is case sensitive. Where the string has a space, the text may have a gap or none: `'ACME Ltda'` also matches `ACMELtda`. Where the string has no space, the text must have none: `'ACMELtda'` does not match `ACME Ltda`, and `'ACME'` does not match letter-spaced text that `searchText()` shows as `A C M E`. Write that one as `'A C M E'`, which matches both.
- Pattern names are normalised like keys, so `'due date'` and `'duedate'` are one name and cannot both be given. A name made only of digits is rejected. A pattern can share its name with a delimited placeholder; the two then share a key and its value.
- For text with emoji, or other characters that take two UTF-16 code units, use the `u` flag. Without it, a match that ends in the middle of such a character is widened to the whole character, but the regular expression still counts code units, so `/../g` and `/../gu` can match differently.

### Cost and untrusted templates

The first fill uses the search done by `load`. Every later fill of the same template reads the PDF again, so it runs the patterns again.

Patterns run on text taken from the PDF. Where users upload the templates, a pattern with heavy backtracking, such as `/(a+)+$/`, can be slowed down by a crafted file. Keep the patterns for uploaded templates simple.

## Replacement functions

A value can be a function. It is called once for each occurrence of its key, in reading order (page by page, top to bottom, then left to right), and returns what to write there.

```ts
const template = await PdfTemplate.load(bytes, { patterns: { total: /(?<=Page \d+ of )XX/ } });

const { pdf } = await template.fill({
  'Client Name': 'ACME Ltd',
  total: ({ page }) => sectionLength(page),   // "Page 2 of 3", "Page 1 of 4", ...
});
```

The function receives one object:

```ts
{
  key: 'total',        // the pattern name or placeholder key
  text: 'XX',          // the text of this occurrence, as in searchText()
  captures: [],        // the capture groups of the pattern, in order
  groups: {},          // its named capture groups
  index: 0,            // position among the occurrences of this key, in reading order
  count: 8,            // how many occurrences the key has
  page: 0, x: 313.8, y: 40, fontName: 'Helvetica', fontSize: 10,
}
```

What it returns decides what happens to that occurrence:

| Returns | Result |
|---|---|
| A string or a number | It is written in place of the occurrence. |
| `null` or `undefined` | The occurrence has no value. `onMissing` applies to it alone, and when it is kept its key is in `report.missingValues`. |
| The `text` it was given | The occurrence is left exactly as it is. Nothing is written, `onMissing` does not apply, and it is in neither `report.replaced` nor `report.missingValues`. |

Returning `text` is the way to change some occurrences and leave the others, also with `onMissing: 'remove'` or `'throw'`:

```ts
await template.fill({ date: ({ text }) => (text.endsWith('/2025') ? '01/01/2026' : text) });
```

Only a function can leave an occurrence untouched. A plain value that equals the text is written again, which can move the text slightly, because the kerning of the original is not applied to new text.

`text` is what the PDF reads as, and not all of it can be written back. Where a delimited placeholder spans lines, its `text` has a line break, and a value is written on one line: a value with a line break is rejected with `MISSING_GLYPHS`. To build a value from `text`, replace the line break first:

```ts
await template.fill({}, { replace: ({ text }) => text.replace(/\s+/g, ' ').toUpperCase() });
```

A function can be `async`. Each call is awaited before the next one is made. An error thrown by a function rejects `fill` with that same error. A result of any other type, such as an object, rejects with `INVALID_OPTIONS`.

Capture groups make it possible to rewrite a whole match from its parts:

```ts
const template = await PdfTemplate.load(bytes, { patterns: { footer: /Page (\d+) of XX/ } });

await template.fill({ footer: ({ captures: [n], page }) => `Page ${n} of ${sectionLength(page)}` });
```

### A function for every other key

The `replace` option is called for every occurrence whose key has no entry in the values, or an entry that is `null` or `undefined`.

```ts
await template.fill({ 'Client Name': 'ACME Ltd' }, {
  replace: ({ key, text }) => lookup(key) ?? text,
});
```

To leave one key alone while `replace` is set, give that key a function that returns its `text`.

## Finding text

`template.find()` locates text without making it a placeholder. It takes a regular expression or a string and follows the rules of a pattern.

```ts
const starts = template.find(/Section \d+/)
  .filter((found) => found.fontSize >= 20)   // the headings, not "See Section 3" in the body
  .map((found) => found.page);               // [0, 3, 4]

const pageCount = template.searchText().length;
const sectionLength = (page: number) => {
  const start = Math.max(...starts.filter((first) => first <= page));
  const end = Math.min(pageCount, ...starts.filter((first) => first > page));
  return end - start;
};
```

Each result has `text`, `captures`, `groups`, `page`, `x`, `y`, `fontName` and `fontSize`, and the results are in reading order. A match that spans lines is left out. `find()` adds no warnings and changes nothing on the template, and it still works after the template has been filled.

## Fonts

A template PDF usually carries only the characters it uses. A template that says `[Student Name]` has no `M`, `q` or `ç` in its embedded font, so writing `Maria Conceição` may need more than the template offers. For every placeholder the library picks, in order:

1. **The template font**, when it already has every character of the value.
2. **A font you provide** under the template font name, given in `fonts`, when it has every character. Only the characters used are embedded.
3. **`fallbackFont`**, if you provide one and it has every character.
4. **Helvetica**, as a last resort. If even Helvetica cannot write the value, `fill` throws `MISSING_GLYPHS` instead of printing blank boxes.

The `report` tells which one was used for each placeholder (`original`, `custom` or `standard`). Font names come from `template.placeholders()`.

```ts
await template.fill(values, {
  fonts: {
    'Montserrat-SemiBold': await readFile('fonts/Montserrat-SemiBold.ttf'),
    'Montserrat-Regular': await readFile('fonts/Montserrat-Regular.ttf'),
  },
  fallbackFont: await readFile('fonts/NotoSans-Regular.ttf'),
});
```

Most templates made in Canva or Google Docs use fonts from [Google Fonts](https://fonts.google.com), which are free to embed.

## Options

### `PdfTemplate.load(input, options?)`

| Option | Type | Default | Description |
|---|---|---|---|
| `delimiters` | `[open, close]` or `false` | `['[', ']']` | Text that marks a placeholder, for example `['{{', '}}']`. `false` looks for `patterns` only. |
| `patterns` | `Record<string, RegExp \| string>` | `{}` | Text to find besides the delimited placeholders, by name. See [Regular expressions](#regular-expressions). |

`input` can be a `Uint8Array`, a `Buffer` or an `ArrayBuffer`.

### `template.fill(values, options?)`

| Option | Type | Default | Description |
|---|---|---|---|
| `fonts` | `Record<string, Uint8Array \| ArrayBuffer>` | `{}` | Font files (TTF or OTF) by the name of the template font they stand for. |
| `fallbackFont` | `Uint8Array \| ArrayBuffer` | none | Font used when neither the template font nor `fonts` can write a value. |
| `align` | `'auto' \| 'start' \| 'center' \| 'end'`, or a map by placeholder key | `'auto'` | How the line is laid out when the value is longer or shorter than the placeholder. `auto` detects it from the text box or the page. |
| `maxWidthRatio` | `number` | `0.9` | Share of the page width a line may take before the value is scaled down to fit. |
| `onMissing` | `'keep' \| 'remove' \| 'throw'` | `'keep'` | What to do with placeholders that have no value. |
| `replace` | `(match) => string \| number \| null \| undefined` | none | Called for every occurrence whose key has no value. See [Replacement functions](#replacement-functions). |

`values` maps placeholder keys and pattern names to strings, numbers or functions. `null` and `undefined` count as missing.

`fillPdf(input, values, options?)` takes the options of both methods and does load and fill in one call.

### Result

```ts
{
  pdf: Uint8Array,
  report: {
    replaced: [{ key, text, index, page, font: 'original' | 'custom' | 'standard', alignment, scale }],
    missingValues: string[],
    unusedValues: string[],
    warnings: [{ code, message, page?, key? }],
  }
}
```

`replaced` has one entry for each occurrence that was written, in reading order. `text` is what was replaced and `index` is its position among the occurrences of its key. `missingValues` lists the keys with an occurrence that had no value and was kept, and `unusedValues` the keys given that match nothing in the template.

## Errors

Every error thrown by the library is a `PdfPlaceholdersError` with a `code` and a message that can be shown to end users.

| Code | When |
|---|---|
| `INVALID_PDF` | The file is not a PDF or is damaged. |
| `ENCRYPTED_PDF` | The PDF is password protected. |
| `INVALID_FONT` | A font given in `fonts` or `fallbackFont` is not a readable TTF or OTF file. |
| `MISSING_GLYPHS` | No available font can write a value (for example, Chinese text with only Helvetica available). |
| `MISSING_VALUE` | `onMissing: 'throw'` and a placeholder has no value. The message names each one, with its page. |
| `INVALID_OPTIONS` | An option has an invalid value. |

```ts
import { PdfPlaceholdersError } from 'pdf-placeholders';

try {
  await template.fill(values, { onMissing: 'throw' });
} catch (error) {
  if (error instanceof PdfPlaceholdersError && error.code === 'MISSING_VALUE') {
    console.log(error.message);
  }
}
```

## How it works

1. The page content (including nested form XObjects, which Canva uses for every text box) is parsed into drawing operations.
2. The text state is replayed to know the exact position, font and Unicode value of every character. Ligatures such as `ﬁ` are normalized so they still match.
3. Placeholders are found in the reconstructed text, even when they are split across many operations or every character is positioned on its own. Patterns run on the same text, with a space where the page shows a gap between words.
4. The characters of the placeholder are removed from their operations. The space they took is kept, so nothing else on the page moves.
5. The value is written at the same baseline, with the same color, letter spacing and transparency. When the value is longer or shorter, the rest of the line moves with it and centered lines stay centered.

The page is never rendered, so there is no canvas, no native dependency and no headless browser. It runs on [@pdfme/pdf-lib](https://www.npmjs.com/package/@pdfme/pdf-lib), a maintained fork of pdf-lib, for reading and writing the file and [fontkit](https://github.com/foliojs/fontkit) for embedding fonts.

## Tested with

PDFs exported by Canva, Google Chrome (Skia), Inkscape (cairo), LibreOffice and pdf-lib, covering Type0/Identity-H fonts, simple TrueType fonts, Type 3 fonts, the 14 standard fonts, ligatures, nested form XObjects and per-character positioning.

## Performance

Median time per document and peak memory over 30 runs, compared with the overlay approach (find the text with pdf.js, render the page with a canvas to sample the background color, then draw a box and the new text with pdf-lib). Node.js 24, Linux.

| Template | Overlay | pdf-placeholders |
|---|---|---|
| pdf-lib, standard font | 19 ms, 487 MB | **4 ms, 151 MB** |
| Text boxes (form XObjects), subset fonts | 28 ms, 439 MB | **9 ms, 147 MB** |
| Chrome, gradient background | 129 ms, 554 MB | **26 ms, 216 MB** |
| Inkscape, gradient background | 35 ms, 558 MB | **20 ms, 199 MB** |
| LibreOffice, gradient background | 85 ms, 479 MB | **34 ms, 266 MB** |

Most of the time goes into embedding fonts and saving the file. Parsed font files are cached, so the first document is slower than the next ones. Run `pnpm bench` to reproduce.

For horizontal text, time grows linearly with the number of placeholders: a page with 4000 placeholders fills in about 0.5 s (`pnpm bench:many`). Rotated or skewed text is slower on pages with thousands of placeholders. Patterns add their search to `load` and to every fill after the first one.

## Limitations

- Values are not wrapped onto new lines; they are scaled down to fit instead. A delimited placeholder that spans lines gets its value on its first line, and the text after it closes up. A pattern match must sit on a single line.
- Text that the library writes for a text box (form XObject) is drawn by the page, after the box. It is not clipped by the box, and it is drawn over anything the box draws later. That applies to the value and to text that moved with it. Where a box is drawn more than once and its copies are filled differently, it also applies to text that one filled copy keeps and another changes. A copy in which nothing is filled is drawn exactly as it was.
- On a line with fewer than five letters, letter spacing cannot be told from gaps between words, so a short letter-spaced line can read as single letters in `searchText()`.
- Kerning pairs are not applied to the new text.
- Right alignment is detected only inside text boxes (form XObjects). Elsewhere, use `align: { key: 'end' }`.
- Text converted to outlines (shapes) cannot be found. `template.warnings` reports pages without selectable text.
- Password protected PDFs are rejected.
- Node.js only for now.

## Upgrading from 0.3

Existing calls keep working. Two lists changed order: `template.placeholders()` and `report.replaced` are now in reading order (page by page, top to bottom, then left to right) instead of the order in which the PDF draws the text. The `REPEATED_TEXT_BLOCK` warning has a new message, because each copy of a text block is now filled on its own. See the [changelog](CHANGELOG.md) for the fixes.

## Upgrading from 0.2

Version 0.3 needs Node.js 20.19 or newer, and on Node 22 it needs 22.12 or newer. It depends on a package that is published as an ES module only, and older Node versions cannot load it with `require()`.

## Upgrading from 0.1

`report.warnings` and `template.warnings` are now objects instead of strings. If you showed them to users, use `warning.message`; to branch on them, use `warning.code`. See the [changelog](CHANGELOG.md) for everything else.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development commands and how releases are published.

## License

[MIT](LICENSE)
