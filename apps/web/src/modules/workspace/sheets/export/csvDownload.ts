/** A CSV download from click to file: the server exports what it has stored, so it must have it all. */
import { isApiError } from '../../../../api/errors';
import type { SheetExport } from '../../../../api/clients/sheetExports';
import type { DocSession, DocSnapshot } from '../../../../lib/docSync/types';

export const SAVE_WAIT_MS = 15_000;
// The last part of a large change may write nothing, so its end is not heard from the session.
const WRITING_POLL_MS = 100;

export const NOT_SAVED = 'Your last changes are not saved yet, so nothing was downloaded. Try again when they are.';
export const EXPORT_FAILED = 'The CSV file could not be downloaded. Try again.';
export const HOLDS_HIDDEN = 'The CSV file holds every row, also the rows that the filter hides.';

/** Notices under which queued changes do not go out by themselves. */
const HELD = new Set(['changeRefused', 'accessLost', 'signedOut', 'connectionRefused', 'cannotSend']);

export interface CsvDownload {
  session: Pick<DocSession, 'getSnapshot' | 'subscribe'>;
  /** Writes the open cell. False when it cannot be written. */
  write(): boolean;
  /** True while a large change is still going into the document. */
  writing(): boolean;
  /** The filter of the sheet leaves rows out of view; the server's file has them. */
  hidden?: boolean;
  request(signal: AbortSignal): Promise<SheetExport>;
  open(url: string, filename: string): void | Promise<void>;
  /** Ends the download: nothing is opened or said after it. */
  signal: AbortSignal;
  waitMs?: number;
}

function standing({ unsent, recovery, online, notice }: DocSnapshot): 'saved' | 'lost' | 'pending' {
  // What a recovery holds was taken out of the queue without reaching the server.
  if (recovery) return 'lost';
  if (unsent === 0) return 'saved';
  return !online || (notice && HELD.has(notice.kind)) ? 'lost' : 'pending';
}

/** False when the changes do not reach the server in time, or the download has ended. */
function saved({ session, writing, signal, waitMs = SAVE_WAIT_MS }: CsvDownload): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (reached: boolean) => {
      off();
      clearTimeout(deadline);
      clearInterval(poll);
      signal.removeEventListener('abort', ended);
      resolve(reached);
    };
    const check = () => {
      const now = standing(session.getSnapshot());
      if (now === 'lost') done(false);
      else if (now === 'saved' && !writing()) done(true);
    };
    const ended = () => done(false);
    const off = session.subscribe(check);
    const deadline = setTimeout(ended, waitMs);
    const poll = setInterval(check, WRITING_POLL_MS);
    signal.addEventListener('abort', ended);
    if (signal.aborted) ended();
    else check();
  });
}

/** The address to open: http(s), or a path of this origin. Null for any other. */
function checked(url: string): string | null {
  // A browser drops tabs and line ends, which can leave `//host`.
  if (/^\/(?![/\\])[^\t\n\r]*$/.test(url)) return url;
  try {
    const { protocol, href } = new URL(url);
    return /^https?:$/.test(protocol) ? href : null;
  } catch {
    return null;
  }
}

/** One sentence that says what to do. The server's own text is never shown. */
function failureText(error: unknown): string {
  if (!isApiError(error)) return EXPORT_FAILED;
  const { status, retryAfterSeconds: seconds } = error;
  if (status === 400) return 'That sheet is no longer in this file, so open another tab and download that one.';
  if (status === 404) return 'This sheet is gone or you no longer have access to it, so ask its owner.';
  if (status === 413) return 'This sheet is too large to download as CSV, so move part of it to another sheet and try again.';
  if (status !== 429 && status !== 503) return EXPORT_FAILED;
  const when = seconds ? `in ${seconds} second${seconds === 1 ? '' : 's'}` : 'in a moment';
  return `The server is busy, so try again ${when}.`;
}

async function finish(parts: CsvDownload): Promise<string | null> {
  const { request, open, signal } = parts;
  if (!(await saved(parts))) return signal.aborted ? null : NOT_SAVED;
  try {
    const file = await request(signal);
    if (signal.aborted) return null;
    const url = checked(file.url);
    if (url === null) return EXPORT_FAILED;
    await open(url, file.filename);
    return parts.hidden ? HOLDS_HIDDEN : null;
  } catch (error) {
    return signal.aborted ? null : failureText(error);
  }
}

/**
 * Writes the open cell at once. False when it cannot be written and nothing was started; else
 * answers later with the sentence to show, or null when there is nothing to say.
 */
export function startCsvDownload(parts: CsvDownload): false | Promise<string | null> {
  return parts.write() ? finish(parts) : false;
}
