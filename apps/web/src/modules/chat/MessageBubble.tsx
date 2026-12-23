import React, { useMemo, useState } from 'react';
import { Pin, Zap } from 'lucide-react';
import type { ConversationKind, Member, QuotedMessage } from '../../api/clients/chat';
import { BubbleAttachment } from './BubbleAttachment';
import { BubbleStamp, BubbleStampRoom } from './BubbleStamp';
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
import { sentVoice } from './state/voiceOutbox';
import { readState } from './state/messageGroups';
import { SystemMessageRow } from './SystemMessageRow';
import { ThreadSummary } from './ThreadSummary';
import { ChatMessageWorkLinks, useChatMessageWorkMenu } from './ChatWorkBridge';

export type BubblePosition = 'single' | 'first' | 'middle' | 'last';

const OWN_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl',
  first: 'rounded-2xl rounded-br-[5px]',
  middle: 'rounded-2xl rounded-tr-[5px] rounded-br-[5px]',
  last: 'rounded-2xl rounded-tr-[5px]',
};

// With the avatar under a run, as in WhatsApp and Telegram, the last bubble's tail points at it.
const OWN_TAIL_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl rounded-br-[4px]',
  first: 'rounded-2xl rounded-br-[5px]',
  middle: 'rounded-2xl rounded-tr-[5px] rounded-br-[5px]',
  last: 'rounded-2xl rounded-tr-[5px] rounded-br-[4px]',
};
const OTHER_TAIL_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl rounded-bl-[4px]',
  first: 'rounded-2xl rounded-bl-[5px]',
  middle: 'rounded-2xl rounded-tl-[5px] rounded-bl-[5px]',
  last: 'rounded-2xl rounded-tl-[5px] rounded-bl-[4px]',
};
const TAIL =
  "after:pointer-events-none after:absolute after:bottom-0 after:h-3.5 after:w-2.5 after:content-[''] after:bg-[radial-gradient(circle_at_0_0,transparent_9.5px,var(--bubble-tail)_10px)]";
const OWN_TAIL = `${TAIL} [--bubble-tail:var(--bubble-own)] after:-right-[7px] after:-scale-x-100`;
const OTHER_TAIL = `${TAIL} [--bubble-tail:var(--muted)] after:-left-[7px]`;

const OTHER_RADIUS: Record<BubblePosition, string> = {
  single: 'rounded-2xl',
  first: 'rounded-2xl rounded-bl-[5px]',
  middle: 'rounded-2xl rounded-tl-[5px] rounded-bl-[5px]',
  last: 'rounded-2xl rounded-tl-[5px]',
};

interface MessageBubbleProps {
  conversationId: string;
  conversationKind: ConversationKind;
  message: ChatMessage;
  isSelf: boolean;
  position: BubblePosition;
  members: readonly Member[];
  timeZone: string;
  /** The time, and for an own message who read it, on a line under the bubble. */
  showMeta?: boolean;
  /** The time, and read ticks on an own message, in the bubble's corner; the run's last bubble gets a tail. */
  stamped?: boolean;
  /** The sender's name, on the first line inside the bubble. */
  sender?: React.ReactNode;
  /** What sits left of another person's bubble: the avatar under a run, or `null` for an empty slot. */
  lead?: React.ReactNode;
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
  showMeta = false,
  stamped = false,
  sender,
  lead,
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
  // A voice message recorded here already stood in the timeline while it was uploading.
  const wasShown = isSelf && sentVoice(message.attachments[0]?.blobId) !== undefined;
  const enters = !wasShown && (animateEnter || continuedEnterMs !== null);

  const messageKind = message.kind ?? 'text';
  const reactions = message.reactions ?? [];
  const replyCount = message.replyCount ?? 0;
  const isTopLevel = (message.threadRootId ?? null) === null;
  const isPinned = Boolean(message.pinnedAt);
  const isBuzzed = Boolean(message.buzzedAt);
  const workMenu = useChatMessageWorkMenu(message.id);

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

  const radiusClass = stamped
    ? (isSelf ? OWN_TAIL_RADIUS : OTHER_TAIL_RADIUS)[position]
    : (isSelf ? OWN_RADIUS : OTHER_RADIUS)[position];
  const tailClass = stamped && (position === 'last' || position === 'single') ? ` ${isSelf ? OWN_TAIL : OTHER_TAIL}` : '';
  const toneClass = isSelf
    ? 'bg-bubble-own'
    : 'bg-muted';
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

  const pinnedByName = message.pinnedBy
    ? (nameOf?.(message.pinnedBy)?.trim() || 'Former member')
    : 'Member';

  const metaNode = showMeta ? (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums select-none">
      <span title={formatFullDateTime(message.createdAt, timeZone)}>
        {formatMessageTime(message.createdAt, timeZone)}
      </span>
      {receipt && <ReadIndicator readers={receipt.readers} total={receipt.total} />}
    </div>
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

  // The stamp floats over the last line when that line is text; under a card or a file it takes its own line.
  const stampFloats = stamped && messageKind !== 'card' && Boolean(message.body) && message.attachments.length === 0;
  const enterClass = enters ? ` ${isSelf ? BUBBLE_ENTER_SELF_CLASS : BUBBLE_ENTER_CLASS}` : '';
  const bubbleNode = (
    <MessageContextMenu
      message={message}
      onReply={allowQuote ? () => onQuoteReply?.(message) : undefined}
      onReplyInThread={allowReply && onOpenThread ? () => onOpenThread(message.id) : undefined}
      isSelf={isSelf}
      onReact={
        chatFeatures.reactions && onToggleReaction
          ? (emoji) => onToggleReaction(message.id, emoji, selectedEmojis.has(emoji))
          : undefined
      }
      selectedEmojis={selectedEmojis}
      onTogglePin={chatFeatures.pins && allowPin && onTogglePin ? () => onTogglePin(message.id, isPinned) : undefined}
      isPinned={isPinned}
      onBuzz={allowBuzz && onBuzz ? () => onBuzz(message.id) : undefined}
      onCreateWork={workMenu?.onCreate}
      onLinkExistingWork={workMenu?.onLink}
      workDisabledReason={workMenu?.disabledReason ?? undefined}
    >
      <div
      data-testid="message-bubble"
      data-position={position}
      data-self={isSelf ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      data-buzzed={isBuzzed ? 'true' : 'false'}
      data-enter-animation={enters ? 'true' : 'false'}
      style={continuedEnterMs ? { animationDelay: `-${Math.round(continuedEnterMs)}ms` } : undefined}
      className={`group/bubble relative ${isSelf ? 'max-w-[min(85%,520px)] lg:@min-[720px]/timeline:max-w-[min(calc(100%-var(--toolbar-room)),520px)]' : 'max-w-[min(85%,560px)] lg:@min-[720px]/timeline:max-w-[min(calc(100%-var(--toolbar-room)),560px)]'} [--toolbar-room:11.5rem] px-[13px] py-2 transition-shadow duration-300 ${radiusClass} ${toneClass} ${ringClass}${tailClass}${enterClass}`}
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
        onCreateWork={workMenu?.onCreate}
        onLinkExistingWork={workMenu?.onLink}
        workDisabledReason={workMenu?.disabledReason ?? undefined}
      />

      {sender && <div className="mb-0.5">{sender}</div>}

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
            after={stampFloats ? <BubbleStampRoom withTicks={Boolean(receipt)} /> : undefined}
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
              senderId={message.senderId}
              sentAt={message.createdAt}
              isSelf={isSelf}
              userId={selfUserId}
            />
          ))}
        </div>
      )}
      {stamped && <BubbleStamp createdAt={message.createdAt} timeZone={timeZone} receipt={receipt} floating={stampFloats} />}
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
          isSelf ? 'items-end' : 'items-start'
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
        <div className="flex w-full min-w-0 justify-end">{bubbleNode}</div>
        {belowBubble}
        <ChatMessageWorkLinks messageId={message.id} conversationId={conversationId} isSelf />
        {metaNode}
      </div>
    );
  }

  if (lead !== undefined) {
    return (
      <div data-message-id={message.id} className="flex w-full min-w-0 flex-col items-start gap-1">
        <div className="flex w-full min-w-0 items-end gap-2">
          <div className="flex w-10 shrink-0 justify-center max-md:w-[46px]">{lead}</div>
          {bubbleNode}
        </div>
        {belowBubble && <div className="pl-12 max-md:pl-[54px]">{belowBubble}</div>}
        <ChatMessageWorkLinks messageId={message.id} conversationId={conversationId} />
        {metaNode}
      </div>
    );
  }

  return (
    <div data-message-id={message.id} className="flex w-full min-w-0 flex-col items-start gap-1">
      <div className="flex w-full min-w-0 justify-start">{bubbleNode}</div>
      {belowBubble}
      <ChatMessageWorkLinks messageId={message.id} conversationId={conversationId} />
      {metaNode}
    </div>
  );
};
