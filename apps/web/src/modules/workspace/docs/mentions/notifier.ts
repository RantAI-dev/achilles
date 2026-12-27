// Tells the server who was named in the text, once the text with the name is acknowledged.
import type * as Y from 'yjs';
import type { DocSession } from '../../../../lib/docSync/types';
import { isApiError } from '../../../../api/errors';
import { randomUuid } from '../../../../lib/randomUuid';
import { stillNamed } from './mentionSuggest';

const PER_REQUEST = 20;
const RETRY_AFTER_MS = [1000, 4000, 15_000];

interface Pick {
  doc: Y.Doc;
  element: Y.XmlElement;
  userId: string;
}

type Send = (userIds: string[], key: string) => Promise<void>;

/** A refusal stays one; anything else may pass on another try under the same key. */
const worthRetrying = (error: unknown) => !isApiError(error) || error.status === 0 || error.status === 429 || error.status >= 500;

export function createNotifier(session: DocSession, send: Send, onFailed: () => void) {
  let waiting: Pick[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const deliver = async (userIds: string[], key: string, attempt: number): Promise<void> => {
    try {
      await send(userIds, key);
    } catch (error) {
      if (stopped) return;
      if (!worthRetrying(error) || attempt >= RETRY_AFTER_MS.length) return onFailed();
      const timer = setTimeout(() => {
        timers.delete(timer);
        void deliver(userIds, key, attempt + 1);
      }, RETRY_AFTER_MS[attempt]);
      timers.add(timer);
    }
  };

  const check = () => {
    const { doc, unsent, phase } = session.getSnapshot();
    // What was named in a document that was replaced is not in this one.
    waiting = waiting.filter((pick) => pick.doc === doc);
    if (waiting.length === 0 || unsent > 0 || phase !== 'live') return;
    const ids = [...new Set(waiting.filter((p) => stillNamed(p.doc, p.element, p.userId)).map((p) => p.userId))];
    waiting = [];
    for (let i = 0; i < ids.length; i += PER_REQUEST) {
      void deliver(ids.slice(i, i + PER_REQUEST), randomUuid(), 0);
    }
  };
  const unsubscribe = session.subscribe(check);

  return {
    add(element: Y.XmlElement, userId: string) {
      const { doc } = session.getSnapshot();
      if (!doc) return;
      waiting.push({ doc, element, userId });
      check();
    },
    /** The person leaves: what was not sent yet stays unsent. */
    stop() {
      stopped = true;
      unsubscribe();
      for (const timer of timers) clearTimeout(timer);
    },
  };
}

export type Notifier = ReturnType<typeof createNotifier>;
