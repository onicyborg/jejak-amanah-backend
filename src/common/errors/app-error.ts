import { ERROR_CODES, type ErrorCode } from './error-codes';

/**
 * Kesalahan bisnis dengan kode dari SRS §15. Dilempar dari service; AllExceptionsFilter
 * mengubahnya menjadi `{ error: { code, message, details } }` dengan status HTTP yang sesuai.
 */
export class AppError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    readonly details: Record<string, unknown> = {},
  ) {
    super(ERROR_CODES[code].message);
    this.name = 'AppError';
    this.status = ERROR_CODES[code].status;
  }
}
