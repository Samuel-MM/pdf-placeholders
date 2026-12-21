import { type FillPlan, MISSING, type Resolution, type SearchConfig, TemplateDocument, UNTOUCHED, assertNoMissingValues } from './document.js';
import { PdfPlaceholdersError } from './errors.js';
import { DEFAULT_DELIMITERS, type Delimiters, type SearchPattern, literalRegex, normalizeKey, searchRegex } from './search.js';
import type {
  FillOptions,
  FillResult,
  FoundText,
  LoadOptions,
  PdfInput,
  PdfWarning,
  PlaceholderInfo,
  PlaceholderValues,
  Replacer,
} from './types.js';

function copyInput(input: PdfInput): Uint8Array {
  if (input instanceof Uint8Array) return new Uint8Array(input);
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The template must be given as a Uint8Array, a Buffer or an ArrayBuffer.');
}

function resolveDelimiters(options: LoadOptions): Delimiters | null {
  if (options.delimiters === false) return null;
  const delimiters = options.delimiters ?? DEFAULT_DELIMITERS;
  const valid = Array.isArray(delimiters)
    && delimiters.length === 2
    && delimiters.every((item) => typeof item === 'string' && item.replace(/\s+/g, '').length > 0);
  if (!valid) {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'Delimiters must be two non-empty pieces of text, such as ["[", "]"] or ["{{", "}}"], or false to use patterns only.');
  }
  return [delimiters[0], delimiters[1]];
}

function isRegExp(value: unknown): value is RegExp {
  return Object.prototype.toString.call(value) === '[object RegExp]';
}

/** The regex the search runs for a pattern: a copy of a `RegExp`, or a literal string whose spaces are optional. */
function patternRegex(pattern: unknown, description: string): RegExp {
  if (isRegExp(pattern)) return searchRegex(pattern);
  if (typeof pattern === 'string' && pattern.trim().length > 0) return literalRegex(pattern);
  throw new PdfPlaceholdersError('INVALID_OPTIONS', `${description} must be a regular expression or a non-empty piece of text.`);
}

/**
 * Validates the patterns and copies them, so that nothing the caller does to the object or to a
 * regex after load can change what a later fill finds.
 */
function resolvePatterns(options: LoadOptions, delimiters: Delimiters | null): SearchPattern[] {
  const given = options.patterns;
  if (given === undefined) return [];
  // A Map, a Set or a RegExp is an object too, but it has no entries to list, so its patterns would
  // be ignored without a word.
  if (Object.prototype.toString.call(given) !== '[object Object]') {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The patterns must be a plain object that maps each name to a regular expression or a piece of text.');
  }
  const names = new Map<string, string>();
  const patterns: SearchPattern[] = [];
  for (const [name, pattern] of Object.entries(given)) {
    const key = normalizeKey(name, delimiters);
    if (key.length === 0) {
      throw new PdfPlaceholdersError('INVALID_OPTIONS', 'A pattern needs a name that is not empty.');
    }
    // JavaScript lists keys made of digits before all others, whatever order they were written in,
    // so "the pattern listed first wins" could not follow the order in the code.
    if (/^\d+$/.test(key)) {
      throw new PdfPlaceholdersError('INVALID_OPTIONS', `The pattern name "${name}" is made only of digits. Give it a name with a letter, such as "n${key}".`);
    }
    const other = names.get(key);
    if (other !== undefined) {
      throw new PdfPlaceholdersError('INVALID_OPTIONS', `The pattern names "${other}" and "${name}" are the same once spacing is ignored. Give them different names.`);
    }
    names.set(key, name);
    patterns.push({ key, regex: patternRegex(pattern, `The pattern "${name}"`) });
  }
  return patterns;
}

function resolveSearch(options: LoadOptions): SearchConfig {
  const delimiters = resolveDelimiters(options);
  const patterns = resolvePatterns(options, delimiters);
  if (!delimiters && patterns.length === 0) {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'With the delimiters turned off, at least one pattern is needed, or nothing could be filled.');
  }
  return { delimiters, patterns };
}

function validateFillOptions(options: FillOptions): void {
  const ratio = options.maxWidthRatio;
  if (ratio !== undefined && !(ratio > 0 && ratio <= 1)) {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The maximum width ratio must be greater than 0 and at most 1.');
  }
  const behaviors = ['keep', 'remove', 'throw'];
  if (options.onMissing !== undefined && !behaviors.includes(options.onMissing)) {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The missing value behavior must be "keep", "remove" or "throw".');
  }
  if (options.replace !== undefined && typeof options.replace !== 'function') {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The replace option must be a function that returns the value for an occurrence.');
  }
}

function asLibraryError(error: unknown): PdfPlaceholdersError {
  if (error instanceof PdfPlaceholdersError) return error;
  return new PdfPlaceholdersError('INVALID_PDF', 'The PDF could not be processed. It may be damaged or use a feature that is not supported.', { cause: error });
}

async function guarded<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    throw asLibraryError(error);
  }
}

/**
 * A PDF template with `[placeholders]`, loaded once and filled as many times as needed.
 *
 * Every call to {@link PdfTemplate.fill} returns a new, independent PDF, and calls can run in parallel.
 *
 * @example
 * ```ts
 * import { readFile, writeFile } from 'node:fs/promises';
 * import { PdfTemplate } from 'pdf-placeholders';
 *
 * const template = await PdfTemplate.load(await readFile('certificate.pdf'));
 * for (const student of students) {
 *   const { pdf } = await template.fill({ 'Student Name': student.name });
 *   await writeFile(`${student.id}.pdf`, pdf);
 * }
 * ```
 */
export class PdfTemplate {
  private constructor(
    private readonly bytes: Uint8Array,
    private readonly search: SearchConfig,
    private readonly inspection: TemplateDocument,
  ) {}

  /**
   * Reads a template and finds its placeholders. The input is copied, so it can be reused or changed
   * afterwards. So are the patterns: changing the `patterns` object or a regex after the load has no effect.
   *
   * @param input - The bytes of the PDF: a `Uint8Array`, a Node.js `Buffer` or an `ArrayBuffer`.
   * @param options - Placeholder delimiters and patterns.
   * @throws {@link PdfPlaceholdersError} with code `INVALID_PDF`, `ENCRYPTED_PDF` or `INVALID_OPTIONS`.
   */
  static async load(input: PdfInput, options: LoadOptions = {}): Promise<PdfTemplate> {
    const search = resolveSearch(options);
    const bytes = copyInput(input);
    const inspection = await guarded(() => TemplateDocument.open(bytes, search));
    return new PdfTemplate(bytes, search, inspection);
  }

  /**
   * Lists every occurrence of the placeholders and patterns of the template, in reading order: page
   * by page, top to bottom, then left to right. Useful to validate an uploaded template or to find
   * the font names expected by {@link FillOptions.fonts}.
   */
  placeholders(): PlaceholderInfo[] {
    return this.inspection.placeholders();
  }

  /**
   * Notes about the template that may affect the result, such as pages without selectable text or
   * pattern matches that were left out. Each warning has a `code` to branch on and a `message` in
   * plain language that can be shown to end users.
   */
  get warnings(): PdfWarning[] {
    return this.inspection.warnings();
  }

  /** The text of each page in reading order, as the library sees it. Useful for debugging templates. */
  pageTexts(): string[] {
    return this.inspection.pageTexts();
  }

  /**
   * The text of each page exactly as the patterns and {@link PdfTemplate.find} see it. Write and
   * debug a regular expression against this, not against {@link PdfTemplate.pageTexts}.
   *
   * The text follows the order in which the PDF draws it, which is not always reading order. It is
   * NFKC-normalised, so `ﬁ` reads as `fi`, and an accent drawn as a glyph of its own joins the letter
   * before it. It has one space where a reader sees a gap between words, whether or not the PDF has
   * a space character there, and a line break where a line ends. A gap wider than one and a half
   * times the font size also ends the line, so each cell of a table row is a line of its own. A
   * character the PDF gives no text for reads as `\uFFFD`.
   */
  searchText(): string[] {
    return this.inspection.searchText();
  }

  /**
   * Finds text without making it a placeholder, for example the headings that tell sections apart.
   *
   * It returns what the pattern would match as the only entry of {@link LoadOptions.patterns}, with
   * the delimiters off, in reading order. A match that spans more than one line is left out. So is
   * one in text that cannot be filled, such as mirrored text, and one that shares a glyph, such as an
   * `ﬁ` ligature, with an earlier match. To see why a match is missing, look at
   * {@link PdfTemplate.searchText}. The matches are not compared with the
   * placeholders or patterns of the template, and nothing is added to {@link PdfTemplate.warnings}.
   *
   * @param pattern - A `RegExp`, run on the text of {@link PdfTemplate.searchText}, or a string, matched literally. Where the
   * string has a space, the text may have a gap or none.
   * @throws {@link PdfPlaceholdersError} with code `INVALID_OPTIONS` when the pattern is neither.
   *
   * @example
   * ```ts
   * const headings = template.find(/Section \d+/).filter((found) => found.fontSize >= 20);
   * ```
   */
  find(pattern: RegExp | string): FoundText[] {
    const regex = patternRegex(pattern, 'The pattern');
    try {
      return this.inspection.find(regex);
    } catch (error) {
      throw asLibraryError(error);
    }
  }

  /**
   * Writes the values into a new copy of the template. The template itself is not changed.
   *
   * @param values - Values or functions by placeholder key or pattern name. Keys are matched without delimiters and ignoring spaces.
   * @param options - Fonts, alignment, how to handle missing values and a function for keys without an entry.
   * @returns The filled PDF and a report of what was replaced, missing or unused.
   * @throws {@link PdfPlaceholdersError} with code `MISSING_GLYPHS`, `MISSING_VALUE`, `INVALID_OPTIONS` or `INVALID_PDF`.
   * An error thrown by a function given in the values or in `replace` is passed on as it is.
   */
  async fill(values: PlaceholderValues, options: FillOptions = {}): Promise<FillResult> {
    if (values === null || typeof values !== 'object') {
      throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The values must be an object that maps each placeholder to its text.');
    }
    validateFillOptions(options);
    const { delimiters } = this.search;
    // A function must not go through String(), or its source code would be written into the PDF.
    const entries = new Map<string, string | Replacer>();
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      entries.set(normalizeKey(key, delimiters), typeof value === 'function' ? value : String(value));
    }
    const align = options.align !== undefined && typeof options.align === 'object'
      ? Object.fromEntries(Object.entries(options.align).map(([key, value]) => [normalizeKey(key, delimiters), value]))
      : options.align;

    // The functions are called here, outside guarded(), so that what they throw reaches the caller
    // unchanged. They are called one at a time, in reading order, so that numbering and other side
    // effects are the same on every run. The result belongs to this call alone.
    const occurrences = this.inspection.occurrences();
    const plan: FillPlan = { resolutions: new Array<Resolution>(occurrences.length), occurrences: new Array(occurrences.length), givenKeys: [...entries.keys()] };
    for (const occurrence of occurrences) {
      const { id, match } = occurrence;
      plan.occurrences[id] = occurrence;
      const entry = entries.get(match.key);
      if (typeof entry === 'string') {
        plan.resolutions[id] = entry;
        continue;
      }
      const replacer = entry ?? options.replace;
      if (!replacer) {
        plan.resolutions[id] = MISSING;
        continue;
      }
      const result = await replacer({ ...match, captures: [...match.captures], groups: { ...match.groups } });
      if (result === null || result === undefined) {
        plan.resolutions[id] = MISSING;
      } else if (typeof result === 'string' || typeof result === 'number') {
        // Writing the same text again is not a no-op: it loses the kerning of the original.
        const text = String(result);
        plan.resolutions[id] = text === match.text ? UNTOUCHED : text;
      } else {
        throw new PdfPlaceholdersError('INVALID_OPTIONS', `The function for "${match.key}" must return text, a number, null or undefined, but it returned ${Array.isArray(result) ? 'an array' : `a value of type ${typeof result}`}.`);
      }
    }

    // Checked before a document is claimed: the one read at load can only be filled once.
    if (options.onMissing === 'throw') assertNoMissingValues(plan);

    return guarded(async () => {
      const document = this.inspection.claim()
        ? this.inspection
        : await TemplateDocument.open(this.bytes, this.search, false);
      const result = await document.fill(plan, { ...options, align });
      result.report.warnings.unshift(...this.inspection.warnings());
      return result;
    });
  }
}

/**
 * Loads a template and fills it in one call. To generate many documents from the same template,
 * load it once with {@link PdfTemplate.load} instead.
 *
 * @param input - The bytes of the PDF: a `Uint8Array`, a Node.js `Buffer` or an `ArrayBuffer`.
 * @param values - Values or functions by placeholder key or pattern name, such as `{ 'Student Name': 'Maria Souza' }`.
 * @param options - Options of both {@link PdfTemplate.load} and {@link PdfTemplate.fill}.
 * @returns The filled PDF and a report of what was replaced, missing or unused.
 * @throws {@link PdfPlaceholdersError} for invalid input, missing glyphs or missing values.
 *
 * @example
 * ```ts
 * import { readFile, writeFile } from 'node:fs/promises';
 * import { fillPdf } from 'pdf-placeholders';
 *
 * const { pdf, report } = await fillPdf(await readFile('certificate.pdf'), {
 *   'Student Name': 'Maria Souza',
 *   'Course': 'Advanced English',
 * });
 * await writeFile('maria.pdf', pdf);
 * ```
 */
export async function fillPdf(
  input: PdfInput,
  values: PlaceholderValues,
  options: LoadOptions & FillOptions = {},
): Promise<FillResult> {
  const template = await PdfTemplate.load(input, options);
  return template.fill(values, options);
}
