// An HTTP call with an end: without an answer it is aborted and counts as a network error.
import type { DocClock } from './types';

export const ANSWER_DEADLINE_MS = 60_000;

/** Also rejects when `abort` fires and `call` does not listen, so a turn held for it is given back. */
export function answerWithin<T>(clock: DocClock, abort: AbortController, call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const { signal } = abort;
    if (signal.aborted) return reject(signal.reason);
    const timer = clock.setTimeout(() => abort.abort(new Error('no answer')), ANSWER_DEADLINE_MS);
    const done = () => {
      clock.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort);
    new Promise<T>((answer) => answer(call())).then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}
