// The part of an upload that differs for a new version of an existing file: its two routes, and
// what the person is told.
import { createAbortError } from '../../../api/clients/blobs';
import { createFileVersion, initFileVersionUpload } from '../../../api/clients/fileVersions';
import type { CreateBlobResponse, FileVersionUploadRequest } from '../../../api/clients/fileVersionTypes';
import { isApiError } from '../../../api/errors';
import { isAbortError } from './uploadErrors';
import type { UploadDoor, UploadStep } from './uploadQueueTypes';

export const SOMEONE_ELSE_UPLOADED = 'Someone else also uploaded a new version. Both are in Version history.';

export interface VersionTarget {
  assetId: string;
  /** The current version number the person saw when they chose the file. */
  seenVersionNumber: number;
}

export interface MadeVersion {
  assetId: string;
  versionId: string;
  note: string | null;
}

/** What the row of a failed version says, and whether asking again can help. */
export interface VersionRefusal {
  message: string;
  offersTrash: boolean;
  retryable: boolean;
}

const VERSION_ANSWER_LIMIT_MS = 60_000;
const MAYBE_SAVED = 'Your version may already have been saved.';

/** No answer, or a failed server: the version may or may not have been made. */
function isLostAnswer(error: unknown): boolean {
  if (isAbortError(error)) return false;
  return !isApiError(error) || error.status === 0 || error.status >= 500;
}

export class VersionUpload {
  /** True once the request that makes the version went out. */
  sent = false;
  private answerLost = false;

  constructor(
    readonly door: UploadDoor,
    private readonly target: VersionTarget,
    private readonly answerLimitMs: number = VERSION_ANSWER_LIMIT_MS
  ) {}

  get assetId(): string {
    return this.target.assetId;
  }

  start(file: FileVersionUploadRequest, signal: AbortSignal): Promise<CreateBlobResponse> {
    return initFileVersionUpload(this.door.transport, this.assetId, file, signal);
  }

  /** Makes the version. A lost answer is asked once more with the same blob, which makes no second one. */
  async send(blobId: string, signal: AbortSignal): Promise<MadeVersion> {
    const post = () =>
      withinTimeLimit(this.answerLimitMs, signal, (attempt) => createFileVersion(this.door.transport, this.assetId, blobId, attempt));
    const result = await post().catch((error: unknown) => {
      if (!isLostAnswer(error)) throw error;
      this.answerLost = true;
      return post();
    });
    return {
      assetId: result.asset.id,
      versionId: result.version.id,
      note: result.version.versionNumber > this.target.seenVersionNumber + 1 ? SOMEONE_ELSE_UPLOADED : null,
    };
  }

  /** Plain words for a refusal of the file, or null for a failure that the queue's own rules judge. */
  refusal(error: unknown, step: UploadStep | null): VersionRefusal | null {
    if (step !== 'starting' && step !== 'attaching') return null;
    const say = (message: string, offersTrash = false) => ({ message, offersTrash, retryable: false });
    if (step === 'attaching' && isLostAnswer(error)) return { ...say(MAYBE_SAVED), retryable: true };
    if (!isApiError(error)) return null;
    // After a lost answer an earlier request may have landed, so "not added" would be a guess.
    const outcome = this.answerLost ? MAYBE_SAVED : 'Your version was not added.';
    if (error.code === 'workspace_storage_limit_reached') {
      return say('Your organization has no room for this version. The current version is unchanged.', true);
    }
    if (error.code === 'asset_trashed') return say(`This file was moved to Trash. ${outcome}`);
    if (error.status === 403) return say(`You can no longer edit this file. ${outcome}`);
    if (error.status === 404) return say(`This file is no longer available to you. ${outcome}`);
    if (error.code === 'conflict') return say(`${outcome} Upload the file again.`);
    return null;
  }
}

/**
 * One attempt that is given up when no answer comes in time, or at once when `outer` ends. It does
 * not count on the request to notice its own signal.
 */
async function withinTimeLimit<T>(ms: number, outer: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (outer.aborted) throw createAbortError();
  const attempt = new AbortController();
  let giveUp = (_reason: Error) => {};
  const givenUp = new Promise<never>((_, reject) => {
    giveUp = (reason) => {
      attempt.abort();
      reject(reason);
    };
  });
  const stop = () => giveUp(createAbortError());
  outer.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => giveUp(new DOMException('No answer in time.', 'TimeoutError')), ms);
  try {
    return await Promise.race([run(attempt.signal), givenUp]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}
