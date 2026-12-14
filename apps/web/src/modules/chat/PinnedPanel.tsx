import React, { useMemo } from 'react';
import { ArrowLeft, Loader2, Pin, PinOff, X } from 'lucide-react';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import type { Member, Message } from '../../api/clients/chat';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { voiceSeconds } from '../../lib/voiceMessage';
import type { UserProfile } from '../../types/achilles';
import { useRoomArchived } from './ArchivedRoom';
import { PHONE_BAR_CLEAR } from './phoneRoom';
import { PhoneRoomBar, PhoneRoomTitle } from './PhoneRoomBar';
import {
  buildMemberDisplayProfile,
  createConversationNameLookup,
  formatConversationListTime,
} from './chatHelpers';
import { attachmentSnippet } from './state/quoteReply';
import { VoicePreview } from './VoicePreview';

export interface PinnedPanelProps {
  pins: readonly Message[];
  loading: boolean;
  /** The list could not load; shows a Try again in place of "No pinned messages". */
  failed?: boolean;
  onRetry?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onJump: (messageId: string) => void;
  onUnpin?: (messageId: string) => void;
  canUnpin?: boolean;
  onClose: () => void;
  /** Returns to the details panel the list was opened from. */
  onBack?: () => void;
  members: readonly Member[];
  usersById: Map<string, UserProfile>;
  timeZone: string;
}

function previewForPinned(msg: Message): string {
  const trimmed = msg.body.replace(/\s+/g, ' ').trim();
  if (trimmed.length > 0) return trimmed;
  if (msg.attachments.length === 1 && voiceSeconds(msg.attachments[0]) !== null) return attachmentSnippet(msg.attachments);
  if (msg.attachments.length > 0) {
    return `${msg.attachments.length} attachment${msg.attachments.length === 1 ? '' : 's'}`;
  }
  return 'Message';
}

/**
 * Right-side pinned messages panel (newest first). Clicking an entry jumps to the message.
 * Covers the room below 1024px with a Back button; Escape closes it before the room.
 */
export const PinnedPanel: React.FC<PinnedPanelProps> = ({
  pins,
  loading,
  failed = false,
  onRetry,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onJump,
  onUnpin,
  canUnpin = false,
  onClose,
  onBack,
  members,
  usersById,
  timeZone,
}) => {
  const archived = useRoomArchived();
  const isPhone = useIsPhone();
  const membersById = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) map.set(m.userId, m);
    return map;
  }, [members]);

  const nameOf = useMemo(
    () => createConversationNameLookup(members, usersById),
    [members, usersById]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.stopPropagation();
    onClose();
  };

  return (
    <aside
      aria-label="Pinned messages"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex h-full flex-col outline-none"
    >
      {isPhone ? (
        <PhoneRoomBar backLabel={onBack ? 'Back to details' : 'Back'} onBack={onBack ?? onClose}>
          <PhoneRoomTitle title="Pinned messages" status={pins.length > 0 ? `${pins.length} pinned` : undefined} />
        </PhoneRoomBar>
      ) : (
        <div className="h-14 px-2 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {onBack && (
              <Button
                variant="ghost"
                size="iconSm"
                aria-label="Back to details"
                onClick={onBack}
                className="shrink-0"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            )}
            <h2 className="text-sm font-semibold text-foreground truncate">Pinned messages</h2>
            {pins.length > 0 && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                {pins.length}
              </span>
            )}
          </div>

          <Tooltip content="Close pinned messages">
            <Button
              variant="ghost"
              size="iconSm"
              aria-label="Close pinned messages"
              onClick={onClose}
              className="shrink-0"
            >
              <X className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      )}

      <div className={cn('flex-1 overflow-y-auto p-3 space-y-2', PHONE_BAR_CLEAR)}>
        {loading && pins.length === 0 ? (
          <AchillesLoader label="Loading pinned messages…" className="py-12" />
        ) : failed && pins.length === 0 ? (
          <div role="status" className="py-12 px-4 text-center space-y-2">
            <p className="text-sm font-medium text-foreground">Couldn't load the pinned messages</p>
            {onRetry && (
              <Button variant="outline" size="sm" onClick={onRetry}>
                Try again
              </Button>
            )}
          </div>
        ) : pins.length === 0 ? (
          <div className="py-12 px-4 text-center space-y-2">
            <div className="mx-auto h-10 w-10 rounded-xl border border-border bg-muted/50 text-muted-foreground flex items-center justify-center">
              <Pin className="h-4 w-4" />
            </div>
            <p className="text-sm font-medium text-foreground">No pinned messages</p>
            <p className="text-xs text-muted-foreground">
              Pin important messages to keep them easy to find for everyone in this conversation.
            </p>
          </div>
        ) : (
          <>
            {pins.map((msg) => {
              const sender = buildMemberDisplayProfile(
                msg.senderId,
                membersById.get(msg.senderId),
                usersById
              );
              const pinnedBy = msg.pinnedBy ? nameOf(msg.pinnedBy) : 'Member';
              const timeLabel = formatConversationListTime(msg.createdAt, timeZone);

              return (
                <div
                  key={msg.id}
                  className="group/pin relative rounded-xl bg-muted transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-soft-2"
                >
                  <button
                    type="button"
                    onClick={() => onJump(msg.id)}
                    className="w-full p-3 text-left cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.99] transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]"
                  >
                    <div className="flex items-center justify-between gap-2 pr-7">
                      <div className="flex items-center gap-2 min-w-0">
                        <UserAvatar user={sender.profile} size="xs" />
                        <span className="text-xs font-semibold text-foreground truncate">
                          {sender.displayName}
                        </span>
                      </div>
                      {timeLabel && (
                        <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                          {timeLabel}
                        </span>
                      )}
                    </div>

                    <p className="mt-1.5 text-sm text-foreground leading-snug line-clamp-3 break-words">
                      <VoicePreview text={previewForPinned(msg)} />
                    </p>

                    <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 truncate">
                        <Pin className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>Pinned by {pinnedBy}</span>
                      </span>
                      <span className="text-primary font-medium opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/pin:opacity-100 transition-opacity duration-150 shrink-0">
                        Jump
                      </span>
                    </div>
                  </button>

                  {canUnpin && onUnpin && !archived && (
                    <Tooltip content="Unpin message" side="left">
                      <button
                        type="button"
                        aria-label="Unpin message"
                        onClick={() => onUnpin(msg.id)}
                        className="absolute top-2.5 right-2.5 h-6 w-6 max-md:top-0 max-md:right-0 max-md:h-11 max-md:w-11 inline-flex items-center justify-center rounded-md text-muted-foreground opacity-0 max-md:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/pin:opacity-100 focus-visible:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-opacity duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <PinOff className="h-3.5 w-3.5" />
                      </button>
                    </Tooltip>
                  )}
                </div>
              );
            })}

            {hasMore && onLoadMore && (
              <div className="pt-1 flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Loading more…</span>
                    </>
                  ) : (
                    'Load more pinned'
                  )}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
