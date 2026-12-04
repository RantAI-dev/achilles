import React, { useMemo } from 'react';
import { Pin } from 'lucide-react';
import type { ConversationKind, Member, Message } from '../../api/clients/chat';
import { BubbleAttachment } from './BubbleAttachment';
import { chatFeatures } from './chatFeatures';
import { formatFullDateTime, formatMessageTime } from './chatHelpers';
import { MessageHoverToolbar } from './MessageHoverToolbar';
import { MessageText } from './MessageText';
import { ReactionBar } from './ReactionBar';
import { ReadIndicator } from './ReadIndicator';
import { readState } from './state/messageGroups';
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
  message: Message;
  isSelf: boolean;
  position: BubblePosition;
  members: readonly Member[];
  timeZone: string;
  showTimestamp?: boolean;
  selfUserId?: string;
  canReply?: boolean;
  canPin?: boolean;
  nameOf?: (userId: string) => string;
  isHighlighted?: boolean;
  onOpenThread?: (messageId: string) => void;
  onToggleReaction?: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin?: (messageId: string, pinned: boolean) => void;
}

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
  nameOf,
  isHighlighted = false,
  onOpenThread,
  onToggleReaction,
  onTogglePin,
}) => {
  const reactions = message.reactions ?? [];
  const replyCount = message.replyCount ?? 0;
  const isTopLevel = (message.threadRootId ?? null) === null;
  const isPinned = Boolean(message.pinnedAt);

  const selectedEmojis = useMemo(() => {
    const set = new Set<string>();
    if (!selfUserId) return set;
    for (const r of reactions) {
      if (r.userIds.includes(selfUserId)) set.add(r.emoji);
    }
    return set;
  }, [reactions, selfUserId]);

  const radiusClass = isSelf ? OWN_RADIUS[position] : OTHER_RADIUS[position];
  const toneClass = isSelf
    ? 'bg-primary/12 border border-primary/15 dark:bg-primary/20 dark:border-primary/25'
    : 'bg-muted border border-border/60';
  const ringClass = isHighlighted
    ? 'ring-2 ring-primary/60'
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
  const allowPin = canPin && isTopLevel;

  const bubbleNode = (
    <div
      data-testid="message-bubble"
      data-position={position}
      data-self={isSelf ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      className={`group/bubble relative max-w-[85%] md:max-w-[min(72%,36rem)] px-3.5 py-2 transition-shadow duration-300 ${radiusClass} ${toneClass} ${ringClass}`}
    >
      <MessageHoverToolbar
        isSelf={isSelf}
        canReply={allowReply}
        canPin={allowPin}
        isPinned={isPinned}
        selectedEmojis={selectedEmojis}
        onReply={allowReply ? () => onOpenThread?.(message.id) : undefined}
        onSelectEmoji={(emoji) => onToggleReaction?.(message.id, emoji, selectedEmojis.has(emoji))}
        onPin={allowPin ? () => onTogglePin?.(message.id, isPinned) : undefined}
      />

      {isPinned && (
        <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
          <Pin className="h-3 w-3 shrink-0" />
          <span>Pinned by {pinnedByName}</span>
        </div>
      )}

      {message.body && <MessageText body={message.body} />}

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
