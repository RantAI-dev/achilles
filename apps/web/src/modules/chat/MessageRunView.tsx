import React from 'react';
import type { ConversationKind, Member } from '../../api/clients/chat';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { buildMemberDisplayProfile } from './chatHelpers';
import { MessageBubble, type BubblePosition } from './MessageBubble';
import type { MessageRun } from './state/messageGroups';

interface MessageRunViewProps {
  conversationId: string;
  conversationKind: ConversationKind;
  run: MessageRun;
  members: readonly Member[];
  membersById: ReadonlyMap<string, Member>;
  usersById: Map<string, UserProfile>;
  timeZone: string;
}

function positionFor(index: number, count: number): BubblePosition {
  if (count === 1) return 'single';
  if (index === 0) return 'first';
  if (index === count - 1) return 'last';
  return 'middle';
}

export const MessageRunView: React.FC<MessageRunViewProps> = ({
  conversationId,
  conversationKind,
  run,
  members,
  membersById,
  usersById,
  timeZone,
}) => {
  const count = run.messages.length;

  if (run.isSelf) {
    return (
      <div className="flex flex-col items-end gap-1">
        {run.messages.map((msg, idx) => (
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
          />
        ))}
      </div>
    );
  }

  const member = membersById.get(run.senderId);
  const { displayName, profile } = buildMemberDisplayProfile(run.senderId, member, usersById);

  return (
    <div className="flex flex-col gap-1">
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

      {run.messages.map((msg, idx) => {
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
            />
          </div>
        );
      })}
    </div>
  );
};
