import React, { useEffect, useState } from 'react';
import { AlertCircle, Loader2, RotateCcw } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useRoomArchived } from './ArchivedRoom';
import { BUBBLE_ENTER_SELF_CLASS } from './MessageBubble';
import { VoiceFrame } from './OutgoingVoiceBubble';
import { QuoteBlock } from './QuoteBlock';
import type { QuotedMessage } from '../../api/clients/chat';
import type { PendingMessage } from './state/messageLog';
import { sentVoice } from './state/voiceOutbox';
import { hasPendingEntered, markPendingEntered } from './state/pendingEnter';

interface PendingMessageBubbleProps {
  conversationId: string;
  pending: PendingMessage;
  onRetry: (key: string) => void;
  /** Resolves the quoted sender's name while the send is still pending. */
  nameOf?: (userId: string) => string;
  onQuotedClick?: (quoted: QuotedMessage) => void;
}

export const PendingMessageBubble: React.FC<PendingMessageBubbleProps> = ({
  conversationId,
  pending,
  onRetry,
  nameOf,
  onQuotedClick,
}) => {
  const isFailed = pending.status === 'failed';
  // An archived room refuses the send again, so a failed message there has nothing to retry.
  const archived = useRoomArchived();
  // It stood in the timeline while uploading, so it takes that bubble's place without an entrance.
  const voice = pending.body ? undefined : sentVoice(pending.attachmentIds[0]);
  // Animates on the first mount for this client key only; a remount after a room switch stays still.
  const [animateEnter] = useState(() => !voice && !hasPendingEntered(conversationId, pending.key));
  useEffect(() => {
    markPendingEntered(conversationId, pending.key);
  }, [conversationId, pending.key]);
  const body =
    pending.body ||
    (pending.attachmentIds.length > 0
      ? `${pending.attachmentIds.length} attachment${pending.attachmentIds.length === 1 ? '' : 's'}`
      : '');
  // The quote summary was built from the target message at send time (W2-17); a retry shows it too.
  const quoted = pending.quoted ?? null;
  const quotedSenderName =
    quoted?.isAvailable && nameOf ? nameOf(quoted.senderId ?? '') || undefined : undefined;
  const quotedJump =
    quoted && quoted.isAvailable && onQuotedClick ? () => onQuotedClick(quoted) : undefined;

  return (
    <div className="flex flex-col items-end gap-1">
      <div
        data-testid="pending-message-bubble"
        data-enter-animation={animateEnter ? 'true' : 'false'}
        className={`${animateEnter ? BUBBLE_ENTER_SELF_CLASS : ''} max-w-[min(85%,520px)] lg:@min-[720px]/timeline:max-w-[min(calc(100%-11.5rem),520px)] rounded-2xl px-[13px] py-2 text-[14.5px] leading-[1.55] whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${
          isFailed
            ? 'border border-rose-500/35 bg-rose-500/10 text-foreground'
            : voice
              ? 'bg-bubble-own text-foreground px-[13px]'
              : 'bg-bubble-own text-foreground opacity-75'
        }`}
      >
        {quoted && <QuoteBlock quoted={quoted} senderName={quotedSenderName} onJump={quotedJump} />}
        {voice ? <VoiceFrame {...voice} busy={!isFailed} /> : body}
      </div>

      <div className="flex items-center gap-2 pr-0.5">
        {isFailed ? (
          <>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 dark:text-rose-400">
              <AlertCircle className="h-3.5 w-3.5" />
              Failed to send
            </span>
            {pending.retryable && !archived && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onRetry(pending.key)}
                className="h-6 px-2 text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                Retry
              </Button>
            )}
          </>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            Sending…
          </span>
        )}
      </div>
    </div>
  );
};
