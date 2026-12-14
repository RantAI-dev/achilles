import React, { useEffect, useRef } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import type { UserProfile } from '../../../types/achilles';
import { resolveIanaTimeZone } from '../../chat/state/messageGroups';
import { MeetingChatAnnouncer } from './MeetingChatAnnouncer';
import { MeetingChatComposer } from './MeetingChatComposer';
import { MeetingChatList, type MeetingChatToast } from './MeetingChatList';
import type { MeetingChat } from './useMeetingChat';

interface MeetingChatPanelProps {
  meeting: MeetingDetail;
  chat: MeetingChat;
  currentUserId: string;
  timeZone?: string;
  getUserById: (id: string) => UserProfile;
  showToast: MeetingChatToast;
  /** Host only, while chat is off for everyone else. Turns chat back on. */
  onTurnOnChat?: () => void;
  /** Reports whether the list sits at the bottom, for the read mark. */
  onAtBottomChange?: (atBottom: boolean) => void;
}

/** The meeting Chat panel body: timeline, access notice, composer, and screen-reader announcements. */
export const MeetingChatPanel: React.FC<MeetingChatPanelProps> = ({
  meeting,
  chat,
  currentUserId,
  timeZone,
  getUserById,
  showToast,
  onTurnOnChat,
  onAtBottomChange,
}) => {
  const { access } = chat;
  const tz = resolveIanaTimeZone(timeZone);
  const finePointer = useMediaQuery('(pointer: fine)');
  const panelRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const focusedOnOpenRef = useRef(false);

  // Opening by the bar button: keyboard-sized pointers go straight to the box, others to the panel.
  // Mount only, so a meeting switch with the panel open never steals focus either.
  useEffect(() => {
    if (finePointer && access.composer !== 'hidden' && composerRef.current) {
      composerRef.current.focus({ preventScroll: true });
      focusedOnOpenRef.current = true;
      return;
    }
    panelRef.current?.focus({ preventScroll: true });
    // Mount-only by design (see above).
  }, []);

  // The box can appear after the panel mounts (the meeting goes live a poll later): finish the
  // move then, but only while focus is still parked on the panel — never steal it back from a
  // control the person has since moved to.
  useEffect(() => {
    if (focusedOnOpenRef.current || !finePointer || access.composer === 'hidden') return;
    if (!composerRef.current) return;
    const active = document.activeElement;
    if (active === panelRef.current || active === document.body || active === null) {
      composerRef.current.focus({ preventScroll: true });
      focusedOnOpenRef.current = true;
    }
  }, [access.composer, finePointer]);

  const ownParticipant = meeting.participants.find((p) => p.userId === currentUserId);
  const isHost = Boolean(
    ownParticipant && (ownParticipant.role === 'host' || meeting.hostId === currentUserId)
  );
  const lobbyWaiting =
    meeting.status === 'live' &&
    !isHost &&
    (ownParticipant?.admissionState === 'pending' || ownParticipant?.admissionState === 'waiting');
  const lobbyEmpty =
    lobbyWaiting && chat.messages.length === 0 && chat.unsent.length === 0;

  const showComposer = access.composer !== 'hidden';

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col overflow-hidden focus:outline-none"
    >
      <MeetingChatAnnouncer
        key={`${currentUserId}:${meeting.id}`}
        lastLive={chat.lastLive}
        canRead={access.canRead}
        currentUserId={currentUserId}
        getUserById={getUserById}
      />

      {!access.canRead ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center">
          <p className="text-sm text-muted-foreground">{access.notice}</p>
        </div>
      ) : (
        <>
          <MeetingChatList
            meetingId={meeting.id}
            status={chat.status === 'off' ? 'loading' : chat.status}
            messages={chat.messages}
            unsent={chat.unsent}
            hasOlder={chat.hasOlder}
            isLoadingOlder={chat.isLoadingOlder}
            olderFailed={chat.olderFailed}
            onLoadOlder={chat.loadOlder}
            onReload={chat.reload}
            onRetry={chat.retry}
            onRemove={chat.remove}
            currentUserId={currentUserId}
            timeZone={tz}
            getUserById={getUserById}
            showToast={showToast}
            lobbyEmpty={lobbyEmpty}
            onAtBottomChange={onAtBottomChange}
          />
          {access.notice && (
            <div
              className={cn(
                'flex shrink-0 items-center justify-between gap-2 bg-muted/35 px-3 py-2',
                !showComposer && 'border-t border-border'
              )}
            >
              <p role="status" className="text-xs text-muted-foreground">{access.notice}</p>
              {access.showTurnOnChat && onTurnOnChat && (
                <Button type="button" variant="outline" size="sm" onClick={onTurnOnChat}>
                  <span>Turn on</span>
                </Button>
              )}
            </div>
          )}
          {showComposer && (
            <MeetingChatComposer
              currentUserId={currentUserId}
              meetingId={meeting.id}
              readOnly={access.composer === 'readonly'}
              onSend={chat.send}
              textareaRef={composerRef}
            />
          )}
        </>
      )}
    </div>
  );
};
