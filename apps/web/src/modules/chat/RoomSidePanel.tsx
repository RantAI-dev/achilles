import React from 'react';
import type { Conversation, Member } from '../../api/clients/chat';
import type { UserProfile } from '../../types/achilles';
import { ArchivedComposerNotice, useRoomArchived } from './ArchivedRoom';
import { Composer } from './Composer';
import { GroupInfoPanel } from './GroupInfoPanel';
import { PinnedPanel } from './PinnedPanel';
import type { Buzz, MentionCandidate } from './mentionBuzzTypes';
import { chatNav } from './state/chatNav';
import { usePins, useThread } from './state/useMessageActions';
import { ThreadPanel } from './ThreadPanel';

interface RoomSidePanelProps {
  conversation: Conversation;
  openThreadRootId: string | null;
  pinsOpen: boolean;
  groupInfoOpen: boolean;
  onAddMembers: () => void;
  members: Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  isGuest: boolean;
  timeZone: string;
  onJump: (messageId: string) => void;
  onToggleReaction: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin: (messageId: string, pinned: boolean) => void;
  mentionCandidates?: readonly MentionCandidate[];
  onBuzz?: (messageId: string) => void;
  getBuzzReceipts?: (messageId: string) => {
    buzzes: readonly Buzz[];
    loading: boolean;
    open?: boolean;
  };
  onBuzzReceiptsOpenChange?: (messageId: string, open: boolean) => void;
}

/** The room's right-hand panel: the open thread, or the pinned list. */
export const RoomSidePanel: React.FC<RoomSidePanelProps> = ({
  conversation,
  openThreadRootId,
  pinsOpen,
  groupInfoOpen,
  onAddMembers,
  members,
  usersById,
  currentUser,
  isGuest,
  timeZone,
  onJump,
  onToggleReaction,
  onTogglePin,
  mentionCandidates = [],
  onBuzz,
  getBuzzReceipts,
  onBuzzReceiptsOpenChange,
}) => {
  const thread = useThread(conversation.id, openThreadRootId);
  const pins = usePins(conversation.id, pinsOpen && !openThreadRootId);
  const archived = useRoomArchived();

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
        onBuzz={onBuzz}
        getBuzzReceipts={getBuzzReceipts}
        onBuzzReceiptsOpenChange={onBuzzReceiptsOpenChange}
        renderComposer={(rootId) =>
          archived ? (
            <ArchivedComposerNotice />
          ) : (
            <Composer
              conversation={conversation}
              threadRootId={rootId}
              mentionCandidates={mentionCandidates}
              canMentionAll={!isGuest}
              isGuest={isGuest}
              onSend={(body, ids, mentions) => thread.send(body, ids, mentions)}
            />
          )
        }
      />
    );
  }

  if (groupInfoOpen) {
    return (
      <GroupInfoPanel
        conversation={conversation}
        members={members}
        usersById={usersById}
        currentUserId={currentUser.id}
        currentOrgRole={currentUser.orgRole}
        isGuest={isGuest}
        onAddMembers={onAddMembers}
        onClose={() => chatNav.setGroupInfoOpen(false)}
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
