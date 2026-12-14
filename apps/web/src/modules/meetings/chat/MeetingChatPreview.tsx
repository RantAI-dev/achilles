import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { MeetingMessage } from '../../../api/clients/meetings';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import type { UserProfile } from '../../../types/achilles';
import { focusMeetingPanelButton } from '../MeetingSidePanel';

export const MEETING_CHAT_PREVIEW_DISMISS_MS = 5000;

export interface MeetingChatPreviewTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMERS: MeetingChatPreviewTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface MeetingChatPreviewProps {
  /** The newest message from someone else that arrived live, or null. Loads and catch-ups never land here. */
  liveMessage: MeetingMessage | null;
  currentUserId: string;
  /** While the Chat panel is open its own region announces and this one stays silent. */
  panelOpen: boolean;
  /** This person may read the chat; false (a kick) removes the preview at once. */
  canPreview: boolean;
  /** The person is connected to the meeting. */
  connected: boolean;
  getUserById: (id: string) => UserProfile;
  onOpenChat: () => void;
  timers?: MeetingChatPreviewTimers;
}

/**
 * The newest live message over the stage while Chat is closed, plus its screen-reader announcement.
 * A live message only becomes the preview when it arrives while the panel is closed and the person
 * is connected, so one read in the panel never resurfaces after it closes. The card never takes
 * focus when it appears, and it holds still while the pointer or keyboard focus is on it. Its width
 * is capped at 55% of the stage as well as 320 px, so on a narrow stage it stays clear of the
 * floating self view at the bottom right.
 */
export const MeetingChatPreview: React.FC<MeetingChatPreviewProps> = ({
  liveMessage,
  currentUserId,
  panelOpen,
  canPreview,
  connected,
  getUserById,
  onOpenChat,
  timers = DEFAULT_TIMERS,
}) => {
  const [arrival, setArrival] = useState<MeetingMessage | null>(null);
  const [announcement, setAnnouncement] = useState({ id: '', text: '' });
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;

  // Arrival is judged against the gates at the moment the live message changes, not on later
  // re-renders, so opening and closing the panel cannot resurrect a message already dealt with.
  const seenLiveIdRef = useRef<string | null>(null);
  const gateRef = useRef({ panelOpen, canPreview, connected });
  gateRef.current = { panelOpen, canPreview, connected };

  useEffect(() => {
    if (!liveMessage) {
      // The log was reset (removed, let in again): what was shown may no longer be readable.
      seenLiveIdRef.current = null;
      setArrival(null);
      setAnnouncement({ id: '', text: '' });
      return;
    }
    if (liveMessage.id === seenLiveIdRef.current) return;
    seenLiveIdRef.current = liveMessage.id;
    if (liveMessage.senderId === currentUserId) return;
    const gate = gateRef.current;
    if (gate.panelOpen || !gate.canPreview || !gate.connected) return;
    setArrival(liveMessage);
    setAnnouncement({
      id: liveMessage.id,
      text: `${getUserById(liveMessage.senderId).name}: ${liveMessage.body}`,
    });
  }, [liveMessage, currentUserId, getUserById]);

  // Opening Chat hands announcements to the panel, and a message read there never previews again.
  useEffect(() => {
    if (!panelOpen) return;
    setArrival(null);
    setAnnouncement({ id: '', text: '' });
  }, [panelOpen]);

  // A kick, the end of the meeting or a disconnect removes the preview at once.
  useEffect(() => {
    if (!canPreview) {
      setArrival(null);
      setAnnouncement({ id: '', text: '' });
    } else if (!connected) {
      setArrival(null);
    }
  }, [canPreview, connected]);

  useEffect(() => {
    if (!arrival || held) return;
    const handle = timers.setTimeout(() => setArrival(null), MEETING_CHAT_PREVIEW_DISMISS_MS);
    return () => timers.clearTimeout(handle);
  }, [arrival, held, timers]);

  const sender = arrival ? getUserById(arrival.senderId) : null;
  const showCard = Boolean(
    arrival && sender && !panelOpen && canPreview && connected
  );

  // A card that goes away under the pointer sends no leave event; the next one must not stay held.
  useEffect(() => {
    if (showCard) return;
    setHovered(false);
    setFocused(false);
  }, [showCard]);

  return (
    <>
      <div aria-live="polite" className="sr-only">
        {/* Keyed by message, so the same text twice is a new node and is read again. */}
        <span key={announcement.id}>{announcement.text}</span>
      </div>
      {showCard && arrival && sender && (
        <div
          data-meeting-chat-preview=""
          className="absolute bottom-3 left-3 z-20 w-[min(320px,55%)]"
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
          }}
        >
          <div className="flex items-start gap-1 rounded-xl border border-white/15 bg-zinc-900/95 p-3 text-zinc-100 shadow-xl">
            <button
              type="button"
              onClick={onOpenChat}
              className="flex min-w-0 flex-1 items-start gap-2.5 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <UserAvatar user={sender} size="sm" />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{sender.name}</span>
                <span className="mt-0.5 line-clamp-2 block text-sm text-zinc-300">{arrival.body}</span>
              </span>
            </button>
            <button
              type="button"
              aria-label="Dismiss message preview"
              onClick={() => {
                setArrival(null);
                focusMeetingPanelButton('chat');
              }}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </>
  );
};
