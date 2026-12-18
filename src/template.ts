import { TemplateDocument } from './document.js';
import { PdfPlaceholdersError } from './errors.js';
import { DEFAULT_DELIMITERS, type Delimiters, normalizeKey } from './search.js';
import type {
  FillOptions,
  FillResult,
  LoadOptions,
  PdfInput,
  PdfWarning,
  PlaceholderInfo,
  PlaceholderValues,
} from './types.js';

function copyInput(input: PdfInput): Uint8Array {
  if (input instanceof Uint8Array) return new Uint8Array(input);
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The template must be given as a Uint8Array, a Buffer or an ArrayBuffer.');
}

function resolveDelimiters(options: LoadOptions): Delimiters {
  const delimiters = options.delimiters ?? DEFAULT_DELIMITERS;
  const valid = Array.isArray(delimiters)
    && delimiters.length === 2
    && delimiters.every((item) => typeof item === 'string' && item.replace(/\s+/g, '').length > 0);
  if (!valid) {
    throw new PdfPlaceholdersError('INVALID_OPTIONS', 'Delimiters must be two non-empty pieces of text, such as ["[", "]"] or ["{{", "}}"].');
  }
  return [delimiters[0], delimiters[1]];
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
    private readonly delimiters: Delimiters,
    private readonly inspection: TemplateDocument,
  ) {}

  /**
   * Reads a template and finds its placeholders. The input is copied, so it can be reused or changed afterwards.
   *
   * @param input - The bytes of the PDF: a `Uint8Array`, a Node.js `Buffer` or an `ArrayBuffer`.
   * @param options - Placeholder delimiters.
   * @throws {@link PdfPlaceholdersError} with code `INVALID_PDF`, `ENCRYPTED_PDF` or `INVALID_OPTIONS`.
   */
  static async load(input: PdfInput, options: LoadOptions = {}): Promise<PdfTemplate> {
    const delimiters = resolveDelimiters(options);
    const bytes = copyInput(input);
    const inspection = await guarded(() => TemplateDocument.open(bytes, delimiters));
    return new PdfTemplate(bytes, delimiters, inspection);
  }

  /**
   * Lists the placeholders of the template, in reading order within each page. Useful to validate an
   * uploaded template or to find the font names expected by {@link FillOptions.fonts}.
   */
  placeholders(): PlaceholderInfo[] {
    return this.inspection.placeholders();
  }

  /**
   * Notes about the template that may affect the result, such as pages without selectable text.
   * Each warning has a `code` to branch on and a `message` in plain language that can be shown to end users.
   */
  get warnings(): PdfWarning[] {
    return this.inspection.warnings();
  }

  /** The text of each page in reading order, as the library sees it. Useful for debugging templates. */
  pageTexts(): string[] {
    return this.inspection.pageTexts();
  }

  /**
   * Writes the values into a new copy of the template. The template itself is not changed.
   *
   * @param values - Values by placeholder key. Keys are matched without delimiters and ignoring spaces.
   * @param options - Fonts, alignment and how to handle missing values.
   * @returns The filled PDF and a report of what was replaced, missing or unused.
   * @throws {@link PdfPlaceholdersError} with code `MISSING_GLYPHS`, `MISSING_VALUE`, `INVALID_OPTIONS` or `INVALID_PDF`.
   */
  async fill(values: PlaceholderValues, options: FillOptions = {}): Promise<FillResult> {
    if (values === null || typeof values !== 'object') {
      throw new PdfPlaceholdersError('INVALID_OPTIONS', 'The values must be an object that maps each placeholder to its text.');
    }
    validateFillOptions(options);
    const normalized = new Map<string, string>();
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      normalized.set(normalizeKey(key, this.delimiters), String(value));
    }
    const align = options.align !== undefined && typeof options.align === 'object'
      ? Object.fromEntries(Object.entries(options.align).map(([key, value]) => [normalizeKey(key, this.delimiters), value]))
      : options.align;
    return guarded(async () => {
      const document = this.inspection.claim()
        ? this.inspection
        : await TemplateDocument.open(this.bytes, this.delimiters);
      const result = await document.fill(normalized, { ...options, align });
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
 * @param values - Values by placeholder key, such as `{ 'Student Name': 'Maria Souza' }`.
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
