# Changelog

## 0.4.0

### Changed

- `template.placeholders()` and `report.replaced` are in reading order: page by page, top to bottom, then left to right. Before, they followed the order in which the PDF draws the text, and `report.replaced` listed lines that were merged last.

### Added

- Regular expressions: the `patterns` load option finds text that has no delimiters, by name, such as `{ total: /(?<=Page \d+ of )XX/ }`. A string is matched literally. Every match is filled, aligned and reported like a delimited placeholder. `delimiters: false` looks for patterns only.
- Replacement functions: a value can be a function that is called for each occurrence, in reading order, with its `text`, `captures`, `groups`, `index`, `count`, page, position and font. It returns the text to write, `null` to mark the occurrence as missing, or the `text` it was given to leave the occurrence untouched. It can be `async`.
- The `replace` fill option, a function for every occurrence whose key has no value.
- `template.find(pattern)` locates text without making it a placeholder, for example the headings that tell the sections of a report apart.
- `template.searchText()` returns the text of each page as the patterns see it, with a space where a reader sees a gap between words and a line break where a line ends.
- Entries of `report.replaced` have `text`, the text that was replaced, and `index`, its position among the occurrences of its key.
- Warning codes `MATCH_SPANS_LINES`, `UNSUPPORTED_MATCH` and `OVERLAPPING_MATCH` for matches that were left out, and an optional `key` on warnings.
- Exported types `FoundText`, `PlaceholderMatch`, `PlaceholderValue` and `Replacer`.
- The `MISSING_VALUE` error names each placeholder without a value, with its key and page.
- The `MISSING_GLYPHS` error says so when a value cannot be written because it has a line break.
- A text box drawn more than once (a form XObject) can be filled in one copy and left alone in another, where a pattern matches in only one of them or a function leaves one untouched. A copy in which nothing is filled is drawn exactly as it was.

### Performance

- `load` builds the text that patterns search and puts the occurrences in reading order, for every template, so it takes longer: a page with 4000 placeholders loads in about 60 ms instead of 36 ms. Filling it takes as long as before.
- Patterns are searched again on every fill after the first one, because each fill reads the PDF again.

## 0.3.1

### Changed

- The message of the `REPEATED_TEXT_BLOCK` warning changed, because each copy of a text block is now filled on its own.

### Fixes

- A placeholder that spans two lines, or a wide gap on one line, no longer leaves a gap where its second part was. The value goes on the first line and the text after the placeholder closes up.
- A text box drawn more than once (a form XObject, as exported by Canva) no longer loses text when its copies are laid out differently, for example when one copy is centred on its page and another is not. Each copy is filled on its own.
- Text that follows a placeholder in a text box no longer shifts on a page that draws the box with other character or word spacing than another page.

## 0.3.0

### Breaking changes

- Node.js 20.19 or newer is required, and on Node 22 it must be 22.12 or newer. The library now depends on a package that is published as an ES module only, and older Node versions cannot load it with `require()`. Node 18 reached its end of life in April 2025.

### Changed

- pdf-lib, which has had no release since 2021, is replaced by `@pdfme/pdf-lib`, a fork that is still maintained. The public API is the same, and filled PDFs look the same.
- `@pdf-lib/fontkit`, a fork last changed in 2020, is replaced by `fontkit` 2, the library it was forked from. Fills that embed a font take about a quarter less time.

### Fixes

- Text written with a font from `fonts` or `fallbackFont` can be searched and copied in full. Before, a letter could be missing from the text of a filled PDF, though it was drawn, when an earlier fill in the same process had used that letter only with an accent: after a value with "ú" and no "u", later documents lost their "u".
- A value written with a font from `fonts` or `fallbackFont` no longer loses letters when the font file stores its glyphs at odd offsets, as San Francisco and STIX Two Text do. Before, only some of the letters were drawn.

## 0.2.0

### Breaking changes

- `report.warnings` and `template.warnings` are now objects with a `code`, a `message` and, when the warning is about one page, a `page`. To keep the old strings, map them with `warnings.map((warning) => warning.message)`.

### Fixes

- Gradient and pattern fills of text inside text boxes (form XObjects, as exported by Canva) stay aligned with the new value. Before, the gradient was offset.
- Soft masks and line widths of the placeholder apply to the new value in the same coordinates as the original text.
- A text box drawn more than once, for example on several pages, detects its alignment on each copy. Before, every copy reused the position of the first one.
- A font given in `fonts` that lacks a character of the value is no longer used for it. The value goes to `fallbackFont`, then Helvetica, instead of showing blank boxes.

### Added

- Error code `INVALID_FONT` for a font file in `fonts` or `fallbackFont` that cannot be read. Before, it was reported as `MISSING_GLYPHS`.
- Exported types `PdfWarning` and `PdfWarningCode`.

### Performance

- Filling templates with many placeholders is up to 200 times faster: 4000 placeholders of horizontal text on one page now take about 0.5 s instead of 95 s.

## 0.1.1

First release. Version 0.1.0 was withdrawn before it became available, so the first published version is 0.1.1.

- Replace placeholders in existing PDFs by rewriting the page content, without drawing over the background.
- Reuse the template font when it has every character, or embed a font given by name, a fallback font, or Helvetica.
- Keep color, letter spacing, horizontal scale and transparency of the placeholder.
- Move the rest of the line when a value changes length, and keep centered lines centered.
- Detect alignment from text boxes (form XObjects) or from the page, or set it per placeholder.
- Scale a value down when its line would not fit the page.
- Read text inside nested form XObjects, as exported by Canva, and write values outside their clipping area.
- Support Type0 (Identity-H), simple TrueType, Type 3 and the 14 standard fonts, with ligature normalization.
- Load a template once and fill it many times, also in parallel.
- Custom delimiters, such as `{{` and `}}`.
- Choose what happens to placeholders without a value: keep, remove or throw.
- Typed errors with codes and messages ready for end users.
- Warnings for pages without selectable text and fonts with unsupported encodings.
- Safe on untrusted uploads: recursive form XObjects are ignored, and work spent per page and per font table is bounded.
- JSDoc on the whole public API.
