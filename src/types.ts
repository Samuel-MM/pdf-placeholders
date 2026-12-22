/**
 * How a line is laid out when the value is wider or narrower than its placeholder.
 *
 * - `auto`: detected from the text box (Canva and similar tools) or from the page. Lines centered on
 *   the page or in their box stay centered; everything else grows to the right.
 * - `start`: the beginning of the line stays where it is and the text grows to the right.
 * - `center`: the line stays centered on its original center.
 * - `end`: the end of the line stays where it is and the text grows to the left.
 */
export type Alignment = 'auto' | 'start' | 'center' | 'end';

/** The alignment actually applied to a line, after `auto` was resolved. */
export type ResolvedAlignment = Exclude<Alignment, 'auto'>;

/**
 * Which font wrote a value.
 *
 * - `original`: the font embedded in the template, because it already had every character.
 * - `custom`: a font given in {@link FillOptions.fonts} or {@link FillOptions.fallbackFont}.
 * - `standard`: Helvetica, used as a last resort.
 */
export type FontSource = 'original' | 'custom' | 'standard';

/**
 * What to do with a placeholder that has no value.
 *
 * - `keep`: leave the placeholder text in the document.
 * - `remove`: erase the placeholder and close the gap it leaves.
 * - `throw`: reject with a {@link PdfPlaceholdersError} whose code is `MISSING_VALUE`.
 */
export type MissingValueBehavior = 'keep' | 'remove' | 'throw';

/** The bytes of a PDF file. A Node.js `Buffer` is a `Uint8Array`, so it is accepted as is. */
export type PdfInput = Uint8Array | ArrayBuffer;

/** Text found in a template by {@link PdfTemplate.find}. */
export interface FoundText {
  /**
   * The text that was matched, as it reads in {@link PdfTemplate.searchText}: NFKC-normalised, with a
   * space where a reader sees a gap between words, and without whitespace at its ends.
   */
  text: string;
  /** The capture groups of the pattern, in order: `captures[0]` is the first group. */
  captures: (string | undefined)[];
  /** The named capture groups of the pattern, as in `match.groups`. */
  groups: Record<string, string | undefined>;
  /** Zero-based page index. */
  page: number;
  /** Horizontal position of the start of the text, in PDF points from the left edge. */
  x: number;
  /** Vertical position of the baseline, in PDF points from the bottom edge. */
  y: number;
  /** Name of the template font, as expected by {@link FillOptions.fonts}. */
  fontName: string;
  /** Font size in PDF points. */
  fontSize: number;
}

/**
 * Values to write, by placeholder key or pattern name. Keys are matched without the delimiters and
 * ignoring spaces, so `'Student Name'`, `'StudentName'` and `'[Student Name]'` all fill `[Student Name]`.
 * Entries that are `null` or `undefined` are treated as missing.
 */
export type PlaceholderValues = Record<string, string | number | null | undefined>;

/**
 * Why a {@link PdfWarning} was reported.
 *
 * - `NO_SELECTABLE_TEXT`: a page has no text the library can read, usually because the template was
 *   exported with text converted to outlines. Placeholders on it cannot be found.
 * - `UNSUPPORTED_FONT_ENCODING`: a font of the template uses an encoding that is not supported yet,
 *   so text written with it is ignored.
 * - `REPEATED_TEXT_BLOCK`: a text block that was filled is drawn more than once, for example on several
 *   pages. Each copy is filled on its own. Text written for it is drawn by the page, after the block.
 * - `MATCH_SPANS_LINES`: matches of a pattern were left out because they span more than one line.
 * - `UNSUPPORTED_MATCH`: matches of a pattern were left out because their text is drawn in a way that
 *   cannot be filled, such as mirrored text.
 * - `OVERLAPPING_MATCH`: matches of a pattern, or delimited placeholders, were left out because they
 *   share text with a match that starts earlier, or that starts together with them and comes from
 *   the delimiters or from a pattern listed earlier.
 */
export type PdfWarningCode =
  | 'NO_SELECTABLE_TEXT'
  | 'UNSUPPORTED_FONT_ENCODING'
  | 'REPEATED_TEXT_BLOCK'
  | 'MATCH_SPANS_LINES'
  | 'UNSUPPORTED_MATCH'
  | 'OVERLAPPING_MATCH';


/** A note about the template or the result that does not stop the work but may affect it. */
export interface PdfWarning {
  /** Machine readable reason for the warning. */
  code: PdfWarningCode;
  /** Description in plain language, safe to show to end users. */
  message: string;
  /** Zero-based index of the page concerned, when the warning is about a single page. */
  page?: number;
  /** The placeholder key or pattern name concerned, when the warning is about one. */
  key?: string;
}

/** Options for {@link PdfTemplate.load}. */
export interface LoadOptions {
  /**
   * Text that opens and closes a placeholder, or `false` to look for {@link LoadOptions.patterns} only.
   * @defaultValue `['[', ']']`
   * @example `['{{', '}}']`
   */
  delimiters?: readonly [open: string, close: string] | false;
  /**
   * Text to find besides the delimited placeholders, by name. Every match of a pattern is an
   * occurrence with the pattern's name as its key, so it is filled, aligned and reported like a
   * delimited placeholder.
   *
   * A `RegExp` runs on the text returned by {@link PdfTemplate.searchText}, one page at a time. A
   * string is matched literally: where it has a space, the text may have a gap or none, and where it
   * has none, the text must have none. A match must sit on a single line. Where matches overlap, the
   * one that starts first is kept; among those that start together, delimited placeholders come
   * first, then the patterns in the order given. Matches left out are reported in
   * {@link PdfTemplate.warnings}.
   *
   * Names are normalised like keys, so two names that differ only in spacing are rejected. So is a
   * name made only of digits.
   * @example `{ date: /\d{2}\/\d{2}\/\d{4}/, company: 'ACME Ltda' }`
   */
  patterns?: Record<string, RegExp | string>;
}

/** Options for {@link PdfTemplate.fill}. */
export interface FillOptions {
  /**
   * Font files (TTF or OTF) by the name of the template font they stand for, as reported by
   * {@link PdfTemplate.placeholders}. Used when the font embedded in the template lacks a character
   * of the value. Only the characters actually written are embedded.
   * @example `{ 'Montserrat-SemiBold': await readFile('Montserrat-SemiBold.ttf') }`
   */
  fonts?: Record<string, Uint8Array | ArrayBuffer>;
  /** Font file (TTF or OTF) used when neither the template font nor {@link FillOptions.fonts} can write a value. */
  fallbackFont?: Uint8Array | ArrayBuffer;
  /**
   * Line alignment for every placeholder, or a map by placeholder key.
   * @defaultValue `'auto'`
   * @example `{ 'Total': 'end' }`
   */
  align?: Alignment | Record<string, Alignment>;
  /**
   * Share of the page width, between 0 and 1, that a line may take before the value is scaled down to fit.
   * @defaultValue `0.9`
   */
  maxWidthRatio?: number;
  /**
   * What to do with placeholders that have no value.
   * @defaultValue `'keep'`
   */
  onMissing?: MissingValueBehavior;
}

/** A placeholder found in a template. */
export interface PlaceholderInfo {
  /** The key used to fill it: the text between the delimiters, without spaces, or the name of the pattern. */
  key: string;
  /**
   * The placeholder as it appears in the document, such as `[Student Name]`. It has a space only where
   * the PDF has a space character. For a pattern, it is the matched text.
   */
  label: string;
  /** Zero-based page index. */
  page: number;
  /** Horizontal position of the start of the placeholder, in PDF points from the left edge. */
  x: number;
  /** Vertical position of the baseline, in PDF points from the bottom edge. */
  y: number;
  /** Name of the template font, as expected by {@link FillOptions.fonts}. */
  fontName: string;
  /** Font size in PDF points. */
  fontSize: number;
}

/** A placeholder written by {@link PdfTemplate.fill}. */
export interface ReplacedPlaceholder {
  /** The placeholder key or pattern name. */
  key: string;
  /** Zero-based page index. */
  page: number;
  /** Which font wrote the value. */
  font: FontSource;
  /** The alignment applied to the line. */
  alignment: ResolvedAlignment;
  /** Size factor applied to the value so the line fits. `1` means the original size. */
  scale: number;
}

/** What happened while filling a template. */
export interface FillReport {
  /** Every placeholder that received a value, in document order. */
  replaced: ReplacedPlaceholder[];
  /** Keys of placeholders found in the template without a value. */
  missingValues: string[];
  /** Keys given in the values that match nothing in the template, often a typo. */
  unusedValues: string[];
  /** Notes about the template or the result. Each one has a `code` to branch on and a `message` for end users. */
  warnings: PdfWarning[];
}

/** The result of {@link PdfTemplate.fill} and {@link fillPdf}. */
export interface FillResult {
  /** The filled PDF. */
  pdf: Uint8Array;
  /** What was replaced, missing or unused. */
  report: FillReport;
}
