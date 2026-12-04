import React from 'react';
import type { Conversation, Member } from '../../api/clients/chat';
import type { UserProfile } from '../../types/achilles';
import { Composer } from './Composer';
import { PinnedPanel } from './PinnedPanel';
import { chatNav } from './state/chatNav';
import { usePins, useThread } from './state/useMessageActions';
import { ThreadPanel } from './ThreadPanel';

interface RoomSidePanelProps {
  conversation: Conversation;
  openThreadRootId: string | null;
  pinsOpen: boolean;
  members: Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  isGuest: boolean;
  timeZone: string;
  onJump: (messageId: string) => void;
  onToggleReaction: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin: (messageId: string, pinned: boolean) => void;
}

/** The room's right-hand panel: the open thread, or the pinned list. */
export const RoomSidePanel: React.FC<RoomSidePanelProps> = ({
  conversation,
  openThreadRootId,
  pinsOpen,
  members,
  usersById,
  currentUser,
  isGuest,
  timeZone,
  onJump,
  onToggleReaction,
  onTogglePin,
}) => {
  const thread = useThread(conversation.id, openThreadRootId);
  const pins = usePins(conversation.id, pinsOpen && !openThreadRootId);

  if (openThreadRootId) {
    return (
      <ThreadPanel
        conversationId={conversation.id}
        conversationKind={conversation.kind}
        root={thread.root}
        replies={thread.replies}
        loading={thread.loading}
        hasOlder={thread.hasOlder}
        onLoadOlder={thread.loadOlder}
        onClose={() => chatNav.setOpenThread(null)}
        members={members}
        usersById={usersById}
        currentUser={currentUser}
        isGuest={isGuest}
        onToggleReaction={onToggleReaction}
        onTogglePin={onTogglePin}
        renderComposer={(rootId) => (
          <Composer conversation={conversation} threadRootId={rootId} onSend={(body, ids) => thread.send(body, ids)} />
        )}
      />
    );
  }

  if (!pinsOpen) return null;

  return (
    <PinnedPanel
      pins={pins.pins}
      loading={pins.loading}
      hasMore={pins.hasMore}
      onLoadMore={pins.loadMore}
      onJump={onJump}
      onUnpin={isGuest ? undefined : (messageId) => onTogglePin(messageId, true)}
      canUnpin={!isGuest}
      onClose={() => chatNav.setPinsOpen(false)}
      members={members}
      usersById={usersById}
      timeZone={timeZone}
    />
  );
};
