import { useCallback, useMemo, useState } from 'react';
import { BuzzDialog } from './BuzzDialog';
import type { Buzz, BuzzTarget, MentionCandidate } from './mentionBuzzTypes';
import { useBuzzActions, useBuzzReceipts, usePendingBuzzes } from './state/useBuzz';

const NO_RECEIPTS = { buzzes: [] as readonly Buzz[], loading: false, open: false };

/**
 * Buzz wiring for the open room: the pending buzzes addressed to the viewer in this room, the buzz
 * dialog, and the receipts of the one message whose receipt popover is open (receipts load only
 * while a popover is open, docs/chat.md "Client rules").
 */
export function useRoomBuzz(conversationId: string, candidates: readonly MentionCandidate[]) {
  const { buzz } = useBuzzActions(conversationId);
  const { pending, acknowledge } = usePendingBuzzes();
  const [buzzFor, setBuzzFor] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [receiptsFor, setReceiptsFor] = useState<string | null>(null);
  const receipts = useBuzzReceipts(conversationId, receiptsFor ?? '', receiptsFor !== null);

  const roomPending = useMemo(
    () => pending.filter((p) => p.conversationId === conversationId),
    [pending, conversationId]
  );

  const getBuzzReceipts = useCallback(
    (messageId: string) =>
      messageId === receiptsFor
        ? { buzzes: receipts.buzzes, loading: receipts.loading, open: true }
        : NO_RECEIPTS,
    [receiptsFor, receipts.buzzes, receipts.loading]
  );

  const onBuzzReceiptsOpenChange = useCallback((messageId: string, open: boolean) => {
    setReceiptsFor((current) => (open ? messageId : current === messageId ? null : current));
  }, []);

  const handleBuzz = async (target: BuzzTarget): Promise<unknown> => {
    if (!buzzFor) return undefined;
    setSubmitting(true);
    try {
      const sent = await buzz(buzzFor, target);
      // Returning false keeps the dialog open with the selection (BuzzDialog honors it); a
      // failed buzz must not close itself.
      return sent;
    } finally {
      setSubmitting(false);
    }
  };

  const dialog = (
    <BuzzDialog
      open={buzzFor !== null}
      onOpenChange={(open) => {
        if (!open) setBuzzFor(null);
      }}
      candidates={candidates}
      submitting={submitting}
      onBuzz={handleBuzz}
    />
  );

  return {
    roomPending,
    acknowledge: (messageId: string) => acknowledge(conversationId, messageId),
    listProps: { onBuzz: setBuzzFor, getBuzzReceipts, onBuzzReceiptsOpenChange },
    dialog,
  };
}
