import React, { useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import type { ConversationKind, Member } from '../../api/clients/chat';
import { Button } from '../../components/ui/button';
import type { UserProfile } from '../../types/achilles';
import { DaySeparator } from './DaySeparator';
import { MessageRunView } from './MessageRunView';
import { PendingMessageBubble } from './PendingMessageBubble';
import { groupMessages, resolveIanaTimeZone } from './state/messageGroups';
import type { MessageLog } from './state/messageLog';

interface MessageListProps {
  conversationId: string;
  conversationKind: ConversationKind;
  log: MessageLog | undefined;
  isLoading: boolean;
  isError: boolean;
  members: Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onRetry: (key: string) => void;
}

export const MessageList: React.FC<MessageListProps> = ({
  conversationId,
  conversationKind,
  log,
  isLoading,
  isError,
  members,
  usersById,
  currentUser,
  loadingOlder,
  onLoadOlder,
  onRetry,
}) => {
  const membersById = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) {
      map.set(m.userId, m);
    }
    return map;
  }, [members]);

  const timeZone = useMemo(
    () => resolveIanaTimeZone(currentUser.timezone),
    [currentUser.timezone]
  );

  const messages = log?.messages ?? [];
  const pending = log?.pending ?? [];

  const daySections = useMemo(
    () => groupMessages(messages, currentUser.id, timeZone),
    [messages, currentUser.id, timeZone]
  );

  if (isLoading && !log) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 text-muted-foreground">
        <div role="status" className="inline-flex items-center gap-2 text-xs font-medium">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading messages…</span>
        </div>
      </div>
    );
  }

  if (isError && !log) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          Could not load messages for this conversation.
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-3 md:px-6 py-4">
      {log?.hasOlder && (
        <div className="flex justify-center pb-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingOlder}
            onClick={onLoadOlder}
          >
            {loadingOlder ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Loading older…</span>
              </>
            ) : (
              'Load older messages'
            )}
          </Button>
        </div>
      )}

      {messages.length === 0 && pending.length === 0 ? (
        <div className="h-full min-h-[180px] flex items-center justify-center text-center text-sm text-muted-foreground">
          No messages yet. Say hello to start the conversation.
        </div>
      ) : (
        <div className="space-y-3">
          {daySections.map((section) => (
            <div key={section.dayKey} className="space-y-3">
              <DaySeparator dayKey={section.dayKey} timeZone={timeZone} />
              {section.runs.map((run) => (
                <MessageRunView
                  key={`${run.senderId}-${run.messages[0]?.id ?? ''}`}
                  conversationId={conversationId}
                  conversationKind={conversationKind}
                  run={run}
                  members={members}
                  membersById={membersById}
                  usersById={usersById}
                  timeZone={timeZone}
                />
              ))}
            </div>
          ))}
          {pending.map((p) => (
            <PendingMessageBubble key={p.key} pending={p} onRetry={onRetry} />
          ))}
        </div>
      )}
    </div>
  );
};
