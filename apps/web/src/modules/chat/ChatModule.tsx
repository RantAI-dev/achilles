import React, { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { AddMembersDialog } from './AddMembersDialog';
import { Composer } from './Composer';
import { ConversationHeader } from './ConversationHeader';
import { MessageList } from './MessageList';
import { NewChannelDialog } from './NewChannelDialog';
import { StartDmDialog } from './StartDmDialog';
import { chatNav, useChatNav } from './state/chatNav';
import { useDocumentVisible } from './state/useDocumentVisible';
import {
  useChatActions,
  useConversations,
  useMembers,
  useMessageLog,
} from './state/useChat';

export const ChatModule: React.FC = () => {
  const { currentUser, users } = useAchilles();
  const isGuest = currentUser.orgRole === 'guest';

  const { activeConversationId, dialog } = useChatNav();
  const conversationsQuery = useConversations();
  const conversations = conversationsQuery.data ?? [];
  const chatActions = useChatActions();

  const activeConversation = useMemo(
    () =>
      conversations.find((c) => c.id === activeConversationId) ??
      conversations[0] ??
      null,
    [conversations, activeConversationId]
  );

  const activeId = activeConversation?.id ?? null;

  useEffect(() => {
    if (!activeConversationId && conversations.length > 0) {
      chatNav.setActiveConversationId(conversations[0].id);
    }
  }, [activeConversationId, conversations]);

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
    <div className="h-full flex flex-col bg-background">
      {!activeConversation ? (
        conversationsQuery.isLoading ? (
          <div className="h-full flex items-center justify-center p-8 text-muted-foreground">
            <div role="status" className="inline-flex items-center gap-2 text-xs font-medium">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading conversations…</span>
            </div>
          </div>
        ) : (
          <div className="h-full flex items-center justify-center bg-background p-8">
            <div className="max-w-sm text-center space-y-2">
              <p className="text-base font-semibold text-foreground">No channels available</p>
              <p className="text-sm text-muted-foreground">
                You do not currently have access to any chat channels or direct messages.
              </p>
            </div>
          </div>
        )
      ) : (
        <>
          <ConversationHeader
            conversation={activeConversation}
            memberCount={members.length > 0 ? members.length : activeConversation.memberCount}
            isGuest={isGuest}
            usersById={usersById}
            onOpenAddMembers={() => chatNav.openMembersDialog()}
          />

          <MessageList
            conversationId={activeConversation.id}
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
