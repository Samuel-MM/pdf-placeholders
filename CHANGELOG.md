# Changelog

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
