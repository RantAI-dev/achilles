import { isApiError } from '../../../api/errors';
import type { UploadStep } from './useDriveUploads';

/** The session's limits refuse this file before its upload starts; `final` when no retry can help. */
export class UploadRefusedError extends Error {
  constructor(
    message: string,
    readonly final: boolean
  ) {
    super(message);
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * The storage limit and an over-limit file are final: retrying them cannot succeed. An init
 * refused 403 or 404 is final too: the same init would be refused again.
 */
export function isFinalError(err: unknown, step: UploadStep | null): boolean {
  if (isApiError(err) && (err.code === 'workspace_storage_limit_reached' || err.status === 413)) {
    return true;
  }
  return step === 'starting' && isApiError(err) && (err.status === 403 || err.status === 404);
}
