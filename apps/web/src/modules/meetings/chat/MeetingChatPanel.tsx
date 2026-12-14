import React, { useEffect, useRef, useState } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import type { UserProfile } from '../../../types/achilles';
import { resolveIanaTimeZone } from '../../chat/state/messageGroups';
import { MeetingChatComposer } from './MeetingChatComposer';
import { MeetingChatList, type MeetingChatToast } from './MeetingChatList';
import type { MeetingChatLiveMessage } from './meetingChatSync';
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
  const [announcement, setAnnouncement] = useState({ id: '', text: '' });
  const lastLiveRef = useRef<MeetingChatLiveMessage | null>(chat.lastLive);

  // Announce each new message from someone else once. Opening the panel seeds the ref with the
  // latest live message, so the backlog is not read; older pages never touch lastLive.
  useEffect(() => {
    const live = chat.lastLive;
    const prev = lastLiveRef.current;
    lastLiveRef.current = live;
    if (!live || live.message.id === prev?.message.id) return;
    if (live.message.senderId === currentUserId) return;
    const name = getUserById(live.message.senderId).name;
    setAnnouncement({ id: live.message.id, text: `${name}: ${live.message.body}` });
  }, [chat.lastLive, currentUserId, getUserById]);

  // A removed person may not read the chat, so the last announcement goes with the list.
  useEffect(() => {
    if (!access.canRead) setAnnouncement({ id: '', text: '' });
  }, [access.canRead]);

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
      <div aria-live="polite" className="sr-only">
        {/* Keyed by message, so the same text twice is a new node and is read again. */}
        <span key={announcement.id}>{announcement.text}</span>
      </div>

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
