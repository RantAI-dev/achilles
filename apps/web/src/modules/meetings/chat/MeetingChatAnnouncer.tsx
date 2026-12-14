import React, { useEffect, useRef, useState } from 'react';
import type { UserProfile } from '../../../types/achilles';
import type { MeetingChatLiveMessage } from './meetingChatSync';

interface MeetingChatAnnouncerProps {
  lastLive: MeetingChatLiveMessage | null;
  canRead: boolean;
  currentUserId: string;
  getUserById: (id: string) => UserProfile;
}

/**
 * Screen-reader live region for meeting chat. Keyed per `(currentUserId, meetingId)` by the
 * parent so switching person or meeting clears old text and seeds the ref without moving focus.
 */
export const MeetingChatAnnouncer: React.FC<MeetingChatAnnouncerProps> = ({
  lastLive,
  canRead,
  currentUserId,
  getUserById,
}) => {
  const [announcement, setAnnouncement] = useState({ id: '', text: '' });
  const lastLiveRef = useRef<MeetingChatLiveMessage | null>(lastLive);

  // Announce each new message from someone else once. Mounting seeds the ref with the latest
  // live message so the backlog is not read; older pages never touch lastLive.
  useEffect(() => {
    if (!canRead || !lastLive) {
      lastLiveRef.current = lastLive;
      setAnnouncement({ id: '', text: '' });
      return;
    }
    const prev = lastLiveRef.current;
    lastLiveRef.current = lastLive;
    if (lastLive.message.id === prev?.message.id) return;
    if (lastLive.message.senderId === currentUserId) return;
    const name = getUserById(lastLive.message.senderId).name;
    setAnnouncement({ id: lastLive.message.id, text: `${name}: ${lastLive.message.body}` });
  }, [lastLive, canRead, currentUserId, getUserById]);

  return (
    <div aria-live="polite" className="sr-only">
      {/* Keyed by message, so the same text twice is a new node and is read again. */}
      <span key={announcement.id}>{announcement.text}</span>
    </div>
  );
};
