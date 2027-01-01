import { createContext } from 'react';
import type { MeetingSessionPhase } from './useMeetingSession';

/**
 * Where the meetings page is shown. The default keeps the page inline, which is how the module
 * behaves without the shell: mount, unmount and list changes drive the session as before.
 * The shell's layer instead keeps the module mounted outside the page slot while a session is
 * live, portals the page into the slot while it is showing, and floats a window while away.
 */
export interface MeetingPlacement {
  inline: boolean;
  /** The element inside the main area the page portals into while showing. */
  slot: HTMLElement | null;
  /** The page is hidden (another module, Docs, or the phone list) while a session is live. */
  away: boolean;
  /** Portal target for notices while away: a fixed host above every overlay. */
  noticeHost: HTMLElement | null;
  /** The live meeting's id; while set, the page stays on it whatever the list picks. */
  pinnedId: string | null;
  onActiveSession: (meetingId: string | null, phase: MeetingSessionPhase) => void;
  onReturnToMeeting: () => void;
}

export const MeetingPlacementContext = createContext<MeetingPlacement>({
  inline: true,
  slot: null,
  away: false,
  noticeHost: null,
  pinnedId: null,
  onActiveSession: () => {},
  onReturnToMeeting: () => {},
});
