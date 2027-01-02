import React, { useEffect, useMemo, useRef } from 'react';
import { Copy, Loader2, RotateCcw } from 'lucide-react';
import type { MeetingMessage } from '../../../api/clients/meetings';
import { Button } from '../../../components/ui/button';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import type { UserProfile } from '../../../types/achilles';
import { JumpToLatestButton } from '../../chat/JumpToLatestButton';
import { MessageText } from '../../chat/MessageText';
import { resolveIanaTimeZone } from '../../chat/state/messageGroups';
import { useTimelineScroll } from '../../chat/useTimelineScroll';
import { groupMeetingMessages } from './meetingChatRows';
import type { MeetingChatUnsent } from './meetingChatSync';

export type MeetingChatToast = (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void;

interface MeetingChatListProps {
  meetingId: string;
  status: 'loading' | 'error' | 'ready';
  messages: readonly MeetingMessage[];
  unsent: readonly MeetingChatUnsent[];
  hasOlder: boolean;
  isLoadingOlder: boolean;
  olderFailed: boolean;
  onLoadOlder: () => void;
  onReload: () => void;
  onRetry: () => void;
  onRemove: (key: string) => void;
  currentUserId: string;
  timeZone?: string;
  getUserById: (id: string) => UserProfile;
  showToast: MeetingChatToast;
  /** Someone waiting in the lobby with nothing readable yet (plan Panel 9). */
  lobbyEmpty?: boolean;
  /** Reports after every commit whether the list sits at the bottom, for the read mark. */
  onAtBottomChange?: (atBottom: boolean) => void;
}

/** Distance from the top of the scroller that triggers loading older messages. */
const LOAD_OLDER_TOP_PX = 80;

/** The meeting chat timeline: session dividers, sender runs, unsent rows, scroll pinning. */
export const MeetingChatList: React.FC<MeetingChatListProps> = ({
  meetingId,
  status,
  messages,
  unsent,
  hasOlder,
  isLoadingOlder,
  olderFailed,
  onLoadOlder,
  onReload,
  onRetry,
  onRemove,
  currentUserId,
  timeZone,
  getUserById,
  showToast,
  lobbyEmpty = false,
  onAtBottomChange,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tz = resolveIanaTimeZone(timeZone);

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    [tz]
  );
  const formatTime = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : timeFormatter.format(date);
  };

  const sections = useMemo(
    () => groupMeetingMessages(messages, currentUserId, tz),
    [messages, currentUserId, tz]
  );
  const selfUser = getUserById(currentUserId);

  const timelineScroll = useTimelineScroll({
    scopeKey: meetingId,
    scrollRef,
    firstId: messages[0]?.id ?? null,
    lastId: messages[messages.length - 1]?.id ?? null,
    pendingCount: unsent.length,
    highlightActive: false,
    lastSenderId: messages[messages.length - 1]?.senderId ?? null,
    selfUserId: currentUserId,
  });

  // The list knows the bottom after the commit that landed the newest message; the parent does
  // not guess it from "Jump to latest".
  const atBottom = timelineScroll.isAtBottom;
  useEffect(() => {
    onAtBottomChange?.(atBottom);
  }, [atBottom, onAtBottomChange]);

  const loadOlderIfAllowed = () => {
    if (hasOlder && !isLoadingOlder && !olderFailed) onLoadOlder();
  };

  // A list shorter than the panel has no scrollbar to scroll, so older pages load by themselves.
  // Runs after every commit: a load that cleared the failure, a resize remount, or a new page can
  // each leave the list fitting again. The guards keep it to one load at a time and stop on failure.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !(el.clientHeight > 0)) return;
    if (el.scrollHeight > el.clientHeight) return;
    loadOlderIfAllowed();
  });

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    timelineScroll.onScroll(e);
    if (e.currentTarget.scrollTop <= LOAD_OLDER_TOP_PX) loadOlderIfAllowed();
  };

  const copyMessage = async (body: string) => {
    try {
      // navigator.clipboard does not exist on plain http; that is a failed copy, not a crash.
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (!clipboard?.writeText) throw new Error('clipboard unavailable');
      await clipboard.writeText(body);
      showToast('Message copied');
    } catch {
      showToast('Could not copy the message', undefined, 'info');
    }
  };

  if (status === 'loading' && messages.length === 0 && unsent.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-muted-foreground">
        <div role="status" className="inline-flex items-center gap-2 text-xs font-medium">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading messages…</span>
        </div>
      </div>
    );
  }

  if (status === 'error' && messages.length === 0 && unsent.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
        <p role="alert" className="text-sm text-muted-foreground">
          Could not load messages.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          Try again
        </Button>
      </div>
    );
  }

  const isEmpty = messages.length === 0 && unsent.length === 0;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {status === 'error' && (
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
          <p role="alert" className="text-xs text-muted-foreground">
            Could not load messages.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onReload}>
            Reload messages
          </Button>
        </div>
      )}
      <div
        ref={scrollRef}
        data-vaul-no-drag
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4 [overflow-anchor:none]"
      >
        {hasOlder && (
          <div className="flex justify-center pb-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isLoadingOlder}
              onClick={onLoadOlder}
            >
              {isLoadingOlder ? (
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

        {isEmpty ? (
          <div className="flex h-full min-h-[180px] items-center justify-center text-center text-sm text-muted-foreground">
            {lobbyEmpty
              ? 'Messages show here when the host lets you in.'
              : 'No messages yet.'}
          </div>
        ) : (
          <div className="space-y-5">
            {sections.map((section) => (
              <section key={section.sessionNumber} className="space-y-3">
                <div
                  role="separator"
                  aria-label={section.label}
                  className="flex items-center justify-center"
                >
                  <span className="select-none rounded-full border border-border/60 bg-muted/75 px-3 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {section.label}
                  </span>
                </div>
                {section.runs.map((run) => {
                  const user = getUserById(run.senderId);
                  const first = run.messages[0];
                  return (
                    <div
                      key={`${run.senderId}-${first?.id ?? ''}`}
                      className="flex items-start gap-2.5"
                    >
                      <UserAvatar user={user} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-sm font-medium text-foreground">
                            {run.isSelf ? 'You' : user.name}
                          </span>
                          {first && (
                            <time
                              dateTime={first.createdAt}
                              className="text-xs text-muted-foreground tabular-nums"
                            >
                              {formatTime(first.createdAt)}
                            </time>
                          )}
                        </div>
                        <div className="mt-0.5 space-y-0.5">
                          {run.messages.map((message) => (
                            <div
                              key={message.id}
                              data-message-id={message.id}
                              className="group flex items-start gap-1"
                            >
                              <div className="min-w-0 flex-1">
                                <MessageText body={message.body} isPlain />
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="iconSm"
                                aria-label="Copy message"
                                onClick={() => void copyMessage(message.body)}
                                className="shrink-0 opacity-0 transition-opacity duration-150 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
                              >
                                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              </Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </section>
            ))}

            {unsent.length > 0 && (
              <div className="flex items-start gap-2.5">
                <UserAvatar user={selfUser} size="sm" />
                <div className="min-w-0 flex-1 space-y-2">
                  <span className="text-sm font-medium text-foreground">You</span>
                  {unsent.map((item) => (
                    <div key={item.key} data-unsent-key={item.key} className="space-y-1">
                      <MessageText body={item.body} isPlain />
                      {item.status === 'sending' ? (
                        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Sending…</span>
                        </p>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <span role="alert" className="text-xs text-destructive">
                            {item.reason ?? 'Not sent.'}
                          </span>
                          {item.canRetry && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={onRetry}
                              className="h-6 px-2 text-xs"
                            >
                              <RotateCcw className="h-3 w-3" aria-hidden="true" />
                              <span>Try again</span>
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label="Remove failed message"
                            onClick={() => onRemove(item.key)}
                            className="h-6 px-2 text-xs"
                          >
                            <span>Remove</span>
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {timelineScroll.showJumpToLatest && (
        <div className="flex h-10 shrink-0 items-center justify-center">
          <JumpToLatestButton onClick={timelineScroll.jumpToLatest} />
        </div>
      )}
    </div>
  );
};
