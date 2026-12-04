import React, { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { AddMembersDialog } from './AddMembersDialog';
import { Composer } from './Composer';
import { ConversationHeader } from './ConversationHeader';
import { EmptyRoomPane } from './EmptyRoomPane';
import { MessageList } from './MessageList';
import { NewChannelDialog } from './NewChannelDialog';
import { StartDmDialog } from './StartDmDialog';
import { chatNav, useChatNav } from './state/chatNav';
import { stageFiles } from './state/composerDrafts';
import { useDocumentVisible } from './state/useDocumentVisible';
import {
  useChatActions,
  useConversations,
  useMembers,
  useMessageLog,
} from './state/useChat';

function isOverlayOrComposerMenuOpen(target: EventTarget | null): boolean {
  if (typeof document !== 'undefined') {
    const openOverlay = document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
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

  const { activeConversationId, dialog } = useChatNav();
  const conversationsQuery = useConversations();
  const conversations = conversationsQuery.data ?? [];
  const chatActions = useChatActions();

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId]
  );

  const activeId = activeConversation?.id ?? null;

  const messageLogQuery = useMessageLog(activeId);
  const membersQuery = useMembers(activeId);
  const members = membersQuery.data ?? [];

  const [loadingOlder, setLoadingOlder] = useState(false);

  const usersById = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) map.set(u.id, u);
    return map;
  }, [users]);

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

  const handleSend = (body: string, attachmentIds: string[]) => {
    if (!activeId) return Promise.resolve(null);
    return chatActions.send(activeId, body, attachmentIds);
  };

  const handleRetry = (key: string) => {
    if (!activeId) return;
    void chatActions.retry(activeId, key);
  };

  const handleCloseRoom = () => {
    chatNav.setActiveConversationId(null);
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
    handleCloseRoom();
  };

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
          <div className="h-full flex items-center justify-center p-8 text-muted-foreground">
            <div role="status" className="inline-flex items-center gap-2 text-xs font-medium">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading conversations…</span>
            </div>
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
        <>
          <ConversationHeader
            conversation={activeConversation}
            memberCount={members.length > 0 ? members.length : activeConversation.memberCount}
            isGuest={isGuest}
            usersById={usersById}
            onBack={handleCloseRoom}
            onLeave={() => void chatActions.leave(activeConversation.id)}
            onOpenAddMembers={() => chatNav.openMembersDialog()}
          />

          <MessageList
            conversationId={activeConversation.id}
            conversationKind={activeConversation.kind}
            log={messageLogQuery.data}
            isLoading={messageLogQuery.isLoading}
            isError={messageLogQuery.isError}
            members={members}
            usersById={usersById}
            currentUser={currentUser}
            loadingOlder={loadingOlder}
            onLoadOlder={() => void handleLoadOlder()}
            onRetry={handleRetry}
          />

          <Composer conversation={activeConversation} onSend={handleSend} />

          <AddMembersDialog
            open={dialog?.kind === 'members'}
            conversation={activeConversation}
            members={members}
            isGuest={isGuest}
            onOpenChange={(open) => handleDialogOpenChange('members', open)}
          />
        </>
      )}

      <NewChannelDialog
        open={dialog?.kind === 'group'}
        preselectedUserIds={dialog?.kind === 'group' ? dialog.preselectedUserIds : []}
        isGuest={isGuest}
        onOpenChange={(open) => handleDialogOpenChange('group', open)}
      />

      <StartDmDialog
        open={dialog?.kind === 'dm'}
        isGuest={isGuest}
        onOpenChange={(open) => handleDialogOpenChange('dm', open)}
      />
    </div>
  );
};
