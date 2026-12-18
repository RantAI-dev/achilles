import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import { useAccess } from '../../api/AccessProvider';
import { isApiError, formatMutationError } from '../../api/errors';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { AddMembersDialog } from './AddMembersDialog';
import { ArchivedComposerNotice, ArchivedRoomBanner, RoomArchivedProvider } from './ArchivedRoom';
import { ChatNotice } from './ChatNotice';
import { ChatWorkProvider } from './ChatWorkBridge';
import { Composer } from './Composer';
import { ConversationHeader } from './ConversationHeader';
import { EmptyRoomPane } from './EmptyRoomPane';
import { MessageList } from './MessageList';
import { NewChannelDialog } from './NewChannelDialog';
import { BuzzBanner } from './BuzzBanner';
import { listAttachmentPreview } from '../../lib/notifications/messagePreview';
import { RoomSidePanel } from './RoomSidePanel';
import { useRoomBuzz } from './useRoomBuzz';
import type { ComposerMentions } from './mentionBuzzTypes';
import type { ChatMessage } from './mentionBuzzTypes';
import type { RoomActionsProps } from './RoomActions';
import type { Conversation, QuotedMessage } from '../../api/clients/chat';
import { useMentionCandidates } from './state/useBuzz';
import { StartDmDialog } from './StartDmDialog';
import { chatNav, useChatNav } from './state/chatNav';
import { clearChatMessageFocus, useChatMessageFocus } from './state/chatMessageNav';
import { closeChatRoom } from './state/chatRouteHistory';
import { stageFiles } from './state/composerDrafts';
import { clearReplyAfterSend } from './state/clearReplyAfterSend';
import { quoteReplyTargetFor, type QuoteReplyTarget } from './state/quoteReply';
import { resolveIanaTimeZone } from './state/messageGroups';
import {
  useChatActions,
  useConversations,
  useMembers,
  useMessageLog,
} from './state/useChat';
import { useUnreadSpan } from './state/unreadStart';
import { useDocumentVisible } from './state/useDocumentVisible';
import { useFillTimeline } from './state/fillTimeline';
import { useArchiveConversation } from './state/useArchiveConversation';
import { useDissolveConversation } from './state/useDissolveConversation';
import { canArchiveGroup, canDissolveGroup, groupOperatorFor } from './groupPermissions';
import { useJumpToMessage, useMessageActions } from './state/useMessageActions';
import { QUOTE_HIGHLIGHT_MS, useJumpToQuoted } from './state/useJumpToQuoted';

function isOverlayOrComposerMenuOpen(target: EventTarget | null): boolean {
  if (typeof document !== 'undefined') {
    const openOverlay = document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-chat-popover]'
    );
    if (openOverlay) return true;
  }
  if (target instanceof HTMLElement) {
    if (target.closest('[aria-expanded="true"]')) return true;
  }
  return false;
}
export const ChatModule: React.FC = () => {
  const { currentUser, users, setActiveModule, setAppMode } = useAchilles();
  const { canAccess } = useAccess();
  const isGuest = currentUser.orgRole === 'guest';
  const canAccessContacts = canAccess('contacts');
  const { activeConversationId, dialog, openThreadRootId, pinsOpen, groupInfoOpen } = useChatNav();
  // Below 1024 px the dock covers the room, so the room behind it must not take focus or taps.
  const dockBeside = useMediaQuery('(min-width: 1024px)');
  const roomCovered = !dockBeside && (openThreadRootId !== null || pinsOpen || groupInfoOpen);
  const conversationsQuery = useConversations();
  const conversations = conversationsQuery.data ?? [];
  const chatActions = useChatActions();
  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId]
  );

  const activeId = activeConversation?.id ?? null;
  const isArchived = activeConversation?.archivedAt != null;
  const { archive, unarchive } = useArchiveConversation();
  const dissolve = useDissolveConversation();

  const unreadSpan = useUnreadSpan(activeConversation);
  const messageLogQuery = useMessageLog(activeId);
  const membersQuery = useMembers(activeId);
  const members = membersQuery.data ?? [];

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<QuoteReplyTarget | null>(null);
  const messageFocus = useChatMessageFocus();
  const handledMessageFocusRef = useRef<number | null>(null);
  const messageActions = useMessageActions(activeId ?? '');
  const jumpTo = useJumpToMessage(activeId ?? '');
  const jumpToQuoted = useJumpToQuoted(activeId ?? '');
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setHighlightedMessageId(null);
    setReplyTarget(null);
  }, [activeId]);

  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    []
  );

  const usersById = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) map.set(u.id, u);
    return map;
  }, [users]);

  const timeZone = useMemo(
    () => resolveIanaTimeZone(currentUser.timezone),
    [currentUser.timezone]
  );

  const mentionCandidates = useMentionCandidates(activeId ?? '');
  const roomBuzz = useRoomBuzz(activeId ?? '', mentionCandidates);
  const nameOf = (userId: string) =>
    members.find((m) => m.userId === userId)?.displayName ??
    usersById.get(userId)?.name ??
    'Former member';

  useFillTimeline(activeId, messageLogQuery.data, chatActions.loadOlder);

  const loadedSeq = messageLogQuery.data?.loadedSeq ?? 0;
  const lastReadSeq = activeConversation?.lastReadSeq ?? 0;
  const documentVisible = useDocumentVisible();

  // A hidden tab has not been read; the cursor moves when the person comes back.
  useEffect(() => {
    if (!activeId || !documentVisible) return;
    if (loadedSeq > lastReadSeq) {
      chatActions.markRead(activeId);
    }
  }, [activeId, documentVisible, loadedSeq, lastReadSeq, chatActions]);

  const handleLoadOlder = async () => {
    if (!activeId || loadingOlder) return;
    setLoadingOlder(true);
    try {
      await chatActions.loadOlder(activeId);
    } finally {
      setLoadingOlder(false);
    }
  };

  // The owner, an admin of the group, or an org admin may archive (docs/chat.md "W2-10 additions").
  const operator = groupOperatorFor(activeConversation, members, membersQuery.isPending, currentUser.id, currentUser.orgRole);
  const canArchive = activeConversation !== null && canArchiveGroup(operator);
  // The channel owner, or an org owner or admin: a channel admin may not dissolve (docs/chat.md "W2-11 additions").
  const canDissolve = activeConversation !== null && canDissolveGroup(operator);

  const handleArchive = async (): Promise<boolean> => {
    if (!activeId) return false;
    try {
      await archive.mutateAsync(activeId);
      toast.success('Group archived');
      return true;
    } catch (err) {
      toast.error(formatMutationError(err));
      return false;
    }
  };

  const handleUnarchive = async () => {
    if (!activeId) return;
    try {
      await unarchive.mutateAsync(activeId);
      toast.success('Group unarchived');
    } catch (err) {
      toast.error(
        isApiError(err, 'conflict')
          ? 'Nobody left can run this group, so it stays archived. An org admin can assign an owner in Admin → Chats.'
          : formatMutationError(err)
      );
    }
  };

  const handleDissolve = async (): Promise<boolean> => {
    if (!activeId) return false;
    try {
      await dissolve.mutateAsync(activeId);
      toast.success('Group dissolved');
      return true;
    } catch (err) {
      toast.error(formatMutationError(err));
      return false;
    }
  };

  const handleSend = (body: string, attachmentIds: string[], mentions?: ComposerMentions, replyToMessageId?: string | null) => {
    if (!activeId) return Promise.resolve(null);
    const sending = chatActions.send(activeId, body, attachmentIds, undefined, mentions, replyToMessageId);
    clearReplyAfterSend(sending, replyTarget, setReplyTarget);
    return sending;
  };

  const handleRetry = (key: string) => {
    if (!activeId) return;
    void chatActions.retry(activeId, key);
  };

  const handleCloseRoom = () => {
    closeChatRoom();
  };

  const handleOpenThread = (rootId: string) => {
    chatNav.setPinsOpen(false);
    chatNav.setOpenThread(rootId);
  };

  const handleToggleGroupInfo = () => {
    chatNav.setGroupInfoOpen(!groupInfoOpen);
  };

  // A pinned reply opens its thread; a top-level message is highlighted in the timeline.
  const handleJumpToMessage = async (messageId: string) => {
    const message = await jumpTo(messageId);
    if (!message) return;
    if (message.threadRootId) {
      handleOpenThread(message.threadRootId);
      return;
    }
    setHighlightedMessageId(message.id);
  };

  // A Work source link asks to open one exact message after its conversation becomes active.
  useEffect(() => {
    if (!messageFocus || !activeId || messageFocus.conversationId !== activeId) return;
    if (handledMessageFocusRef.current === messageFocus.nonce) return;
    handledMessageFocusRef.current = messageFocus.nonce;
    void handleJumpToMessage(messageFocus.messageId).finally(() => {
      clearChatMessageFocus(messageFocus.nonce);
    });
  }, [messageFocus, activeId]);

  // A quote click in the main timeline: highlight the quoted message for 2s, centred (W2-17).
  const handleJumpToQuoted = async (quoted: QuotedMessage) => {
    const message = await jumpToQuoted(quoted);
    if (!message) return;
    if (message.threadRootId) {
      handleOpenThread(message.threadRootId);
      return;
    }
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    setHighlightedMessageId(message.id);
    highlightTimer.current = setTimeout(() => setHighlightedMessageId(null), QUOTE_HIGHLIGHT_MS);
  };

  const handleQuoteReply = (message: ChatMessage) => {
    setReplyTarget(quoteReplyTargetFor(message, nameOf));
  };

  const handleToggleReaction = (messageId: string, emoji: string, reacted: boolean) => {
    void (reacted ? messageActions.unreact(messageId, emoji) : messageActions.react(messageId, emoji));
  };

  const handleTogglePin = (messageId: string, pinned: boolean) => {
    void (pinned ? messageActions.unpin(messageId) : messageActions.pin(messageId));
  };

  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();

  const handleSendDocument = (conversationId: string, files: File[]) => {
    stageFiles(conversationId, files, { transport, external: runtime.router.external('chat') });
    chatNav.setActiveConversationId(conversationId);
  };

  const handleAddContact = () => {
    setAppMode('prototype');
    setActiveModule('contacts');
  };

  const handlePaneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !activeConversation) return;
    if (dialog !== null || isOverlayOrComposerMenuOpen(event.target)) return;
    if (openThreadRootId) {
      chatNav.setOpenThread(null);
      return;
    }
    if (chatNav.closeSidePanel()) return;
    handleCloseRoom();
  };

  const roomActionsFor = (conversation: Conversation): RoomActionsProps => ({
    conversation,
    usersById,
    members,
    membersLoaded: membersQuery.isSuccess,
    currentUserId: currentUser.id,
    onLeave: (transferTo) => chatActions.leave(conversation.id, transferTo),
    canArchive,
    onArchive: handleArchive,
    onUnarchive: () => void handleUnarchive(),
    canDissolve,
    onDissolve: handleDissolve,
  });

  const handleDialogOpenChange = (kind: 'group' | 'dm' | 'members', open: boolean) => {
    if (open) {
      if (kind === 'group') chatNav.openGroupDialog([]);
      else if (kind === 'dm') chatNav.openDmDialog();
      else chatNav.openMembersDialog();
    } else if (dialog?.kind === kind) {
      chatNav.closeDialog();
    }
  };

  return (
    <div
      tabIndex={-1}
      onKeyDown={handlePaneKeyDown}
      className="h-full flex flex-col bg-background outline-none"
    >
      {!activeConversation ? (
        conversationsQuery.isLoading ? (
          <AchillesLoader label="Loading conversations…" className="h-full" />
        ) : conversationsQuery.isError && !conversationsQuery.data ? (
          <div className="flex h-full items-center justify-center p-8">
            <ChatNotice
              mood="error"
              title="Couldn't load your chats"
              description="Check your connection, then try again."
              onRetry={() => void conversationsQuery.refetch()}
            />
          </div>
        ) : (
          <EmptyRoomPane
            conversations={conversations}
            usersById={usersById}
            isGuest={isGuest}
            canAccessContacts={canAccessContacts}
            onNewChat={() => chatNav.openDmDialog()}
            onSendDocument={handleSendDocument}
            onAddContact={handleAddContact}
          />
        )
      ) : (
        <RoomArchivedProvider archived={isArchived}>
          <ChatWorkProvider conversation={activeConversation}>
          <div className="relative flex flex-1 min-h-0 overflow-hidden">
            <div inert={roomCovered} data-composer-scope className="group/room flex flex-1 min-w-0 flex-col">
              <ConversationHeader
                {...roomActionsFor(activeConversation)}
                onBack={handleCloseRoom}
                onOpenGroupInfo={handleToggleGroupInfo}
                groupInfoOpen={groupInfoOpen}
              />

              {/* Below the phone's floating header; empty, it takes no room and the timeline clears the header itself. */}
              <div data-room-banners className="shrink-0 max-md:not-empty:pt-[calc(env(safe-area-inset-top)+60px)]">
                <ArchivedRoomBanner
                  conversation={activeConversation}
                  members={members}
                  usersById={usersById}
                />
                <BuzzBanner
                  pending={roomBuzz.roomPending}
                  nameOf={nameOf}
                  onView={(messageId) => {
                    void handleJumpToMessage(messageId);
                    void roomBuzz.acknowledge(messageId);
                  }}
                  onAcknowledge={roomBuzz.acknowledge}
                  attachmentPreviewOf={(messageId) => {
                    const m = messageLogQuery.data?.messages.find((x) => x.id === messageId);
                    return m ? listAttachmentPreview(m.body, m.attachments) : null;
                  }}
                />
              </div>
              <MessageList
                conversationId={activeConversation.id}
                conversationKind={activeConversation.kind}
                log={messageLogQuery.data}
                isLoading={messageLogQuery.isLoading}
                isError={messageLogQuery.isError}
                onReload={() => void messageLogQuery.refetch()}
                members={members}
                usersById={usersById}
                currentUser={currentUser}
                loadingOlder={loadingOlder}
                onLoadOlder={() => void handleLoadOlder()}
                onRetry={handleRetry}
                isGuest={isGuest}
                highlightedMessageId={highlightedMessageId}
                onOpenThread={handleOpenThread}
                onToggleReaction={handleToggleReaction}
                onTogglePin={handleTogglePin}
                unreadSpan={unreadSpan}
                historyHiddenBeforeJoin={activeConversation.hiddenThroughSeq !== null}
                onQuoteReply={isArchived ? undefined : handleQuoteReply}
                onQuotedClick={handleJumpToQuoted}
                {...roomBuzz.listProps}
              />

              {isArchived ? (
                <ArchivedComposerNotice />
              ) : (
                <Composer
                  conversation={activeConversation}
                  mentionCandidates={mentionCandidates}
                  canMentionAll={!isGuest}
                  replyTarget={replyTarget}
                  onCancelReply={() => setReplyTarget(null)}
                  onSend={handleSend}
                />
              )}
            </div>

            <RoomSidePanel
              conversation={activeConversation}
              openThreadRootId={openThreadRootId}
              pinsOpen={pinsOpen}
              groupInfoOpen={groupInfoOpen}
              onAddMembers={() => chatNav.openMembersDialog()}
              roomActions={roomActionsFor(activeConversation)}
              members={members}
              usersById={usersById}
              currentUser={currentUser}
              isGuest={isGuest}
              timeZone={timeZone}
              mentionCandidates={mentionCandidates}
              onJump={(messageId) => void handleJumpToMessage(messageId)}
              onJumpToQuoted={handleJumpToQuoted}
              onToggleReaction={handleToggleReaction}
              onTogglePin={handleTogglePin}
              {...roomBuzz.listProps}
            />
            {roomBuzz.dialog}
          </div>
          </ChatWorkProvider>

          <AddMembersDialog
            open={dialog?.kind === 'members' && !isArchived}
            conversation={activeConversation}
            members={members}
            isGuest={isGuest}
            onOpenChange={(open) => handleDialogOpenChange('members', open)}
          />
        </RoomArchivedProvider>
      )}

      <NewChannelDialog
        open={dialog?.kind === 'group'}
        preselectedUserIds={dialog?.kind === 'group' ? dialog.preselectedUserIds : []}
        isGuest={isGuest}
        onOpenChange={(open) => handleDialogOpenChange('group', open)}
        onBack={dialog?.kind === 'group' && dialog.fromDm ? () => chatNav.openDmDialog() : undefined}
      />

      <StartDmDialog
        open={dialog?.kind === 'dm'}
        isGuest={isGuest}
        onOpenChange={(open) => handleDialogOpenChange('dm', open)}
      />
    </div>
  );
};
