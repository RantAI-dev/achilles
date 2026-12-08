import React from 'react';
import type { ConversationKind, Member, QuotedMessage } from '../../api/clients/chat';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { buildMemberDisplayProfile } from './chatHelpers';
import { MessageBubble, type BubblePosition } from './MessageBubble';
import type { Buzz, ChatMessage } from './mentionBuzzTypes';
import type { MessageRun } from './state/messageGroups';
import { SystemMessageRow } from './SystemMessageRow';

interface MessageRunViewProps {
  conversationId: string;
  conversationKind: ConversationKind;
  run: MessageRun;
  members: readonly Member[];
  membersById: ReadonlyMap<string, Member>;
  usersById: Map<string, UserProfile>;
  timeZone: string;
  selfUserId?: string;
  isGuest?: boolean;
  allowReply?: boolean;
  allowPin?: boolean;
  allowBuzz?: boolean;
  highlightedMessageId?: string | null;
  nameOf?: (userId: string) => string;
  groupHandleOf?: (groupId: string) => string | null;
  onOpenThread?: (messageId: string) => void;
  onQuoteReply?: (message: ChatMessage) => void;
  onQuotedClick?: (quoted: QuotedMessage) => void;
  onToggleReaction?: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin?: (messageId: string, pinned: boolean) => void;
  onBuzz?: (messageId: string) => void;
  getBuzzReceipts?: (messageId: string) => {
    buzzes: readonly Buzz[];
    loading: boolean;
    open?: boolean;
  };
  onBuzzReceiptsOpenChange?: (messageId: string, open: boolean) => void;
  liveMessageIds?: ReadonlySet<string>;
  busyActionKeys?: ReadonlySet<string>;
  onCardAction?: (messageId: string, index: number, actionId: string, value: unknown) => void;
}

type RunSegment =
  | { type: 'system'; message: ChatMessage }
  | { type: 'bubbles'; messages: ChatMessage[] };

function positionFor(index: number, count: number): BubblePosition {
  if (count === 1) return 'single';
  if (index === 0) return 'first';
  if (index === count - 1) return 'last';
  return 'middle';
}

function splitSystemMessages(messages: readonly ChatMessage[]): RunSegment[] {
  const segments: RunSegment[] = [];
  for (const msg of messages) {
    if ((msg.kind ?? 'text') === 'system') {
      segments.push({ type: 'system', message: msg });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last && last.type === 'bubbles') {
      last.messages.push(msg);
    } else {
      segments.push({ type: 'bubbles', messages: [msg] });
    }
  }
  return segments;
}

export const MessageRunView: React.FC<MessageRunViewProps> = ({
  conversationId,
  conversationKind,
  run,
  members,
  membersById,
  usersById,
  timeZone,
  selfUserId,
  isGuest = false,
  allowReply,
  allowPin = true,
  allowBuzz = true,
  highlightedMessageId,
  nameOf,
  groupHandleOf,
  onOpenThread,
  onQuoteReply,
  onQuotedClick,
  onToggleReaction,
  onTogglePin,
  onBuzz,
  getBuzzReceipts,
  onBuzzReceiptsOpenChange,
  liveMessageIds,
  busyActionKeys,
  onCardAction,
}) => {
  const canPin = allowPin && !isGuest;
  const canBuzz = allowBuzz && !isGuest;
  const segments = splitSystemMessages(run.messages as readonly ChatMessage[]);
  const member = membersById.get(run.senderId);
  const { displayName, profile } = buildMemberDisplayProfile(run.senderId, member, usersById);

  return (
    <div className="flex flex-col gap-3">
      {segments.map((segment) => {
        if (segment.type === 'system') {
          return (
            <SystemMessageRow
              key={segment.message.id}
              message={segment.message}
              isHighlighted={highlightedMessageId === segment.message.id}
              selfUserId={selfUserId ?? ''}
            />
          );
        }

        const count = segment.messages.length;

        if (run.isSelf) {
          return (
            <div key={segment.messages[0]?.id} className="flex flex-col items-end gap-1">
              {segment.messages.map((msg, idx) => {
                const receipts = getBuzzReceipts?.(msg.id);
                return (
                  <MessageBubble
                    key={msg.id}
                    conversationId={conversationId}
                    conversationKind={conversationKind}
                    message={msg}
                    isSelf
                    position={positionFor(idx, count)}
                    members={members}
                    timeZone={timeZone}
                    showTimestamp={idx === count - 1}
                    selfUserId={selfUserId}
                    canReply={allowReply}
                    canPin={canPin}
                    canBuzz={canBuzz}
                    nameOf={nameOf}
                    groupHandleOf={groupHandleOf}
                    isHighlighted={highlightedMessageId === msg.id}
                    onOpenThread={onOpenThread}
                    onQuoteReply={onQuoteReply}
                    onQuotedClick={onQuotedClick}
                    onToggleReaction={onToggleReaction}
                    onTogglePin={onTogglePin}
                    onBuzz={onBuzz}
                    buzzes={receipts?.buzzes}
                    buzzesLoading={receipts?.loading}
                    buzzReceiptsOpen={receipts?.open}
                    onBuzzReceiptsOpenChange={onBuzzReceiptsOpenChange}
                    animateEnter={liveMessageIds?.has(msg.id) ?? false}
                    busyActionKeys={busyActionKeys}
                    onCardAction={onCardAction}
                  />
                );
              })}
            </div>
          );
        }

        return (
          <div key={segment.messages[0]?.id} className="flex flex-col gap-1">
            {conversationKind === 'channel' && (
              <div className="pl-10 flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-medium text-muted-foreground">{displayName}</span>
                {member?.isExternal && (
                  <span className="text-[11px] text-amber-700 dark:text-amber-300">
                    External Contact
                  </span>
                )}
                {!member?.isExternal && member?.isGuest && (
                  <span className="text-[11px] text-amber-700 dark:text-amber-300">
                    External Guest
                  </span>
                )}
              </div>
            )}

            {segment.messages.map((msg, idx) => {
              const isLast = idx === count - 1;
              return (
                <div key={msg.id} className="flex items-end gap-2">
                  {isLast ? (
                    <UserAvatar
                      user={profile}
                      size="sm"
                      showPresence
                      className="[&>div:first-child]:h-8 [&>div:first-child]:w-8 [&>div:first-child]:text-xs"
                    />
                  ) : (
                    <div className="w-8 shrink-0" aria-hidden="true" />
                  )}

                  <MessageBubble
                    conversationId={conversationId}
                    conversationKind={conversationKind}
                    message={msg}
                    isSelf={false}
                    position={positionFor(idx, count)}
                    members={members}
                    timeZone={timeZone}
                    showTimestamp={isLast}
                    selfUserId={selfUserId}
                    canReply={allowReply}
                    canPin={canPin}
                    canBuzz={canBuzz}
                    nameOf={nameOf}
                    groupHandleOf={groupHandleOf}
                    isHighlighted={highlightedMessageId === msg.id}
                    onOpenThread={onOpenThread}
                    onQuoteReply={onQuoteReply}
                    onQuotedClick={onQuotedClick}
                    onToggleReaction={onToggleReaction}
                    onTogglePin={onTogglePin}
                    animateEnter={liveMessageIds?.has(msg.id) ?? false}
                    busyActionKeys={busyActionKeys}
                    onCardAction={onCardAction}
                  />
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};
