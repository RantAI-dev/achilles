import React from 'react';
import type { ConversationKind, Member, Message } from '../../api/clients/chat';
import { BubbleAttachment } from './BubbleAttachment';
import { formatFullDateTime, formatMessageTime } from './chatHelpers';
import { MessageHoverToolbar } from './MessageHoverToolbar';
import { MessageText } from './MessageText';
import { ReadIndicator } from './ReadIndicator';
import { readState } from './state/messageGroups';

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
}) => {
  const radiusClass = isSelf ? OWN_RADIUS[position] : OTHER_RADIUS[position];
  const toneClass = isSelf
    ? 'bg-primary/12 border border-primary/15 dark:bg-primary/20 dark:border-primary/25'
    : 'bg-muted border border-border/60';

  const receipt = isSelf
    ? readState({ seq: message.seq, senderId: message.senderId }, conversationKind, members)
    : null;

  const timestampNode = showTimestamp ? (
    <span
      title={formatFullDateTime(message.createdAt, timeZone)}
      className="shrink-0 pb-0.5 text-[11px] font-mono text-muted-foreground tabular-nums select-none"
    >
      {formatMessageTime(message.createdAt, timeZone)}
    </span>
  ) : null;

  const bubbleNode = (
    <div
      data-testid="message-bubble"
      data-position={position}
      data-self={isSelf ? 'true' : 'false'}
      className={`group/bubble relative max-w-[85%] md:max-w-[min(72%,36rem)] px-3.5 py-2 ${radiusClass} ${toneClass}`}
    >
      <MessageHoverToolbar isSelf={isSelf} />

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

  if (isSelf) {
    return (
      <div className="flex w-full min-w-0 items-end justify-end gap-1.5">
        {timestampNode}
        {bubbleNode}
        {receipt && receipt.total > 0 && (
          <div className="w-4 shrink-0 flex items-end justify-center pb-0.5">
            <ReadIndicator readers={receipt.readers} total={receipt.total} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-w-0 items-end justify-start gap-1.5">
      {bubbleNode}
      {timestampNode}
    </div>
  );
};
