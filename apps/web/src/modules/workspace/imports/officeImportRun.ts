import { cancelBlob, type UploadSource } from '../../../api/clients/blobs';
import {
  cancelOfficeImport,
  getOfficeImport,
  startOfficeImport,
  uploadOfficeImportSource,
  type OfficeImportFormat,
  type OfficeImportJob,
} from '../../../api/clients/officeImports';
import { ApiError, formatUserFacingError, isApiError } from '../../../api/errors';
import type { FetchLike, Transport } from '../../../api/http';
import { importErrorText } from './importErrors';

/** Poll once a second, then slower once ten seconds have passed. */
export const POLL_MS = 1000;
export const SLOW_POLL_MS = 3000;
export const SLOW_AFTER_MS = 10_000;
/** The waits before a start whose answer was lost is sent again. */
const RESEND_MS = [1000, 2000, 4000];
/** The longest a `Retry-After` is waited out; past about 24 days a timer fires at once. */
const MAX_RETRY_WAIT_MS = 3_600_000;

export type ImportRunState =
  | { phase: 'choose'; refusal: string | null }
  | { phase: 'uploading'; fileName: string }
  | { phase: 'starting'; fileName: string; cancelling: boolean }
  | {
      phase: 'job';
      fileName: string;
      job: OfficeImportJob;
      cancelling: boolean;
      trouble: 'read' | 'cancel' | null;
    }
  /** `waiting`: the server asked for a pause, so Try again does not work yet. */
  | { phase: 'error'; fileName: string; message: string; canRetry: boolean; waiting?: boolean };

export interface ImportRunDeps {
  /** The Workspace door: the upload is a Drive upload. */
  workspace: Transport;
  imports: Transport;
  external: FetchLike;
  /** A job reached a final state: Drive and its storage figure have changed. */
  onFinished: () => void;
  /** The dialog was closed while the start was still going, and it then failed. `unsure`: it may have reached the server. */
  onStartLost: (unsure: boolean) => void;
  /** A cancel failed after the dialog was closed. `running`: a read shows the import going on. */
  onCancelFailed: (running: boolean) => void;
}

export function isFinished(job: OfficeImportJob): boolean {
  return job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled';
}

/** No answer says what happened, so the same body is safe to send again. */
function isLostAnswer(err: unknown): boolean {
  return !isApiError(err) || [0, 500, 502, 504].includes(err.status);
}

function canSendAgain(err: unknown): boolean {
  return isLostAnswer(err) || (isApiError(err) && (err.status === 503 || err.status === 429));
}

/** The server said no to this upload, so no job holds its source. */
function isRefusal(err: unknown): err is ApiError {
  return isApiError(err) && err.status >= 400 && err.status < 500 && ![401, 429].includes(err.status);
}

function askedWaitMs(err: unknown): number {
  return isApiError(err) ? Math.min((err.retryAfterSeconds ?? 0) * 1000, MAX_RETRY_WAIT_MS) : 0;
}

function errorText(err: unknown): string {
  return isApiError(err) ? importErrorText(err.code) : formatUserFacingError(err, importErrorText(''));
}

/** One opening of the dialog: from the picked file to the finished job. A new opening is a new run. */
export class OfficeImportRun {
  private state: ImportRunState = { phase: 'choose', refusal: null };
  private readonly listeners = new Set<() => void>();
  /** Aborts the upload and every wait; a new one for each file. */
  private abort = new AbortController();
  private closed = false;
  private source: { file: UploadSource; format: OfficeImportFormat; spaceId: string | null } | null = null;
  private blobId: string | null = null;
  /** A start of this blob may have reached the server without an answer: its source must stay. */
  private maybeStarted = false;

  constructor(private readonly deps: ImportRunDeps) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.state;

  refuse(refusal: string): void {
    this.set({ phase: 'choose', refusal });
  }

  /** Back to choosing a file; a source that no job holds is given back. */
  reset(): void {
    // Only reachable with no start on its way: the dialog offers it before one and after it.
    this.abort.abort();
    this.releaseSource();
    this.abort = new AbortController();
    this.closed = false;
    this.source = null;
    this.set({ phase: 'choose', refusal: null });
  }

  async start(file: UploadSource, format: OfficeImportFormat, spaceId: string | null): Promise<void> {
    this.reset();
    this.source = { file, format, spaceId };
    await this.upload();
  }

  async retry(): Promise<void> {
    if (this.state.phase !== 'error' || !this.state.canRetry || this.state.waiting) return;
    await (this.blobId === null ? this.upload() : this.send());
  }

  async cancel(): Promise<void> {
    const state = this.state;
    if (state.phase === 'uploading') {
      this.reset();
    } else if (state.phase === 'starting') {
      // No job id yet: it is cancelled as soon as the start answers.
      this.set({ ...state, cancelling: true });
    } else if (state.phase === 'job' && !isFinished(state.job) && !state.cancelling) {
      await this.cancelJob(state.job.id);
    }
  }

  /**
   * Stops everything this window does. A job, or a start already sent, goes on at the server:
   * `true` says so.
   */
  close(): boolean {
    this.closed = true;
    const state = this.state;
    if (state.phase === 'starting') return !state.cancelling;
    this.abort.abort();
    if (state.phase === 'job') return !isFinished(state.job) && !state.cancelling;
    this.releaseSource();
    return false;
  }

  private set(state: ImportRunState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private get fileName(): string {
    return this.source?.file.name ?? '';
  }

  /** Shows why the upload or the start failed, holding Try again for as long as the server asked. */
  private fail(err: unknown): void {
    // Nobody sees a closed run, and nothing would end its wait.
    if (this.closed) return;
    const canRetry = canSendAgain(err);
    const waitMs = canRetry ? askedWaitMs(err) : 0;
    const failed: ImportRunState = {
      phase: 'error',
      fileName: this.fileName,
      message: errorText(err),
      canRetry,
      waiting: waitMs > 0,
    };
    this.set(failed);
    if (waitMs === 0) return;
    void wait(waitMs, this.abort.signal).then((waited) => {
      if (waited && this.state === failed) this.set({ ...failed, waiting: false });
    });
  }

  private releaseSource(): void {
    const blobId = this.blobId;
    this.blobId = null;
    if (blobId === null || this.maybeStarted) {
      this.maybeStarted = false;
      return;
    }
    // Best effort: the server reclaims an upload nobody deleted.
    void cancelBlob(this.deps.workspace, blobId).catch(() => undefined);
  }

  private async upload(): Promise<void> {
    const source = this.source;
    if (!source) return;
    const { signal } = this.abort;
    this.set({ phase: 'uploading', fileName: source.file.name });
    try {
      await uploadOfficeImportSource(this.deps.workspace, this.deps.external, source.file, {
        format: source.format,
        spaceId: source.spaceId,
        signal,
        onCreated: (id) => {
          // Given up while the upload was being started: nothing else knows this blob.
          if (signal.aborted) void cancelBlob(this.deps.workspace, id).catch(() => undefined);
          else this.blobId = id;
        },
      });
    } catch (err) {
      if (signal.aborted) return;
      this.releaseSource();
      this.fail(err);
      return;
    }
    if (!signal.aborted) await this.send();
  }

  private async send(): Promise<void> {
    const source = this.source;
    const blobId = this.blobId;
    if (!source || blobId === null) return;
    const { signal } = this.abort;
    const body = { blobId, format: source.format, spaceId: source.spaceId };
    this.set({ phase: 'starting', fileName: this.fileName, cancelling: false });
    let job: OfficeImportJob;
    for (let attempt = 0; ; attempt += 1) {
      try {
        job = await startOfficeImport(this.deps.imports, body);
        break;
      } catch (err) {
        if (signal.aborted) return;
        if (isLostAnswer(err)) {
          this.maybeStarted = true;
          if (attempt < RESEND_MS.length && (await wait(RESEND_MS[attempt], signal))) continue;
          if (signal.aborted) return;
        }
        if (isApiError(err, 'conflict')) {
          // A job holds this blob under other values: it is never deleted from here.
          this.blobId = null;
        } else if (isRefusal(err)) {
          this.maybeStarted = false;
          this.releaseSource();
        }
        if (this.closed) {
          const unsure = this.maybeStarted;
          this.releaseSource();
          this.deps.onStartLost(unsure);
        }
        this.fail(err);
        return;
      }
    }
    if (signal.aborted) return;
    // The job owns the source now.
    this.blobId = null;
    this.maybeStarted = false;
    const cancelling = this.state.phase === 'starting' && this.state.cancelling;
    this.show(job);
    if (isFinished(job)) return;
    if (cancelling) await this.cancelJob(job.id);
    if (!this.closed) await this.poll(job.id);
  }

  /** Takes a job answer; a finished job is never replaced by an older answer. */
  private show(job: OfficeImportJob): void {
    const current = this.state.phase === 'job' ? this.state : null;
    if (current && isFinished(current.job)) return;
    const finished = isFinished(job);
    this.set({
      phase: 'job',
      fileName: this.fileName,
      job,
      cancelling: !finished && (current?.cancelling ?? false),
      trouble: null,
    });
    if (finished) this.deps.onFinished();
  }

  private async cancelJob(id: string): Promise<void> {
    const before = this.state;
    if (before.phase !== 'job') return;
    this.set({ ...before, cancelling: true, trouble: null });
    try {
      this.show(await cancelOfficeImport(this.deps.imports, id));
    } catch (err) {
      // The cancel may have gone through, or the job may have finished: only a read says which.
      const read = await getOfficeImport(this.deps.imports, id).catch(() => null);
      if (read) this.show(read);
      const state = this.state;
      if (state.phase !== 'job' || isFinished(state.job)) return;
      this.set({ ...state, cancelling: false, trouble: 'cancel' });
      if (!this.closed) return;
      // Unread, a 409 still says the job has finished: nothing to report.
      if (read) this.deps.onCancelFailed(true);
      else if (!isApiError(err) || err.status !== 409) this.deps.onCancelFailed(false);
    }
  }

  private async poll(id: string): Promise<void> {
    const { signal } = this.abort;
    let elapsed = 0;
    let retryAfterMs = 0;
    const running = () => this.state.phase === 'job' && !isFinished(this.state.job);
    while (running()) {
      const delay = Math.max(elapsed < SLOW_AFTER_MS ? POLL_MS : SLOW_POLL_MS, retryAfterMs);
      if (!(await wait(delay, signal))) return;
      elapsed += delay;
      if (!running()) return;
      retryAfterMs = 0;
      try {
        const job = await getOfficeImport(this.deps.imports, id, signal);
        if (signal.aborted) return;
        this.show(job);
      } catch (err) {
        if (signal.aborted) return;
        if (isApiError(err) && [401, 403, 404].includes(err.status)) {
          this.set({ phase: 'error', fileName: this.fileName, message: errorText(err), canRetry: false });
          return;
        }
        retryAfterMs = askedWaitMs(err);
        const state = this.state;
        if (state.phase === 'job' && !isFinished(state.job)) this.set({ ...state, trouble: 'read' });
      }
    }
  }
}

/** `false` when the signal ended the wait. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}
