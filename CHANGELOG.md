# Changelog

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
