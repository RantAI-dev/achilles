import React, { useMemo, useState } from 'react';
import { Pin, Zap } from 'lucide-react';
import type { ConversationKind, Member, QuotedMessage } from '../../api/clients/chat';
import { BubbleAttachment } from './BubbleAttachment';
import { BuzzReceipts } from './BuzzReceipts';
import { busyIndexesFor, CardMessage } from './CardMessage';
import { chatFeatures } from './chatFeatures';
import { formatFullDateTime, formatMessageTime } from './chatHelpers';
import { MessageContextMenu } from './MessageContextMenu';
import { MessageHoverToolbar } from './MessageHoverToolbar';
import { MessageText } from './MessageText';
import { QuoteBlock } from './QuoteBlock';
import { pendingEnterElapsed } from './state/pendingEnter';
import type { Buzz, ChatMessage } from './mentionBuzzTypes';
import { ReactionBar } from './ReactionBar';
import { ReadIndicator } from './ReadIndicator';
import { readState } from './state/messageGroups';
import { SystemMessageRow } from './SystemMessageRow';
import { ThreadSummary } from './ThreadSummary';

export type BubblePosition = 'single' | 'first' | 'middle' | 'last';

const OWN_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl',
  first: 'rounded-2xl rounded-br-[4px]',
  middle: 'rounded-2xl rounded-tr-[4px] rounded-br-[4px]',
  last: 'rounded-2xl rounded-tr-[4px]',
};

const OTHER_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl',
  first: 'rounded-2xl rounded-bl-[4px]',
  middle: 'rounded-2xl rounded-tl-[4px] rounded-bl-[4px]',
  last: 'rounded-2xl rounded-tl-[4px]',
};

interface MessageBubbleProps {
  conversationId: string;
  conversationKind: ConversationKind;
  message: ChatMessage;
  isSelf: boolean;
  position: BubblePosition;
  members: readonly Member[];
  timeZone: string;
  showTimestamp?: boolean;
  selfUserId?: string;
  canReply?: boolean;
  canPin?: boolean;
  canBuzz?: boolean;
  nameOf?: (userId: string) => string;
  /** `@handle`s of the user groups a message mentions, for the group chips (W2-12). */
  groupHandleOf?: (groupId: string) => string | null;
  isHighlighted?: boolean;
  onOpenThread?: (messageId: string) => void;
  /** Quote this message in the composer's reply bar (W2-17). */
  onQuoteReply?: (message: ChatMessage) => void;
  /** Jump to the message a quote block on this bubble points at. */
  onQuotedClick?: (quoted: QuotedMessage) => void;
  onToggleReaction?: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin?: (messageId: string, pinned: boolean) => void;
  onBuzz?: (messageId: string) => void;
  buzzes?: readonly Buzz[];
  buzzesLoading?: boolean;
  buzzReceiptsOpen?: boolean;
  onBuzzReceiptsOpenChange?: (messageId: string, open: boolean) => void;
  /** True only for live arrivals (own send or socket); history and pagination never set it. */
  animateEnter?: boolean;
  /** Busy card actions across the list, keyed by `cardActionKey`. */
  busyActionKeys?: ReadonlySet<string>;
  onCardAction?: (messageId: string, index: number, actionId: string, value: unknown) => void;
}

/** 180 ms ease-out enter for live arrivals. The duration goes on the animation, not on the transition-duration that the bubble's shadow transition uses. */
export const BUBBLE_ENTER_CLASS =
  'animate-in fade-in slide-in-from-bottom-[6px] animation-duration-[180ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:animate-none';
/** Own bubbles may also rise from scale 0.98 (docs/chat.md client rules). */
export const BUBBLE_ENTER_SELF_CLASS = `${BUBBLE_ENTER_CLASS} zoom-in-[0.98]`;

export const MessageBubble: React.FC<MessageBubbleProps> = ({
  conversationId,
  conversationKind,
  message,
  isSelf,
  position,
  members,
  timeZone,
  showTimestamp = false,
  selfUserId = '',
  canReply,
  canPin = true,
  canBuzz = true,
  nameOf,
  groupHandleOf,
  isHighlighted = false,
  onOpenThread,
  onQuoteReply,
  onQuotedClick,
  onToggleReaction,
  onTogglePin,
  onBuzz,
  buzzes = [],
  buzzesLoading = false,
  buzzReceiptsOpen: controlledReceiptsOpen,
  onBuzzReceiptsOpenChange,
  animateEnter = false,
  busyActionKeys,
  onCardAction,
}) => {
  const [uncontrolledReceiptsOpen, setUncontrolledReceiptsOpen] = useState(false);
  // An own sent bubble that replaced its pending bubble carries on that bubble's enter animation.
  const [continuedEnterMs] = useState(() => (isSelf ? pendingEnterElapsed(message.id) : null));
  const enters = animateEnter || continuedEnterMs !== null;

  const messageKind = message.kind ?? 'text';
  const reactions = message.reactions ?? [];
  const replyCount = message.replyCount ?? 0;
  const isTopLevel = (message.threadRootId ?? null) === null;
  const isPinned = Boolean(message.pinnedAt);
  const isBuzzed = Boolean(message.buzzedAt);

  const selectedEmojis = useMemo(() => {
    const set = new Set<string>();
    if (!selfUserId) return set;
    for (const r of reactions) {
      if (r.userIds.includes(selfUserId)) set.add(r.emoji);
    }
    return set;
  }, [reactions, selfUserId]);

  if (messageKind === 'system') {
    return <SystemMessageRow message={message} isHighlighted={isHighlighted} selfUserId={selfUserId} />;
  }

  const receiptsOpen =
    controlledReceiptsOpen !== undefined ? controlledReceiptsOpen : uncontrolledReceiptsOpen;
  const handleReceiptsOpenChange = (next: boolean) => {
    if (controlledReceiptsOpen === undefined) {
      setUncontrolledReceiptsOpen(next);
    }
    onBuzzReceiptsOpenChange?.(message.id, next);
  };

  const radiusClass = isSelf ? OWN_RADIUS[position] : OTHER_RADIUS[position];
  const toneClass = isSelf
    ? 'bg-primary/12 border border-primary/15 dark:bg-primary/20 dark:border-primary/25'
    : 'bg-muted border border-border/60';
  const ringClass = isHighlighted
    ? 'ring-2 ring-primary/60'
    : isBuzzed
      ? 'ring-1 ring-amber-500/35'
      : isPinned
        ? 'ring-1 ring-amber-500/25'
        : '';

  const receipt = isSelf
    ? readState({ seq: message.seq, senderId: message.senderId }, conversationKind, members)
    : null;
  const showReceipt = Boolean(receipt && receipt.total > 0);

  const pinnedByName = message.pinnedBy
    ? (nameOf?.(message.pinnedBy)?.trim() || 'Former member')
    : 'Member';

  const timestampNode = showTimestamp ? (
    <span
      title={formatFullDateTime(message.createdAt, timeZone)}
      className="shrink-0 pb-0.5 text-[11px] font-mono text-muted-foreground tabular-nums select-none"
    >
      {formatMessageTime(message.createdAt, timeZone)}
    </span>
  ) : null;

  const allowReply = canReply ?? (isTopLevel && Boolean(onOpenThread));
  const allowQuote = Boolean(onQuoteReply);
  const allowPin = canPin && isTopLevel;
  const allowBuzz = canBuzz && isSelf;
  const quoted = message.quotedMessage ?? null;
  const quotedJump = quoted && quoted.isAvailable && onQuotedClick
    ? () => onQuotedClick(quoted)
    : undefined;

  const urgentMarker = isBuzzed ? (
    isSelf ? (
      <BuzzReceipts
        open={receiptsOpen}
        onOpenChange={handleReceiptsOpenChange}
        buzzes={buzzes}
        loading={buzzesLoading}
        nameOf={nameOf}
        align="end"
        trigger={
          <button
            type="button"
            aria-label="Urgent buzz receipts"
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200 cursor-pointer transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Zap className="h-3 w-3 shrink-0" />
            <span>Urgent</span>
          </button>
        }
      />
    ) : (
      <span
        data-testid="urgent-marker"
        className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
      >
        <Zap className="h-3 w-3 shrink-0" />
        <span>Urgent</span>
      </span>
    )
  ) : null;

  const enterClass = enters ? ` ${isSelf ? BUBBLE_ENTER_SELF_CLASS : BUBBLE_ENTER_CLASS}` : '';
  const bubbleNode = (
    <MessageContextMenu
      message={message}
      onReply={allowQuote ? () => onQuoteReply?.(message) : undefined}
      onReplyInThread={allowReply && onOpenThread ? () => onOpenThread(message.id) : undefined}
    >
      <div
      data-testid="message-bubble"
      data-position={position}
      data-self={isSelf ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      data-buzzed={isBuzzed ? 'true' : 'false'}
      data-enter-animation={enters ? 'true' : 'false'}
      style={continuedEnterMs ? { animationDelay: `-${Math.round(continuedEnterMs)}ms` } : undefined}
      className={`group/bubble relative max-w-[85%] md:max-w-[min(72%,36rem)] px-3.5 py-2 transition-shadow duration-300 ${radiusClass} ${toneClass} ${ringClass}${enterClass}`}
    >
      <MessageHoverToolbar
        isSelf={isSelf}
        messageKind={messageKind}
        canReply={allowReply}
        canQuote={allowQuote}
        canPin={allowPin}
        canBuzz={allowBuzz}
        isPinned={isPinned}
        selectedEmojis={selectedEmojis}
        onReply={allowReply ? () => onOpenThread?.(message.id) : undefined}
        onQuote={allowQuote ? () => onQuoteReply?.(message) : undefined}
        onSelectEmoji={(emoji) => onToggleReaction?.(message.id, emoji, selectedEmojis.has(emoji))}
        onPin={allowPin ? () => onTogglePin?.(message.id, isPinned) : undefined}
        onBuzz={allowBuzz ? () => onBuzz?.(message.id) : undefined}
      />

      {(isPinned || urgentMarker) && (
        <div className="mb-1 flex flex-wrap items-center gap-2">
          {urgentMarker}
          {isPinned && (
            <div className="flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
              <Pin className="h-3 w-3 shrink-0" />
              <span>Pinned by {pinnedByName}</span>
            </div>
          )}
        </div>
      )}

      {quoted && <QuoteBlock quoted={quoted} onJump={quotedJump} />}

      {messageKind === 'card' && message.card ? (
        <CardMessage
          card={message.card}
          selfUserId={selfUserId}
          busyActionIndexes={busyActionKeys ? busyIndexesFor(busyActionKeys, message.id) : undefined}
          onCardAction={(index, actionId, value) => onCardAction?.(message.id, index, actionId, value)}
        />
      ) : (
        message.body && (
          <MessageText
            body={message.body}
            mentionUserIds={message.mentionUserIds}
            mentionGroupIds={message.mentionGroupIds}
            groupHandleOf={groupHandleOf}
            hasMentionAll={message.hasMentionAll}
            selfUserId={selfUserId}
            nameOf={nameOf}
          />
        )
      )}

      {message.attachments.length > 0 && (
        <div className={`${message.body ? 'mt-2' : ''} flex flex-col items-start gap-2`}>
          {message.attachments.map((att) => (
            <BubbleAttachment
              key={att.blobId}
              conversationId={conversationId}
              attachment={att}
            />
          ))}
        </div>
      )}
      </div>
    </MessageContextMenu>
  );

  const showReactions = chatFeatures.reactions && reactions.length > 0;
  const showThreadSummary =
    chatFeatures.threads && isTopLevel && replyCount > 0 && Boolean(onOpenThread);
  const belowBubble =
    showReactions || showThreadSummary ? (
      <div
        className={`flex flex-col gap-1 ${
          isSelf ? `items-end ${showReceipt ? 'pr-[22px]' : ''}` : 'items-start'
        }`}
      >
        {showReactions && (
          <ReactionBar
            reactions={reactions}
            selfUserId={selfUserId}
            nameOf={nameOf}
            align={isSelf ? 'end' : 'start'}
            onToggle={(emoji, reacted) => onToggleReaction?.(message.id, emoji, reacted)}
          />
        )}
        {showThreadSummary && onOpenThread && (
          <ThreadSummary
            replyCount={replyCount}
            lastReplyAt={message.lastReplyAt ?? null}
            timeZone={timeZone}
            onOpen={() => onOpenThread(message.id)}
          />
        )}
      </div>
    ) : null;

  if (isSelf) {
    return (
      <div data-message-id={message.id} className="flex w-full min-w-0 flex-col items-end gap-1">
        <div className="flex w-full min-w-0 items-end justify-end gap-1.5">
          {timestampNode}
          {bubbleNode}
          {showReceipt && receipt && (
            <div className="w-4 shrink-0 flex items-end justify-center pb-0.5">
              <ReadIndicator readers={receipt.readers} total={receipt.total} />
            </div>
          )}
        </div>
        {belowBubble}
      </div>
    );
  }

  return (
    <div data-message-id={message.id} className="flex flex-1 min-w-0 flex-col items-start gap-1">
      <div className="flex w-full min-w-0 items-end justify-start gap-1.5">
        {bubbleNode}
        {timestampNode}
      </div>
      {belowBubble}
    </div>
  );
};
