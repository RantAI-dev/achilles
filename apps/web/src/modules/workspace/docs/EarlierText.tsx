// Text of an earlier page of the tab that never reached its document: offered back to read, copy or
// discard, and never put into a document by itself. The Drive loads it, so no yjs or Tiptap here.
import React, { useMemo, useState } from 'react';
import { LiveNotice } from '../../../components/live-status/LiveNotice';
import { LiveRecoveryDialog } from '../../../components/live-status/LiveRecoveryDialog';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import type { DocSnapshot } from '../../../lib/docSync/types';
import { blocksToText } from './blocksToText';
import { discardText, earlierText, type StoredText } from './storedText';
import { blocks } from './PmContent';

const when = (savedAt: number) =>
  new Date(savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The entries of earlier pages, read again after one is discarded. */
export function useEarlierText(userId: string) {
  const [discards, setDiscards] = useState(0);
  const texts = useMemo(() => earlierText(userId), [userId, discards]);
  return { texts, reread: () => setDiscards((n) => n + 1) };
}

export const EarlierTextNotice: React.FC<{
  /** The entries of one document, newest first. */
  texts: StoredText[];
  /** The line, given when the newest was saved. */
  message: (time: string) => string;
  onDiscarded: () => void;
  /** Where focus goes after the last entry, and its buttons with it, are gone. */
  focusWhenGone?: () => HTMLElement | null;
}> = ({ texts, message, onDiscarded, focusWhenGone }) => {
  const [open, setOpen] = useState<'show' | 'discard' | null>(null);
  if (texts.length === 0) return null;
  const [newest] = texts;
  const time = when(newest.entry.savedAt);
  // The dialog of a live session's recovery, which reads nothing but the copy.
  const copy = open === 'show' ? { blocks: texts.flatMap((text) => text.blocks), deletionsLost: false } : null;
  return (
    <>
      <LiveNotice text={message(time)}>
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen('show')}>
          Show
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen('discard')}>
          Discard
        </Button>
      </LiveNotice>
      <LiveRecoveryDialog
        snapshot={{ recovery: copy } as DocSnapshot}
        noun="document"
        getText={() => texts.map((text) => blocksToText(text.blocks)).join('\n\n')}
        onDone={() => setOpen(null)}
      >
        {texts.map((text, index) => (
          <section key={index} className="space-y-3">
            <h3 className="text-xs font-medium text-muted-foreground">{when(text.entry.savedAt)}</h3>
            {blocks(text.blocks, text.entry.assetId)}
          </section>
        ))}
      </LiveRecoveryDialog>
      <Dialog open={open === 'discard'} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent
          title="Discard unsaved text?"
          description={`The text from ${time} is deleted for good.`}
          showCloseButton={false}
          className="max-w-sm overflow-hidden"
          finalFocus={() => (texts.length === 1 && focusWhenGone?.()) || true}
        >
          <div className="flex items-center justify-end gap-2 bg-muted/40 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" autoFocus onClick={() => setOpen(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => {
                discardText(newest.entry);
                setOpen(null);
                onDiscarded();
              }}
            >
              Discard
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

/** The banner above the text of one document. */
export const DocEarlierText: React.FC<{
  userId: string;
  assetId: string;
  focusWhenGone: () => HTMLElement | null;
}> = ({ userId, assetId, focusWhenGone }) => {
  const { texts, reread } = useEarlierText(userId);
  return (
    <EarlierTextNotice
      texts={texts.filter((text) => text.entry.assetId === assetId)}
      message={(time) => `Text from ${time} was not saved.`}
      onDiscarded={reread}
      focusWhenGone={focusWhenGone}
    />
  );
};
