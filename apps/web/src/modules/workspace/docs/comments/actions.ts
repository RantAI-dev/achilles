// Sending what a person wrote or chose, and saying what happened when the server refused it.
import { isApiError } from '../../../../api/errors';
import type { CommentCache } from '../../../../api/queries/useDocComments';
import { randomUuid } from '../../../../lib/randomUuid';
import type { CommentsState, Named } from './commentsStore';

export const MAX_BODY_CHARS = 4000;

export const bodyLength = (text: string) => [...text.trim()].length;

export const canSend = (text: string) => {
  const length = bodyLength(text);
  return length > 0 && length <= MAX_BODY_CHARS;
};

/** The people whose `@name` still stands in the text. */
export const namedIn = (body: string, people: readonly Named[]) => people.filter((p) => body.includes(`@${p.displayName}`));

/** One order whatever order they were picked in: the key of a send is decided by the request's text. */
export const mentionIds = (people: readonly Named[]) => [...new Set(people.map((person) => person.id))].sort();

const GONE = 'This comment was deleted.';

export function refusal(error: unknown, noun: 'document' | 'deck' = 'document'): string {
  if (!isApiError(error)) return 'It could not be sent.';
  if (error.status === 404) return GONE;
  if (error.code === 'asset_trashed') return `This ${noun} is in the trash.`;
  if (error.status === 409) return 'This changed meanwhile. Check it and try again.';
  if (error.status === 403) return 'You may not do this here any more.';
  if (error.status === 400) return 'The server did not accept this. Check the text and the people you mention.';
  return 'It could not be sent.';
}

const changedUnderneath = (error: unknown) => isApiError(error) && (error.status === 404 || error.status === 409);

/** What sending needs of the store and the cache, whatever the family of the threads. */
interface Writes {
  getState: () => Pick<CommentsState<unknown, unknown>, 'noun' | 'drafts' | 'write' | 'discard' | 'say' | 'markGone'>;
}
type Reads = Pick<CommentCache<unknown>, 'refresh'>;

/** After a 404 or a 409 the thread on screen is old. */
async function readAgain(store: Writes, cache: Reads, threadId: string) {
  try {
    if (!(await cache.refresh(threadId))) store.getState().markGone(threadId);
  } catch {
    // The next hint or focus reads it.
  }
}

interface Sending<T> {
  store: Writes;
  cache: Reads;
  draft: string;
  /** The thread the write is on; none for a new one. */
  threadId?: string;
  /** What the server is asked, without the key. */
  request: unknown;
  run: (key: string) => Promise<T>;
  done: (answer: T) => unknown;
}

/** Sends one draft. A failure keeps its text, and the same request goes again under the same key. */
export async function sendDraft<T>({ store, cache, draft, threadId, request, run, done }: Sending<T>): Promise<void> {
  const before = store.getState().drafts[draft];
  if (before?.sending) return;
  const asked = JSON.stringify(request);
  const sent = before?.sent?.request === asked ? before.sent : { request: asked, key: randomUuid() };
  store.getState().write(draft, { sending: true, error: null, sent });
  let answer: T;
  try {
    answer = await run(sent.key);
  } catch (error) {
    store.getState().write(draft, { sending: false, error: refusal(error, store.getState().noun) });
    if (threadId && changedUnderneath(error)) await readAgain(store, cache, threadId);
    return;
  }
  store.getState().discard(draft);
  try {
    await done(answer);
  } catch {
    // It was taken. The next hint or focus reads the thread.
  }
}

/** A resolve, a reopen or a delete: nothing typed to keep, so what happened is said above the list. */
export async function change(store: Writes, cache: Reads, threadId: string, run: () => Promise<unknown>) {
  store.getState().say(null);
  try {
    await run();
  } catch (error) {
    store.getState().say(refusal(error, store.getState().noun));
    if (changedUnderneath(error)) await readAgain(store, cache, threadId);
  }
}
