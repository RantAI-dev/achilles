import { isSecureContextError } from '../lib/subtleCrypto';
import type { ErrorCode } from './error-codes.gen';
import type { components } from './schema.gen';

/** The one fallback text for a failed call whose cause is not a user-facing error. */
export const GENERIC_ERROR_TEXT = 'Something went wrong. Try again.';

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

/** The server will not show this: it is gone, or the viewer may not see it. Asking again does not help. */
export function isRefused(err: unknown): boolean {
  return isApiError(err) && (err.status === 403 || err.status === 404);
}

/**
 * A busy answer, not an absent service: the server asked for a retry soon (a short Retry-After),
 * so the same action works a moment later. A Retry-After of 60 or more, or none, is not busy.
 */
export function isServerBusy(err: unknown): boolean {
  return isApiError(err) && err.retryAfterSeconds !== null && err.retryAfterSeconds < 60;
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
  return GENERIC_ERROR_TEXT;
}

/**
 * The text an inline error shows to the user: an ApiError's own message (server table messages are
 * user-facing) or the secure-context HTTPS message, otherwise `fallback` — never raw internal text
 * from an unexpected Error, such as a LiveKit connect failure.
 */
export function formatUserFacingError(err: unknown, fallback: string): string {
  if (isApiError(err) || isSecureContextError(err)) return formatMutationError(err);
  return fallback;
}
