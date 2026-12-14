import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, MessageSquare, X } from 'lucide-react';
import { toast } from 'sonner';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import type { ConversationKind, Member, QuotedMessage } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { useChatQueryClient } from '../../api/queries/chatKeys';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import type { UserProfile } from '../../types/achilles';
import { buildMemberDisplayProfile, createConversationNameLookup } from './chatHelpers';
import { DaySeparator } from './DaySeparator';
import { MessageBubble } from './MessageBubble';
import { MessageRunView } from './MessageRunView';
import type { Buzz, ChatMessage } from './mentionBuzzTypes';
import { groupMessages, membersWhoCanSee, resolveIanaTimeZone } from './state/messageGroups';
import { threadQueryKey, type ThreadLog } from './state/threadLog';
import { QUOTE_HIGHLIGHT_MS, useJumpToQuoted } from './state/useJumpToQuoted';
import { useGroupHandleLookup } from './state/useMentionGroups';
import { PHONE_BAR_CLEAR, PHONE_COMPOSER_CLEAR, PHONE_JUMP } from './phoneRoom';
import { PhoneRoomBar, PhoneRoomTitle } from './PhoneRoomBar';
import { OutgoingVoices } from './OutgoingVoiceBubble';
import { useVoiceOutbox } from './state/voiceOutbox';
import { JumpToLatestButton } from './JumpToLatestButton';
import { useTimelineScroll } from './useTimelineScroll';

export interface ThreadPanelProps {
  conversationId: string;
  conversationKind: ConversationKind;
  root: ChatMessage | null;
  replies: readonly ChatMessage[];
  loading: boolean;
  hasOlder: boolean;
  loadingOlder?: boolean;
  onLoadOlder: () => void | Promise<unknown>;
  onClose: () => void;
  members: readonly Member[];
  usersById: Map<string, UserProfile>;
  currentUser: UserProfile;
  isGuest: boolean;
  /** Quote a root or reply into the thread composer's reply bar (W2-17). */
  onQuoteReply?: (message: ChatMessage) => void;
  /** Jumps to a top-level message quoted by the thread root; owned by the main timeline. */
  onJumpToMainQuoted?: (quoted: QuotedMessage) => void;
  onToggleReaction?: (messageId: string, emoji: string, reacted: boolean) => void;
  onTogglePin?: (messageId: string, pinned: boolean) => void;
  onBuzz?: (messageId: string) => void;
  getBuzzReceipts?: (messageId: string) => {
    buzzes: readonly Buzz[];
    loading: boolean;
    open?: boolean;
  };
  onBuzzReceiptsOpenChange?: (messageId: string, open: boolean) => void;
  renderComposer?: (threadRootId: string) => React.ReactNode;
}

function hasOpenPopover(target: EventTarget | null): boolean {
  if (typeof document !== 'undefined' && document.querySelector('[data-chat-popover]')) {
    return true;
  }
  return target instanceof HTMLElement && Boolean(target.closest('[aria-expanded="true"]'));
}

/**
 * Right-side thread panel showing the root message, replies, and a composer slot.
 * Covers the room below 1024px with a Back button; Escape closes it before the room.
 */
export const ThreadPanel: React.FC<ThreadPanelProps> = ({
  conversationId,
  conversationKind,
  root,
  replies,
  loading,
  hasOlder,
  loadingOlder = false,
  onLoadOlder,
  onClose,
  members,
  usersById,
  currentUser,
  isGuest,
  onQuoteReply,
  onJumpToMainQuoted,
  onToggleReaction,
  onTogglePin,
  onBuzz,
  getBuzzReceipts,
  onBuzzReceiptsOpenChange,
  renderComposer,
}) => {
  const membersById = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) map.set(m.userId, m);
    return map;
  }, [members]);

  const nameOf = useMemo(
    () => createConversationNameLookup(members, usersById),
    [members, usersById]
  );
  const threadMessages = useMemo(() => (root ? [root, ...replies] : replies), [root, replies]);
  // A reply is hidden from whoever cannot see its root, so its read receipt leaves them out.
  const replyReaders = useMemo(
    () => (root ? membersWhoCanSee(members, root.seq) : members),
    [root, members]
  );
  const groupHandleOf = useGroupHandleLookup(threadMessages, isGuest);

  const timeZone = useMemo(
    () => resolveIanaTimeZone(currentUser.timezone),
    [currentUser.timezone]
  );

  const replySections = useMemo(
    () => groupMessages(replies, currentUser.id, timeZone),
    [replies, currentUser.id, timeZone]
  );

  const replyCount = root ? Math.max(root.replyCount ?? 0, replies.length) : replies.length;

  const repliesLabel = replyCount === 0 ? 'No replies yet' : replyCount === 1 ? '1 reply' : `${replyCount} replies`;
  const isPhone = useIsPhone();

  // A quote click inside the thread stays here: the root header (when the root is quoted) or the
  // quoted reply, paging the thread's own list when needed. The root's own quote is a top-level
  // message and belongs to the main timeline.
  const listRef = useRef<HTMLDivElement>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    []
  );

  const queryClient = useChatQueryClient();
  const epoch = useSessionEpoch();
  const rootId = root?.id ?? null;
  // The jump reads the thread cache, not the props: a page it has just awaited has merged into the
  // cache, but this panel has not re-rendered with it yet.
  const threadJump = useJumpToQuoted(conversationId, {
    findLoaded: useCallback(
      (id: string) => {
        if (rootId === id) return root;
        const cached = rootId
          ? queryClient.getQueryData<ThreadLog>(threadQueryKey(epoch, conversationId, rootId))
          : undefined;
        return cached?.replies.find((m) => m.id === id) ?? replies.find((m) => m.id === id) ?? null;
      },
      [queryClient, epoch, conversationId, rootId, root, replies]
    ),
    loadOlderPage: useCallback(() => Promise.resolve(onLoadOlder()), [onLoadOlder]),
    hasOlder: useCallback(() => hasOlder, [hasOlder]),
  });

  const loadOlderReplies = () => {
    void Promise.resolve(onLoadOlder()).catch((err: unknown) => {
      toast.error(formatMutationError(err));
    });
  };

  const flashHighlight = (id: string) => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    setHighlightId(id);
    highlightTimer.current = setTimeout(() => setHighlightId(null), QUOTE_HIGHLIGHT_MS);
  };

  const handleReplyQuotedClick = (quoted: QuotedMessage) => {
    void threadJump(quoted).then((msg) => {
      if (msg) flashHighlight(msg.id);
    });
  };

  useEffect(() => {
    if (!highlightId || !listRef.current) return;
    const container = listRef.current;
    const el =
      root && highlightId === root.id
        ? container.querySelector('[data-thread-root="true"]')
        : Array.from(container.querySelectorAll('[data-message-id]')).find(
            (n) => n.getAttribute('data-message-id') === highlightId
          );
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [highlightId, replies, root]);

  const outgoing = useVoiceOutbox(`${conversationId}:thread:${rootId ?? ''}`, (blobId) =>
    replies.some((r) => r.attachments.some((a) => a.blobId === blobId))
  );

  // The thread list pins to its newest reply the same way the main timeline does (W2-21).
  const threadScroll = useTimelineScroll({
    scopeKey: rootId ?? '',
    scrollRef: listRef,
    firstId: replies[0]?.id ?? null,
    lastId: replies[replies.length - 1]?.id ?? null,
    pendingCount: outgoing.length,
    highlightActive:
      highlightId !== null &&
      (highlightId === rootId || replies.some((r) => r.id === highlightId)),
    lastSenderId: replies[replies.length - 1]?.senderId ?? null,
    selfUserId: currentUser.id,
  });

  // A highlight belongs to the thread it was set in; a different thread starts with none.
  useEffect(() => {
    setHighlightId(null);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
  }, [rootId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (hasOpenPopover(e.target)) return;
    e.stopPropagation();
    onClose();
  };

  const rootSender = root
    ? buildMemberDisplayProfile(root.senderId, membersById.get(root.senderId), usersById)
    : null;

  return (
    <aside
      aria-label="Thread"
      data-composer-scope
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex h-full flex-col outline-none"
    >
      {isPhone ? (
        <PhoneRoomBar backLabel="Back" onBack={onClose}>
          <PhoneRoomTitle title="Thread" status={repliesLabel} />
        </PhoneRoomBar>
      ) : (
        <div className="h-14 pl-4 pr-2 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <MessageSquare className="h-4 w-4 text-primary shrink-0" />
            <h2 className="text-sm font-semibold text-foreground truncate">Thread</h2>
            {replyCount > 0 && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                {replyCount}
              </span>
            )}
          </div>

          <Tooltip content="Close thread">
            <Button
              variant="ghost"
              size="iconSm"
              aria-label="Close thread"
              onClick={onClose}
              className="shrink-0"
            >
              <X className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      )}

      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={listRef}
          onScroll={threadScroll.onScroll}
          className={cn(
            'flex-1 min-h-0 overflow-y-auto px-3 md:px-4 py-3 space-y-3 [overflow-anchor:none] max-md:overflow-x-hidden',
            PHONE_BAR_CLEAR,
            PHONE_COMPOSER_CLEAR
          )}
        >
          {loading && !root ? (
            <AchillesLoader label="Loading thread…" className="py-12" />
          ) : !root ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              Thread message could not be loaded.
            </div>
          ) : (
            <>
              <div
                data-thread-root="true"
                className={`space-y-1.5 rounded-md ${
                  root && highlightId === root.id ? 'ring-2 ring-primary/60' : ''
                }`}
              >
                {rootSender && (
                  <div className="flex items-center gap-2">
                    <UserAvatar user={rootSender.profile} size="xs" showPresence />
                    <span className="text-xs font-medium text-foreground">
                      {rootSender.displayName}
                    </span>
                  </div>
                )}
                <MessageBubble
                  conversationId={conversationId}
                  conversationKind={conversationKind}
                  message={root}
                  isSelf={root.senderId === currentUser.id}
                  position="single"
                  members={members}
                  timeZone={timeZone}
                  showMeta
                  selfUserId={currentUser.id}
                  canReply={false}
                  canPin={!isGuest}
                  canBuzz={!isGuest}
                  nameOf={nameOf}
                  groupHandleOf={groupHandleOf}
                  onQuoteReply={onQuoteReply}
                  onQuotedClick={onJumpToMainQuoted}
                  onToggleReaction={onToggleReaction}
                  onTogglePin={onTogglePin}
                  onBuzz={onBuzz}
                  buzzes={getBuzzReceipts?.(root.id)?.buzzes}
                  buzzesLoading={getBuzzReceipts?.(root.id)?.loading}
                  buzzReceiptsOpen={getBuzzReceipts?.(root.id)?.open}
                  onBuzzReceiptsOpenChange={onBuzzReceiptsOpenChange}
                />
              </div>

              <div className="flex items-center gap-2 py-1">
                <div className="h-px flex-1 bg-border" />
                <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                  {repliesLabel}
                </span>
                <div className="h-px flex-1 bg-border" />
              </div>

              {hasOlder && (
                <div className="flex justify-center">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loadingOlder}
                    onClick={loadOlderReplies}
                  >
                    {loadingOlder ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Loading older…</span>
                      </>
                    ) : (
                      'Load older replies'
                    )}
                  </Button>
                </div>
              )}

              {loading && replies.length === 0 ? (
                <AchillesLoader label="Loading replies…" className="py-6" />
              ) : replies.length === 0 && outgoing.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  Start the discussion by replying below.
                </p>
              ) : (
                <div className="space-y-3">
                  {replySections.map((section) => (
                    <div key={section.dayKey} className="space-y-2.5">
                      <DaySeparator dayKey={section.dayKey} timeZone={timeZone} />
                      {section.runs.map((run) => (
                        <MessageRunView
                          key={`${run.senderId}-${run.messages[0]?.id ?? ''}`}
                          conversationId={conversationId}
                          conversationKind={conversationKind}
                          run={run}
                          members={replyReaders}
                          membersById={membersById}
                          usersById={usersById}
                          timeZone={timeZone}
                          selfUserId={currentUser.id}
                          isGuest={isGuest}
                          allowReply={false}
                          allowPin={false}
                          allowBuzz={!isGuest}
                          highlightedMessageId={highlightId}
                          nameOf={nameOf}
                          groupHandleOf={groupHandleOf}
                          onQuoteReply={onQuoteReply}
                          onQuotedClick={handleReplyQuotedClick}
                          onToggleReaction={onToggleReaction}
                          onBuzz={onBuzz}
                          getBuzzReceipts={getBuzzReceipts}
                          onBuzzReceiptsOpenChange={onBuzzReceiptsOpenChange}
                        />
                      ))}
                    </div>
                  ))}
                  <OutgoingVoices items={outgoing} />
                </div>
              )}
            </>
          )}
        </div>
        {/* On a phone the button floats over the composer; elsewhere it has a row under the list. It
            appears only when the reader is scrolled away from the bottom, so shrinking the scroller from
            below never moves the content in view. */}
        {threadScroll.showJumpToLatest && (
          <div className={cn('flex h-10 shrink-0 items-center justify-center', PHONE_JUMP)}>
            <JumpToLatestButton onClick={threadScroll.jumpToLatest} />
          </div>
        )}
      </div>

      {root && renderComposer && <div className="shrink-0">{renderComposer(root.id)}</div>}
    </aside>
  );
};
