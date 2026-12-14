import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import type { ConversationKind, Member, QuotedMessage } from '../../api/clients/chat';
import { cn } from '../../lib/cn';
import { Button } from '../../components/ui/button';
import type { UserProfile } from '../../types/achilles';
import { createConversationNameLookup } from './chatHelpers';
import { ChatNotice } from './ChatNotice';
import { PHONE_COMPOSER_CLEAR, PHONE_JUMP } from './phoneRoom';
import { cardActionKey } from './CardMessage';
import { DaySeparator, UnreadSeparator } from './DaySeparator';
import { MessageRunView } from './MessageRunView';
import { PendingMessageBubble } from './PendingMessageBubble';
import type { Buzz, ChatMessage } from './mentionBuzzTypes';
import { groupMessages, resolveIanaTimeZone } from './state/messageGroups';
import { useLiveMessageIds } from './state/liveMessages';
import type { MessageLog } from './state/messageLog';
import { firstUnreadId, splitRunAt } from './state/unreadStart';
import { forgetSettledPending } from './state/pendingEnter';
import { mainTimeline } from './state/messagePatches';
import { useMessageActions } from './state/useMessageActions';
import { useGroupHandleLookup } from './state/useMentionGroups';
import { OutgoingVoices } from './OutgoingVoiceBubble';
import { useVoiceOutbox } from './state/voiceOutbox';
import { JumpToLatestButton } from './JumpToLatestButton';
import { useTimelineScroll } from './useTimelineScroll';

interface MessageListProps {
  conversationId: string;
  conversationKind: ConversationKind;
  log: MessageLog | undefined;
  isLoading: boolean;
  isError: boolean;
  /** Loads the messages again after a failure. */
  onReload?: () => void;
  members: Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onRetry: (key: string) => void;
  isGuest?: boolean;
  highlightedMessageId?: string | null;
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
  /** W2-13: the viewer's cut is set, so messages from before they joined are not in this timeline. */
  historyHiddenBeforeJoin?: boolean;
  /** What was unread when the room opened; the "New" divider goes above its first message. */
  unreadSpan?: { after: number; through: number };
}

const EMPTY_MESSAGES: never[] = [];
const NO_UNREAD = { after: 0, through: 0 };

export const MessageList: React.FC<MessageListProps> = ({
  conversationId,
  conversationKind,
  log,
  isLoading,
  isError,
  onReload,
  members,
  usersById,
  currentUser,
  loadingOlder,
  onLoadOlder,
  onRetry,
  isGuest = false,
  highlightedMessageId,
  onOpenThread,
  onQuoteReply,
  onQuotedClick,
  onToggleReaction,
  onTogglePin,
  onBuzz,
  getBuzzReceipts,
  onBuzzReceiptsOpenChange,
  historyHiddenBeforeJoin = false,
  unreadSpan = NO_UNREAD,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const liveMessageIds = useLiveMessageIds(conversationId);
  const cardActions = useMessageActions(conversationId);
  // Busy card actions, one entry per (message, action index); each clears when its own request settles.
  const [busyActionKeys, setBusyActionKeys] = useState<ReadonlySet<string>>(() => new Set());

  const handleCardAction = (messageId: string, index: number, actionId: string, value: unknown) => {
    const key = cardActionKey(messageId, index);
    setBusyActionKeys((prev) => new Set(prev).add(key));
    void cardActions.cardAction(messageId, actionId, value).finally(() => {
      setBusyActionKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    });
  };

  const membersById = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) {
      map.set(m.userId, m);
    }
    return map;
  }, [members]);

  const nameOf = useMemo(
    () => createConversationNameLookup(members, usersById),
    [members, usersById]
  );

  // Chips need group `@handle`s. A guest cannot list groups, so guests see `@handle` as text.
  const groupHandleOf = useGroupHandleLookup(log?.messages ?? EMPTY_MESSAGES, isGuest);

  const timeZone = useMemo(
    () => resolveIanaTimeZone(currentUser.timezone),
    [currentUser.timezone]
  );

  const rawMessages = log?.messages ?? [];
  const messages = useMemo(() => mainTimeline(rawMessages), [rawMessages]);
  const pending = log?.pending ?? [];
  const pendingKeys = useMemo(() => (log?.pending ?? []).map((p) => p.key), [log?.pending]);

  const sentBlobs = useMemo(() => new Set(messages.flatMap((m) => m.attachments.map((a) => a.blobId))), [messages]);
  const outgoing = useVoiceOutbox(
    conversationId,
    (blobId) => sentBlobs.has(blobId) || pending.some((p) => p.attachmentIds.includes(blobId))
  );

  // A send that left the pending list has settled; its enter animation state is no longer needed.
  useEffect(() => {
    forgetSettledPending(conversationId, pendingKeys);
  }, [conversationId, pendingKeys]);

  const unreadId = firstUnreadId(messages, unreadSpan, currentUser.id, log?.hasOlder ?? false);
  const daySections = useMemo(
    () => splitRunAt(groupMessages(messages, currentUser.id, timeZone), unreadId),
    [messages, currentUser.id, timeZone, unreadId]
  );

  const timelineScroll = useTimelineScroll({
    scopeKey: conversationId,
    scrollRef,
    firstId: messages[0]?.id ?? null,
    lastId: messages[messages.length - 1]?.id ?? null,
    pendingCount: pending.length + outgoing.length,
    // Only a highlight whose target is in this timeline counts; a stale one from another scope does not.
    highlightActive: highlightedMessageId != null && messages.some((m) => m.id === highlightedMessageId),
    lastSenderId: messages[messages.length - 1]?.senderId ?? null,
    selfUserId: currentUser.id,
  });

  useEffect(() => {
    if (!highlightedMessageId || !scrollRef.current) return;
    const target = Array.from(scrollRef.current.querySelectorAll('[data-message-id]')).find(
      (el) => el.getAttribute('data-message-id') === highlightedMessageId
    );
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [highlightedMessageId, messages]);

  if (isLoading && !log) {
    return (
      <AchillesLoader label="Loading messages…" className="flex-1" />
    );
  }

  if (isError && !log) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <ChatNotice
          mood="error"
          title="Couldn't load these messages"
          description="Check your connection, then try again."
          onRetry={onReload}
        />
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={timelineScroll.onScroll}
        className={cn(
          'flex flex-1 min-h-0 flex-col overflow-y-auto px-3 md:px-6 py-4 [overflow-anchor:none] *:shrink-0 max-md:overflow-x-hidden',
          // A banner over the timeline already cleared the floating header.
          'max-md:group-has-[[data-room-banners]:empty]/room:pt-[calc(env(safe-area-inset-top)+68px)]',
          PHONE_COMPOSER_CLEAR
        )}
      >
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

        {historyHiddenBeforeJoin && !log?.hasOlder && (
          <p role="note" className="pb-3 text-center text-xs text-muted-foreground">
            Messages before you joined are hidden
          </p>
        )}

        {messages.length === 0 && pending.length === 0 && outgoing.length === 0 ? (
          <div className="flex h-full min-h-[180px] items-center justify-center">
            <ChatNotice mood="chat" title="No messages yet" description="Say hello to start the conversation." />
          </div>
        ) : (
          <div className="@container/timeline mx-auto mt-auto w-full max-w-[860px] space-y-[18px]">
            {/* A container, so a bubble and its hover bar size to the room, not the window. */}
            {daySections.map((section) => (
              <div key={section.dayKey} className="space-y-[18px]">
                <DaySeparator dayKey={section.dayKey} timeZone={timeZone} />
                {section.runs.map((run) => (
                  <React.Fragment key={`${run.senderId}-${run.messages[0]?.id ?? ''}`}>
                    {unreadId !== null && run.messages[0]?.id === unreadId && <UnreadSeparator />}
                    <MessageRunView
                      conversationId={conversationId}
                      conversationKind={conversationKind}
                      run={run}
                      members={members}
                      membersById={membersById}
                      usersById={usersById}
                      timeZone={timeZone}
                      selfUserId={currentUser.id}
                      isGuest={isGuest}
                      highlightedMessageId={highlightedMessageId}
                      nameOf={nameOf}
                      groupHandleOf={groupHandleOf}
                      onOpenThread={onOpenThread}
                      onQuoteReply={onQuoteReply}
                      onQuotedClick={onQuotedClick}
                      onToggleReaction={onToggleReaction}
                      onTogglePin={onTogglePin}
                      onBuzz={onBuzz}
                      getBuzzReceipts={getBuzzReceipts}
                      onBuzzReceiptsOpenChange={onBuzzReceiptsOpenChange}
                      liveMessageIds={liveMessageIds}
                      busyActionKeys={busyActionKeys}
                      onCardAction={handleCardAction}
                    />
                  </React.Fragment>
                ))}
              </div>
            ))}
            {/* The message can arrive before the answer to its own send; a file is never shown twice. */}
            {pending.filter((p) => !p.attachmentIds.some((id) => sentBlobs.has(id))).map((p) => (
              <PendingMessageBubble
                key={p.key}
                conversationId={conversationId}
                pending={p}
                onRetry={onRetry}
                nameOf={nameOf}
                onQuotedClick={onQuotedClick}
              />
            ))}
            <OutgoingVoices items={outgoing} />
          </div>
        )}
      </div>
      {/* On a phone the button floats over the composer; elsewhere it has a row under the list. It
          appears only when the reader is scrolled away from the bottom, so shrinking the scroller from
          below never moves the content in view. */}
      {timelineScroll.showJumpToLatest && (
        <div className={cn('flex h-10 shrink-0 items-center justify-center', PHONE_JUMP)}>
          <JumpToLatestButton onClick={timelineScroll.jumpToLatest} />
        </div>
      )}
    </div>
  );
};
