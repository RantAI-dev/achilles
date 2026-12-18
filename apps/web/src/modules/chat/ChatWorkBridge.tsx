import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAccess } from '../../api/AccessProvider';
import type { Conversation } from '../../api/clients/chat';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import { useServerNavigation } from '../tasks/serverWork/navigation';
import { openWorkItem } from '../tasks/workCommands/sourceRefs';
import { makeChatSource } from '../tasks/workCommands/sourceRefs';
import { useSourceBacklinks, useSourceWorkController } from '../tasks/workCommands/useSourceWork';
import { WorkBacklinks } from '../tasks/workCommands/WorkBacklinks';

interface ChatWorkContextValue {
  conversation: Conversation;
  showActions: boolean;
  available: boolean;
  disabledReason: string | null;
  openCreate: (messageId: string) => void;
  openLink: (messageId: string) => void;
}

const ChatWorkContext = createContext<ChatWorkContextValue | null>(null);

export function useChatWork(): ChatWorkContextValue | null {
  return useContext(ChatWorkContext);
}

export interface ChatMessageWorkMenu {
  disabledReason: string | null;
  onCreate?: () => void;
  onLink?: () => void;
}

export function useChatMessageWorkMenu(messageId: string): ChatMessageWorkMenu | null {
  const work = useChatWork();
  if (!work || !work.showActions) return null;
  if (!work.available) {
    return { disabledReason: work.disabledReason ?? 'Work is not available right now.' };
  }
  return {
    disabledReason: null,
    onCreate: () => work.openCreate(messageId),
    onLink: () => work.openLink(messageId),
  };
}

const ChatWorkDialogHost: React.FC<{
  conversation: Conversation;
  messageId: string;
  kind: 'create' | 'link';
  onClose: () => void;
}> = ({ conversation, messageId, kind, onClose }) => {
  const app = useAchilles();
  const source = useMemo(
    () => makeChatSource(conversation, messageId),
    [conversation.id, conversation.kind, conversation.name, messageId]
  );
  const controller = useSourceWorkController({
    source,
    sourceHint: 'Only a link is kept. Message text is not copied into the work item.',
    defaultTitle: '',
    defaultProjectId: null,
    defaultAssigneeId: app.currentUser.id,
    defaultDueDate: null,
    initialDialog: kind,
    onDialogClosed: onClose,
  });
  return <>{controller.dialogs}</>;
};

export const ChatWorkProvider: React.FC<{
  conversation: Conversation;
  children: React.ReactNode;
}> = ({ conversation, children }) => {
  const app = useAchilles();
  const access = useAccess();
  const [target, setTarget] = useState<{ kind: 'create' | 'link'; messageId: string } | null>(null);
  const showActions = access.canAccess('tasks');
  const tasksRoute = access.route('tasks');
  const available =
    showActions &&
    (tasksRoute === 'api' || (tasksRoute === 'demo' && app.isDemoMode));
  const disabledReason =
    showActions && !available
      ? 'Work capture and linking are not available on this server yet.'
      : null;

  useEffect(() => {
    setTarget(null);
  }, [conversation.id]);

  const reportUnavailable = useCallback(() => {
    if (disabledReason) app.showToast('Work unavailable', disabledReason, 'info');
  }, [app, disabledReason]);

  const openCreate = useCallback(
    (messageId: string) => {
      if (!available) {
        reportUnavailable();
        return;
      }
      setTarget({ kind: 'create', messageId });
    },
    [available, reportUnavailable]
  );

  const openLink = useCallback(
    (messageId: string) => {
      if (!available) {
        reportUnavailable();
        return;
      }
      setTarget({ kind: 'link', messageId });
    },
    [available, reportUnavailable]
  );

  const value = useMemo<ChatWorkContextValue>(
    () => ({
      conversation,
      showActions,
      available,
      disabledReason,
      openCreate,
      openLink,
    }),
    [conversation, showActions, available, disabledReason, openCreate, openLink]
  );

  return (
    <ChatWorkContext.Provider value={value}>
      {children}
      {target && (
        <ChatWorkDialogHost
          key={`${target.kind}:${target.messageId}`}
          conversation={conversation}
          messageId={target.messageId}
          kind={target.kind}
          onClose={() => setTarget(null)}
        />
      )}
    </ChatWorkContext.Provider>
  );
};

const ChatMessageWorkLinksInner: React.FC<{
  messageId: string;
  conversationId: string;
  conversation: Conversation;
  isSelf: boolean;
}> = ({ messageId, conversationId, conversation, isSelf }) => {
  const app = useAchilles();
  const access = useAccess();
  const navigation = useServerNavigation();
  const source = useMemo(
    () => makeChatSource({ id: conversationId, kind: conversation.kind, name: conversation.name }, messageId),
    [conversationId, conversation.kind, conversation.name, messageId]
  );
  const { rows, unlink } = useSourceBacklinks(source);
  if (rows.length === 0) return null;
  const openItem = (itemId: string) => {
    if (access.route('tasks') === 'api') {
      navigation.open({ kind: 'item', id: itemId });
      return;
    }
    openWorkItem(app, itemId);
  };
  return (
    <WorkBacklinks
      links={rows}
      onOpen={openItem}
      onUnlink={(linkId) => {
        void unlink(linkId);
      }}
      variant="chips"
      className={cn('mt-1 max-w-full', isSelf && 'justify-end')}
    />
  );
};

/** Visible backlinks under one message, scoped to the current viewer's ACL. */
export const ChatMessageWorkLinks: React.FC<{
  messageId: string;
  conversationId: string;
  isSelf?: boolean;
}> = ({ messageId, conversationId, isSelf = false }) => {
  const work = useChatWork();
  if (!work || !work.showActions || !work.available) return null;
  return (
    <ChatMessageWorkLinksInner
      messageId={messageId}
      conversationId={conversationId}
      conversation={work.conversation}
      isSelf={isSelf}
    />
  );
};
