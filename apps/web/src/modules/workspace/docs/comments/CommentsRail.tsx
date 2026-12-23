// The list beside the text: the open threads in the order of the text, or the resolved ones.
import React, { useEffect, useMemo, useRef } from 'react';
import { threadRows, useThreadList } from '../../../../api/queries/useDocComments';
import { Button } from '../../../../components/ui/button';
import { SegmentedControl } from '../../../../components/ui/SegmentedControl';
import type { DocPartProps } from '../editor/parts';
import { scrollToText } from './commentMarks';
import { commentsStore } from './commentsStore';
import { ThreadCard } from './ThreadCard';
import {
  deletedWithReply,
  useCanComment,
  useChosenThread,
  useComments,
  useOpenThreads,
} from './useCommentThreads';
import { inTextOrder, usePlaces } from './usePlaces';

const TABS = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
] as const;

/** Below the wide layout the list is in a sheet, and closing it leaves the person at the text. */
function useReturnToTextOnClose(editor: DocPartProps['editor']) {
  const list = useRef<HTMLElement>(null);
  const latest = useRef(editor);
  latest.current = editor;
  useEffect(() => {
    const element = list.current;
    return () => {
      if (window.matchMedia?.('(min-width: 1024px)').matches) return;
      // After the sheet has given the focus back to its button.
      setTimeout(() => {
        const now = latest.current;
        if (!element?.isConnected && !now.isDestroyed) now.view.dom.focus({ preventScroll: true });
      }, 50);
    };
  }, []);
  return list;
}

const List: React.FC<DocPartProps> = ({ assetId, session, editor, snapshot }) => {
  const store = commentsStore(session);
  const state = useComments(store);
  const { tab, selected, notice, gone, setTab, select } = state;
  const section = useReturnToTextOnClose(editor);
  const open = useOpenThreads(assetId);
  const resolved = useThreadList(assetId, 'resolved', tab === 'resolved');
  const resolvedThreads = useMemo(() => threadRows(resolved.data), [resolved.data]);
  const query = tab === 'open' ? open : resolved;
  const all = useMemo(() => [...open.threads, ...resolvedThreads], [open.threads, resolvedThreads]);
  const chosen = useChosenThread(assetId, selected?.id ?? null, all, gone);
  const rows = useMemo(() => {
    const own = tab === 'open' ? open.threads : resolvedThreads;
    // The chosen one, should no page read so far hold it, and deleted ones with a reply still typed.
    const more = [...(chosen ? [chosen] : []), ...deletedWithReply(state)].filter(
      (thread) => thread.isResolved === (tab === 'resolved') && !own.some((t) => t.id === thread.id),
    );
    return more.length > 0 ? [...own, ...new Map(more.map((thread) => [thread.id, thread])).values()] : own;
  }, [tab, open.threads, resolvedThreads, chosen, state.drafts, gone]);
  const places = usePlaces(editor, rows, snapshot.generation);

  const choose = (id: string) => {
    select(id, 'rail');
    const range = places.get(id);
    if (range) scrollToText(editor, id, range);
  };

  return (
    <section ref={section} aria-label="Comments" className="flex flex-col gap-3 p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Comments</h2>
        <SegmentedControl ariaLabel="Which comments" size="sm" value={tab} onValueChange={setTab} options={TABS} />
      </div>
      {notice && (
        <p role="alert" className="rounded-md border border-border bg-muted px-3 py-2 text-xs">
          {notice}
        </p>
      )}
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
        <p className="text-xs text-muted-foreground">
          {tab === 'open' ? 'No comments yet. Select some text to add one.' : 'No resolved comments.'}
        </p>
      )}
      <ul className="flex flex-col gap-3">
        {inTextOrder(rows, places).map((thread) => (
          <li key={thread.id}>
            <ThreadCard
              assetId={assetId}
              store={store}
              thread={thread}
              place={places.get(thread.id)}
              chosen={selected?.id === thread.id ? selected.from : null}
              onChoose={() => choose(thread.id)}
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
};

export const CommentsRail: React.FC<DocPartProps> = (props) =>
  useCanComment(props.snapshot) ? <List {...props} /> : null;
