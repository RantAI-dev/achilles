// Unsent document text and the person signed in: nobody else's stays in the tab, and signing out
// deletes their own, so it asks first.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AppRuntime } from '../api/runtime';
import { CopyButton } from '../components/live-status/CopyButton';
import { Button } from '../components/ui/button';
import { Dialog, DialogContent } from '../components/ui/dialog';
import type { PmNode } from '../lib/docCodec';
import { createUnsentTextStore, tabStorage } from '../lib/docSync/unsentText';
import { blocksToText } from '../modules/workspace/docs/blocksToText';
import { discardAllText, earlierText, storedText } from '../modules/workspace/docs/storedText';

/** Who each runtime was last cleaned for: the sessions it has loaded since are that person's. */
const cleanedFor = new WeakMap<AppRuntime, string>();
/** Runtimes whose sessions could not be ended: they may hold another person's documents. */
const unended = new WeakSet<AppRuntime>();

function dropOthersText(userId: string, runtime: AppRuntime): void {
  if (cleanedFor.get(runtime) !== userId) {
    try {
      // Before the next step: a session that is ended writes what it had not stored yet.
      runtime.loadedDocSessions?.()?.destroyAll();
      cleanedFor.set(runtime, userId);
      unended.delete(runtime);
    } catch {
      // Not marked as done, so it is tried again. Nothing here may keep the person from the app.
      cleanedFor.delete(runtime);
      unended.add(runtime);
    }
  }
  try {
    createUnsentTextStore(tabStorage()).removeOthers(userId);
  } catch {
    // As above.
  }
}

/** The loaded sessions, unless another person's documents may be in them. */
const readableSessions = (runtime: AppRuntime) => (unended.has(runtime) ? null : runtime.loadedDocSessions?.());

/** Holds the app back until nothing of another person is left for it to open or read. */
export function OwnDocumentTextOnly({
  userId,
  runtime,
  children,
}: {
  userId: string;
  runtime: AppRuntime;
  children: ReactNode;
}) {
  // The demo has no sign-in: its personas take turns, and a reload must not drop their text.
  const demo = runtime.config?.mode === 'demo';
  const [doneFor, setDoneFor] = useState<string | null>(null);
  // Not while rendering: React may throw a render away, with the person before still signed in.
  useLayoutEffect(() => {
    if (demo) return;
    dropOthersText(userId, runtime);
    setDoneFor(userId);
  }, [demo, userId, runtime]);
  return demo || doneFor === userId ? children : null;
}

interface Unsaved {
  assetId: string;
  title: string;
}

/** Each source is read on its own: a broken one, or nothing here, may keep a person signed in. */
function orNone<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/** The documents with text that would be lost. It loads nothing. */
function unsavedDocuments(userId: string, runtime: AppRuntime): Unsaved[] {
  const found = new Map<string, string>();
  for (const doc of orNone(() => readableSessions(runtime)?.unsent() ?? [])) found.set(doc.assetId, doc.title);
  for (const { entry } of orNone(() => storedText(userId))) {
    if (!found.has(entry.assetId)) found.set(entry.assetId, entry.title);
  }
  return [...found].map(([assetId, title]) => ({ assetId, title }));
}

/** What the open session of a document holds, or null where there is none to ask. */
function sessionBlocks(userId: string, runtime: AppRuntime, assetId: string, title: string): PmNode[] | null {
  try {
    const sessions = readableSessions(runtime);
    const live = sessions?.unsent().find((doc) => doc.assetId === assetId);
    if (!sessions || !live) return null;
    // The document is in the list, so this is the session it has and no new one.
    const { session, release } = sessions.open(userId, assetId, title);
    const blocks = [...(live.recovery?.blocks ?? []), ...(session.unsentCopy()?.blocks ?? [])];
    release();
    return blocks;
  } catch {
    return null;
  }
}

/** The text of those documents, read at the click: a queued change may not be in the store yet. */
function unsavedText(userId: string, runtime: AppRuntime): string {
  const parts = unsavedDocuments(userId, runtime).map(({ assetId, title }) => {
    const live = sessionBlocks(userId, runtime, assetId, title);
    const blocks: PmNode[] = [...(live ?? [])];
    // What this page stored of an open document is in its session already.
    const stored = live ? earlierText(userId) : storedText(userId);
    for (const text of stored) if (text.entry.assetId === assetId) blocks.push(...text.blocks);
    return { title, text: blocksToText(blocks) };
  });
  const [only] = parts;
  return parts.length === 1 ? only.text : parts.map((part) => `${part.title}\n${part.text}`).join('\n\n');
}

function forget(userId: string, runtime: AppRuntime): void {
  try {
    // First: a session that is ended writes what it had not stored yet.
    runtime.loadedDocSessions?.()?.destroyAll();
  } catch {
    // Nothing here may keep a person signed in who said yes.
  }
  try {
    discardAllText(userId);
  } catch {
    // As above.
  }
}

export function useSignOutQuestion(userId: string, runtime: AppRuntime) {
  /** Null while no question is open. */
  const [asked, setAsked] = useState<{ userId: string; documents: Unsaved[] } | null>(null);
  const reply = useRef<((yes: boolean) => void) | null>(null);
  /** A question is open, or was answered yes: further clicks do nothing. */
  const taken = useRef(false);
  // Of another person's question nothing is drawn, not even before the effect below clears it.
  const documents = asked?.userId === userId ? asked.documents : null;
  const open = documents !== null;

  // A question belongs to the person it was asked for: with another one it is a no.
  useLayoutEffect(
    () => () => {
      const resolve = reply.current;
      reply.current = null;
      taken.current = false;
      setAsked(null);
      resolve?.(false);
    },
    [userId],
  );

  // The documents go on saving behind the question.
  useEffect(() => {
    if (!open) return;
    // Ending the sessions after a yes tells this too, and must not bring the question back.
    const read = () => reply.current && setAsked({ userId, documents: unsavedDocuments(userId, runtime) });
    try {
      return readableSessions(runtime)?.subscribe(read);
    } catch {
      // The question then stays as it was opened.
      return undefined;
    }
  }, [open, userId, runtime]);

  /** Null when nothing would be lost, else the answer. */
  const ask = useCallback((): Promise<boolean> | null => {
    if (taken.current) return Promise.resolve(false);
    const found = unsavedDocuments(userId, runtime);
    if (found.length === 0) return null;
    taken.current = true;
    setAsked({ userId, documents: found });
    return new Promise((resolve) => {
      reply.current = resolve;
    });
  }, [userId, runtime]);

  const answer = (yes: boolean) => {
    const resolve = reply.current;
    if (!resolve) return;
    reply.current = null;
    setAsked(null);
    if (yes) forget(userId, runtime);
    else taken.current = false;
    resolve(yes);
  };

  const question = (
    <Dialog open={open} onOpenChange={(next) => !next && answer(false)}>
      {documents && (
        <DialogContent
          title="Sign out?"
          description={
            documents.length > 0
              ? 'Text in these documents is not saved. Signing out deletes it.'
              : 'All your text is saved now.'
          }
          showCloseButton={false}
          className="max-w-sm overflow-hidden"
        >
          {documents.length > 0 && (
            <ul className="max-h-[30dvh] space-y-1 overflow-y-auto px-5 py-3 text-sm [overflow-wrap:anywhere]">
              {documents.map((doc) => (
                <li key={doc.assetId}>{doc.title}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
            {documents.length > 0 && (
              <CopyButton label="Copy unsaved text" getText={() => unsavedText(userId, runtime)} />
            )}
            <Button type="button" variant="ghost" size="sm" autoFocus onClick={() => answer(false)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => answer(true)}>
              Sign out
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );

  return { ask, question };
}
