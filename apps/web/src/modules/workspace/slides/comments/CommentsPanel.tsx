// The threads of a deck in the order of its slides: the open ones, or the resolved ones.
import { useId } from 'react';
import { useStore } from 'zustand';
import type { SlideThreadResponse } from '../../../../api/clients/docComments';
import { slideThreadHooks, threadRows } from '../../../../api/queries/useDocComments';
import { Button } from '../../../../components/ui/button';
import { StatusTabs } from '../../docs/comments/StatusTabs';
import { Card } from '../../docs/comments/ThreadCard';
import { deletedWithReply } from '../../docs/comments/useCommentThreads';
import type { DeckReading } from '../model/deckModel';
import type { SlideAnchor } from './places';
import { SLIDE_CARDS } from './slideThreads';
import { Unsent } from './Unsent';
import type { DeckComments } from './useDeckComments';
import { useOrdered } from './useOrdered';

export interface PanelProps {
  assetId: string;
  comments: DeckComments;
  model: DeckReading;
  /** Counts the changes of the deck. */
  version: number;
  /** The draft whose form is on screen. */
  onScreen: string | null;
  onResume: (anchor: SlideAnchor) => void;
  /** A card was chosen: the screen goes to its place. */
  onChoose: (thread: SlideThreadResponse) => void;
}

export function CommentsPanel({ assetId, comments, model, version, onScreen, onResume, onChoose }: PanelProps) {
  const { store, open } = comments;
  const state = useStore(store);
  const { tab, selected, notice, gone, setTab, select } = state;
  const resolved = slideThreadHooks.useThreadList(assetId, 'resolved', tab === 'resolved');
  const query = tab === 'open' ? open : resolved;
  const own = tab === 'open' ? open.threads : threadRows(resolved.data);
  const chosenId = selected?.id ?? null;
  const listed = [...open.threads, ...threadRows(resolved.data)].find((thread) => thread.id === chosenId);
  // Chosen at a mark or from a notification, it may be on no page read so far.
  const alone = slideThreadHooks.useThread(assetId, chosenId !== null && !listed && !gone.has(chosenId) ? chosenId : null);
  // Besides: the chosen one, and deleted ones with a reply still typed.
  const more = [...(alone.data ? [alone.data] : []), ...deletedWithReply(state)].filter(
    (thread) => thread.isResolved === (tab === 'resolved') && !own.some((each) => each.id === thread.id),
  );
  const rows = [...new Map([...own, ...more].map((thread) => [thread.id, thread])).values()];
  const listId = useId();
  const ordered = useOrdered(rows, model.slides(), model.page, version);

  return (
    <section aria-label="Comments" className="flex flex-col gap-3 p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Comments</h2>
        <StatusTabs value={tab} onChange={setTab} panel={listId} />
      </div>
      {notice && (
        <p role="alert" className="rounded-md border border-border bg-muted px-3 py-2 text-xs">
          {notice}
        </p>
      )}
      <Unsent store={store} model={model} onScreen={onScreen} onResume={onResume} />
      {query.isError && (
        <p className="text-xs text-destructive">
          Comments could not be loaded.{' '}
          <button type="button" className="underline" onClick={() => void query.refetch()}>
            Try again
          </button>
        </p>
      )}
      {query.isPending && <p className="text-xs text-muted-foreground">Loading comments…</p>}
      {query.isSuccess && rows.length === 0 && (
        <p className="text-xs text-muted-foreground">{tab === 'open' ? 'No comments yet.' : 'No resolved comments.'}</p>
      )}
      <ul id={listId} className="flex flex-col gap-3">
        {ordered.map(({ thread, where, gone: lost }) => (
          <li key={thread.id}>
            <Card
              of={SLIDE_CARDS}
              assetId={assetId}
              store={store}
              thread={thread}
              chosen={chosenId === thread.id ? selected!.from : null}
              onChoose={() => {
                select(thread.id, 'rail');
                onChoose(thread);
              }}
              about={
                <>
                  <span className="block font-medium text-foreground">{where}</span>
                  {thread.quotedText && <span className="line-clamp-2">{thread.quotedText}</span>}
                </>
              }
              showLabel={`Show ${where}`}
              aboutClass="line-clamp-none"
              note={lost}
            />
          </li>
        ))}
      </ul>
      {tab === 'resolved' && resolved.hasNextPage && (
        <Button type="button" variant="ghost" size="sm" onClick={() => void resolved.fetchNextPage()}>
          Show more
        </Button>
      )}
    </section>
  );
}
