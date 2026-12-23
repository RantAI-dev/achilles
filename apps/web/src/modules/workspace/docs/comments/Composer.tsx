// The form of a new comment: a card under its text, or a sheet on a phone.
import React, { useLayoutEffect, useRef, useState } from 'react';
import { useCommentCache } from '../../../../api/queries/useDocComments';
import { useCommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { Button } from '../../../../components/ui/button';
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { useIsPhone } from '../../../../lib/phone';
import type { DocPartProps } from '../editor/parts';
import { sendDraft } from './actions';
import { anchorSelection, type AnchorDraft, type TextRange } from './anchors';
import { CommentForm } from './CommentForm';
import { commentsStore, NEW_DRAFT, type Named } from './commentsStore';
import { placeUnder } from './placeUnder';
import { useSelectionChanges } from './usePlaces';

/** Puts the form away and leaves the person at the text. What was typed stays for the next one. */
function closeComposer({ session, editor }: DocPartProps): void {
  commentsStore(session).getState().compose(null);
  if (!editor.isDestroyed) editor.view.dom.focus({ preventScroll: true });
}

/** Gives the comment up. */
function discardComposer(props: DocPartProps): void {
  commentsStore(props.session).getState().discard(NEW_DRAFT);
  closeComposer(props);
}

const Form: React.FC<DocPartProps & { composer: AnchorDraft; range: TextRange | null }> = (props) => {
  const { assetId, session, editor, snapshot, composer, range } = props;
  const store = commentsStore(session);
  const cache = useCommentCache(assetId);
  const writes = useCommentWrites(assetId);
  useSelectionChanges(editor);
  const generation = snapshot.generation;
  const chosen = range || generation === null ? null : anchorSelection(editor.state, generation);

  const send = (body: string, mentions: readonly Named[]) => {
    if (generation === null) return;
    const request = {
      anchor: composer.anchor,
      generation,
      quotedText: composer.quotedText,
      body,
      mentionUserIds: mentions.filter((m) => body.includes(`@${m.displayName}`)).map((m) => m.id),
    };
    void sendDraft({
      store,
      cache,
      draft: NEW_DRAFT,
      request,
      run: (key) => writes.createThread(request, key),
      done: (thread) => {
        cache.upsert(thread);
        const state = store.getState();
        state.compose(null);
        state.setTab('open');
        state.select(thread.id, 'rail');
        if (!editor.isDestroyed) editor.view.dom.focus({ preventScroll: true });
      },
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <p className="line-clamp-3 border-l-2 border-primary/50 pl-2 text-xs text-muted-foreground">
        {composer.quotedText}
      </p>
      {!range && (
        <div className="flex flex-col items-start gap-1 text-xs">
          <p>The text changed. Select the text again.</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!chosen}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => chosen && store.getState().compose(chosen)}
          >
            Use the selected text
          </Button>
        </div>
      )}
      <CommentForm
        assetId={assetId}
        store={store}
        draft={NEW_DRAFT}
        label="Comment"
        submitLabel="Comment"
        autoFocus
        disabled={!range}
        onSubmit={send}
        onCancel={() => discardComposer(props)}
      />
    </div>
  );
};

export const Composer: React.FC<DocPartProps & { composer: AnchorDraft; range: TextRange | null }> = (props) => {
  const { session, editor, range, composer } = props;
  const phone = useIsPhone();
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<React.CSSProperties>({});
  const store = commentsStore(session);
  // Placed once for each choice of text: a card that follows the typing of others would move under the hand.
  useLayoutEffect(() => {
    if (!phone) setAt(placeUnder(card.current, editor, range?.to));
  }, [phone, editor, composer]);

  const close = () => closeComposer(props);
  if (phone) {
    // A swipe or Back is too easy a way to lose a comment: only Cancel gives it up.
    return (
      <SheetDialog open onOpenChange={(open) => !open && close()}>
        <SheetDialogContent title="New comment" description="A comment on the chosen text." closeLabel="Close">
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <Form {...props} />
          </div>
        </SheetDialogContent>
      </SheetDialog>
    );
  }
  return (
    <div
      ref={card}
      role="dialog"
      aria-label="New comment"
      style={at}
      onKeyDown={(event) => {
        // With text in the field, Escape would throw it away.
        if (event.key === 'Escape' && !store.getState().drafts[NEW_DRAFT]?.text) close();
      }}
      className="absolute z-20 w-80 max-w-[calc(100%-1rem)] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg"
    >
      <Form {...props} />
    </div>
  );
};
