// Below the wide layout there is no list beside the text, so a thread chosen there opens by itself.
import React, { useMemo } from 'react';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { useMediaQuery } from '../../../../lib/useMediaQuery';
import type { DocPartProps } from '../editor/parts';
import { commentsStore } from './commentsStore';
import { ThreadCard } from './ThreadCard';
import { deletedWithReply, useChosenThread, useComments } from './useCommentThreads';
import { usePlaces } from './usePlaces';

export const ThreadSheet: React.FC<DocPartProps & { threads: readonly CommentThreadResponse[] }> = (props) => {
  const { assetId, session, editor, snapshot, threads } = props;
  const store = commentsStore(session);
  const state = useComments(store);
  const { selected, select, gone, notice } = state;
  const wide = useMediaQuery('(min-width: 1024px)');
  // From the list, the thread is already in front of the person.
  const id = !wide && selected && selected.from !== 'rail' ? selected.id : null;
  const found = useChosenThread(assetId, id, threads, gone);
  const thread = found ?? deletedWithReply(state).find((t) => t.id === id) ?? null;
  const shown = useMemo(() => (thread ? [thread] : []), [thread]);
  const places = usePlaces(editor, shown, snapshot.generation);
  return (
    <SheetDialog open={thread !== null} onOpenChange={(open) => !open && select(null)}>
      <SheetDialogContent
        title="Comment"
        description="The chosen comment thread."
        closeLabel="Close"
        finalFocus={() => (editor.isDestroyed ? null : editor.view.dom)}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
          {notice && (
            <p role="alert" className="text-xs">
              {notice}
            </p>
          )}
          {thread && (
            <ThreadCard
              assetId={assetId}
              store={store}
              thread={thread}
              place={places.get(thread.id)}
              chosen="rail"
              onChoose={() => {}}
            />
          )}
        </div>
      </SheetDialogContent>
    </SheetDialog>
  );
};
