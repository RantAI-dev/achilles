// The form of a new comment: a card under its object, or a sheet on a phone.
import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { useStore } from 'zustand';
import type { CreateSlideThreadRequest } from '../../../../api/clients/docComments';
import { slideThreadHooks } from '../../../../api/queries/useDocComments';
import { useSlideCommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { mentionIds, namedIn, sendDraft } from '../../docs/comments/actions';
import { CommentForm } from '../../docs/comments/CommentForm';
import type { Named } from '../../docs/comments/commentsStore';
import { draftAt, type SlideAnchor } from './places';
import type { SlideCommentsStore } from './slideThreads';

interface Props {
  assetId: string;
  store: SlideCommentsStore;
  anchor: SlideAnchor;
  /** "Slide 3", "Text box on slide 3". */
  where: string;
  /** The slide or the object is gone: the words can only be copied or given up. */
  lost: boolean;
  phone: boolean;
  /** Where the card stands in the page's own pixels. */
  style: CSSProperties;
  /** Leaves the person where they were. */
  back: () => void;
}

/** Forms that have had the focus: one that is only seen again leaves the focus where it is. */
const focused = new WeakSet<SlideAnchor>();

export function Composer({ assetId, store, anchor, where, lost, phone, style, back }: Props) {
  const draft = draftAt(anchor);
  const cache = slideThreadHooks.useCommentCache(assetId);
  const writes = useSlideCommentWrites(assetId);
  const card = useRef<HTMLDivElement>(null);
  const empty = useStore(store, (state) => !state.drafts[draft]?.text);
  // Asked for again, the form takes the focus again.
  useLayoutEffect(() => {
    if (focused.has(anchor)) return;
    focused.add(anchor);
    card.current?.querySelector('textarea')?.focus();
  }, [anchor]);

  const close = () => {
    store.getState().compose(null);
    back();
  };
  const send = (body: string, mentions: readonly Named[]) => {
    const request: CreateSlideThreadRequest = {
      anchor: { pageId: anchor.pageId, ...(anchor.elementId === null ? {} : { elementId: anchor.elementId }) },
      ...(anchor.quotedText === null ? {} : { quotedText: anchor.quotedText }),
      body,
      mentionUserIds: mentionIds(namedIn(body, mentions)),
    };
    void sendDraft({
      store,
      cache,
      draft,
      request,
      run: (key) => writes.createThread(request, key),
      done: (thread) => {
        cache.upsert(thread);
        const state = store.getState();
        // The person may have gone on to another place while it was on its way.
        if (!state.composer || draftAt(state.composer) !== draft) return;
        state.compose(null);
        state.setTab('open');
        state.select(thread.id, 'rail');
        back();
      },
    });
  };

  const form = (
    <div ref={card} className="flex flex-col gap-2">
      <p data-where="" className="text-sm font-medium">
        {where}
      </p>
      {anchor.quotedText && <p className="line-clamp-3 border-l-2 border-primary/50 pl-2 text-xs text-muted-foreground">{anchor.quotedText}</p>}
      {lost && <p className="text-xs text-muted-foreground">It can no longer be sent. Copy your words or cancel.</p>}
      <CommentForm
        assetId={assetId}
        family="slides"
        store={store}
        draft={draft}
        keep={{ anchor }}
        disabled={lost}
        label="Comment"
        submitLabel="Comment"
        onSubmit={send}
        onCancel={() => {
          store.getState().discard(draft);
          close();
        }}
      />
    </div>
  );

  if (phone) {
    // A swipe or Back is too easy a way to lose a comment: only Cancel gives it up.
    return (
      <SheetDialog open onOpenChange={(open) => !open && close()}>
        <SheetDialogContent title="New comment" description="A comment on this deck." closeLabel="Close">
          <div className="min-h-0 flex-1 overflow-y-auto p-4">{form}</div>
        </SheetDialogContent>
      </SheetDialog>
    );
  }
  return (
    <div
      role="dialog"
      aria-label="New comment"
      style={style}
      onKeyDown={(event) => {
        // With text in the field, Escape would throw it away.
        if (event.key === 'Escape' && empty) {
          event.stopPropagation();
          close();
        }
      }}
      className="absolute z-20 w-80 rounded-lg border border-border bg-popover p-3 text-left text-popover-foreground shadow-lg"
    >
      {form}
    </div>
  );
}
