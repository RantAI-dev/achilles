import type { ErrorCode } from './error-codes.gen';
import type { components } from './schema.gen';

export type FieldError = components['schemas']['FieldError'];
export type ErrorEnvelope = components['schemas']['ErrorEnvelope'];

/** A failed call, built from the server's error envelope (docs/conventions.md). Branch on `code`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | (string & {});
  readonly requestId: string;
  readonly fieldErrors: FieldError[];
  readonly retryAfterSeconds: number | null;

  constructor(init: {
    status: number;
    code: ErrorCode | (string & {});
    message: string;
    requestId?: string;
    fieldErrors?: FieldError[];
    retryAfterSeconds?: number | null;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? '';
    this.fieldErrors = init.fieldErrors ?? [];
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }
}

export function isApiError(value: unknown, code?: string): value is ApiError {
  return value instanceof ApiError && (code === undefined || value.code === code);
}

/** The text a form shows for a failed request: field error messages when present, else the envelope message. */
export function formatMutationError(err: unknown): string {
  if (isApiError(err)) {
    if (err.fieldErrors.length > 0) {
      return err.fieldErrors.map((f) => f.message).join(' ');
    }
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Something went wrong. Try again.';
}
