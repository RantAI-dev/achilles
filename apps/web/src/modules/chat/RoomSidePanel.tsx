import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Conversation, Member, QuotedMessage } from '../../api/clients/chat';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import type { UserProfile } from '../../types/achilles';
import { ArchivedComposerNotice, useRoomArchived } from './ArchivedRoom';
import { createConversationNameLookup } from './chatHelpers';
import { Composer } from './Composer';
import { GroupInfoPanel } from './GroupInfoPanel';
import { PinnedPanel } from './PinnedPanel';
import type { RoomActionsProps } from './RoomActions';
import { RoomDock } from './RoomDock';
import type { Buzz, ChatMessage, MentionCandidate } from './mentionBuzzTypes';
import { chatNav } from './state/chatNav';
import { clearReplyAfterSend } from './state/clearReplyAfterSend';
import { quoteReplyTargetFor, type QuoteReplyTarget } from './state/quoteReply';
import { usePins, useThread } from './state/useMessageActions';
import { ThreadPanel } from './ThreadPanel';

interface RoomSidePanelProps {
  conversation: Conversation;
  openThreadRootId: string | null;
  pinsOpen: boolean;
  groupInfoOpen: boolean;
  onAddMembers: () => void;
  /** Archive, Dissolve and Leave, which a phone lists at the end of Details. */
  roomActions?: RoomActionsProps;
  members: Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  isGuest: boolean;
  timeZone: string;
  onJump: (messageId: string) => void;
  /** Jumps to a top-level message a quote points at; owned by the main timeline. */
  onJumpToQuoted?: (quoted: QuotedMessage) => void;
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

/** The column beside the room: the open thread, the details, or the full pinned list. */
export const RoomSidePanel: React.FC<RoomSidePanelProps> = ({
  conversation,
  openThreadRootId,
  pinsOpen,
  groupInfoOpen,
  onAddMembers,
  roomActions,
  members,
  usersById,
  currentUser,
  isGuest,
  timeZone,
  onJump,
  onJumpToQuoted,
  onToggleReaction,
  onTogglePin,
  mentionCandidates = [],
  onBuzz,
  getBuzzReceipts,
  onBuzzReceiptsOpenChange,
}) => {
  const thread = useThread(conversation.id, openThreadRootId);
  const pins = usePins(conversation.id, (pinsOpen || groupInfoOpen) && !openThreadRootId);
  const archived = useRoomArchived();

  // A phone shows the panel over the whole room, so a jump from it closes the panel to show the message.
  const jump = useCallback(
    (messageId: string) => {
      onJump(messageId);
      if (!window.matchMedia?.('(min-width: 1024px)').matches) chatNav.closeSidePanel();
    },
    [onJump]
  );

  // The thread composer's reply bar (W2-17): per thread, cleared on a switch, kept on a failed send.
  const [replyTarget, setReplyTarget] = useState<QuoteReplyTarget | null>(null);
  useEffect(() => {
    setReplyTarget(null);
  }, [openThreadRootId]);

  const nameOf = useMemo(
    () => createConversationNameLookup(members, usersById),
    [members, usersById]
  );

  const handleQuoteReply = useCallback(
    (message: ChatMessage) => {
      setReplyTarget(quoteReplyTargetFor(message, nameOf));
    },
    [nameOf]
  );

  const handleThreadSend = useCallback(
    (body: string, ids: string[], mentions?: Parameters<typeof thread.send>[2]) => {
      const sending = thread.send(body, ids, mentions, replyTarget?.messageId ?? null);
      clearReplyAfterSend(sending, replyTarget, setReplyTarget);
      return sending;
    },
    [thread, replyTarget]
  );

  // On a phone the panel is a page of its own, so Back (and the swipe from the edge) closes it, not the room.
  const isPhone = useIsPhone();
  const open = openThreadRootId !== null || groupInfoOpen || pinsOpen;
  usePhoneBack(isPhone && open, () => {
    if (openThreadRootId !== null) chatNav.setOpenThread(null);
    else if (pinsOpen) {
      chatNav.setGroupInfoOpen(true);
      return false;
    } else chatNav.closeSidePanel();
  });

  return (
    <RoomDock
      open={open}
      contentKey={openThreadRootId ? `thread:${openThreadRootId}` : groupInfoOpen ? 'details' : 'pins'}
      // A thread opens to write in it, as in Slack; on a phone the keyboard would hide the root, so not there.
      focusField={openThreadRootId !== null && !archived && !isPhone}
    >
      {openThreadRootId ? (
        <ThreadPanel
          conversationId={conversation.id}
          conversationKind={conversation.kind}
          root={thread.root}
          replies={thread.replies}
          loading={thread.loading}
          hasOlder={thread.hasOlder}
          onLoadOlder={thread.loadOlderPage}
          onClose={() => chatNav.setOpenThread(null)}
          members={members}
          usersById={usersById}
          currentUser={currentUser}
          isGuest={isGuest}
          onQuoteReply={archived ? undefined : handleQuoteReply}
          onJumpToMainQuoted={onJumpToQuoted}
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
                replyTarget={replyTarget}
                onCancelReply={() => setReplyTarget(null)}
                onSend={handleThreadSend}
              />
            )
          }
        />
      ) : groupInfoOpen ? (
        <GroupInfoPanel
          conversation={conversation}
          members={members}
          usersById={usersById}
          currentUserId={currentUser.id}
          currentOrgRole={currentUser.orgRole}
          isGuest={isGuest}
          onAddMembers={onAddMembers}
          roomActions={roomActions}
          onClose={() => chatNav.setGroupInfoOpen(false)}
          pins={pins.pins}
          timeZone={timeZone}
          onJump={jump}
          onShowAllPins={() => chatNav.setPinsOpen(true)}
          pinsFailed={pins.failed}
          onRetryPins={pins.retry}
        />
      ) : (
        <PinnedPanel
          pins={pins.pins}
          loading={pins.loading}
          failed={pins.failed}
          onRetry={pins.retry}
          hasMore={pins.hasMore}
          onLoadMore={pins.loadMore}
          onJump={jump}
          onUnpin={isGuest ? undefined : (messageId) => onTogglePin(messageId, true)}
          canUnpin={!isGuest}
          onClose={() => chatNav.setPinsOpen(false)}
          onBack={() => chatNav.setGroupInfoOpen(true)}
          members={members}
          usersById={usersById}
          timeZone={timeZone}
        />
      )}
    </RoomDock>
  );
};
