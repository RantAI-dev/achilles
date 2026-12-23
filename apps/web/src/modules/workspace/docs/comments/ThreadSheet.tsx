// Below the wide layout there is no list beside the text, so a thread chosen there opens by itself.
import React, { useMemo } from 'react';
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { useMediaQuery } from '../../../../lib/useMediaQuery';
import type { DocPartProps } from '../editor/parts';
import { commentsStore } from './commentsStore';
import { ThreadCard } from './ThreadCard';
import { useChosenThread, useComments } from './useCommentThreads';
import { usePlaces } from './usePlaces';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';

export const ThreadSheet: React.FC<DocPartProps & { threads: readonly CommentThreadResponse[] }> = (props) => {
  const { assetId, session, editor, snapshot, threads } = props;
  const { selected, select } = useComments(commentsStore(session));
  const wide = useMediaQuery('(min-width: 1024px)');
  // From the list, the thread is already in front of the person.
  const id = !wide && selected && selected.from !== 'rail' ? selected.id : null;
  const thread = useChosenThread(assetId, id, threads);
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
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {thread && (
            <ThreadCard
              assetId={assetId}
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
