/**
 * Why a {@link PdfPlaceholdersError} was thrown.
 *
 * - `INVALID_PDF`: the file is not a PDF, is damaged, or is too complex to process safely.
 * - `ENCRYPTED_PDF`: the PDF is password protected.
 * - `INVALID_FONT`: a font given in `fonts` or `fallbackFont` is not a readable TrueType or OpenType file.
 * - `MISSING_GLYPHS`: no available font can write a value, for example Chinese text with only Helvetica available.
 * - `MISSING_VALUE`: `onMissing` is `'throw'` and a placeholder has no value.
 * - `INVALID_OPTIONS`: an argument or option has an invalid value.
 */
export type PdfPlaceholdersErrorCode =
  | 'INVALID_PDF'
  | 'ENCRYPTED_PDF'
  | 'INVALID_FONT'
  | 'MISSING_GLYPHS'
  | 'MISSING_VALUE'
  | 'INVALID_OPTIONS';

/**
 * The only error type thrown by pdf-placeholders. The message is written in plain language and can be
 * shown to end users; use {@link PdfPlaceholdersError.code} to branch in code.
 *
 * @example
 * ```ts
 * try {
 *   await template.fill(values, { onMissing: 'throw' });
 * } catch (error) {
 *   if (error instanceof PdfPlaceholdersError && error.code === 'MISSING_VALUE') {
 *     console.log(error.message);
 *   }
 * }
 * ```
 */
export class PdfPlaceholdersError extends Error {
  /** Machine readable reason for the error. */
  readonly code: PdfPlaceholdersErrorCode;

  constructor(code: PdfPlaceholdersErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PdfPlaceholdersError';
    this.code = code;
  }
}
