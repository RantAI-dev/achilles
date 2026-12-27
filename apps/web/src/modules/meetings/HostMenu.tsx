import React from 'react';
import { ShieldCheck } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../components/ui/menu';
import { describeMeeting } from './state/meetingPresentation';
import { controlButtonClass } from './stage/controls/ControlButton';

export interface MeetingHostActions {
  isBusy: boolean;
  onToggleLock: () => void;
  onToggleLobby: () => void;
  onToggleChat: () => void;
  onMuteAll: () => void;
  onEndForAll: () => void;
}

/**
 * The host menu shows for the host of a room that is not closed. A call (kind `call`) has no host
 * menu: its record is the system message in the conversation. A connected host keeps it whatever
 * the cached schedule state says.
 */
export function showsHostMenu(
  meeting: Pick<MeetingDetail, 'status' | 'kind' | 'scheduleState' | 'expiresAt'>,
  isHost: boolean,
  opts?: { joinRefused?: boolean; connected?: boolean }
): boolean {
  if (!isHost || meeting.kind === 'call') return false;
  if (opts?.connected) return true;
  return describeMeeting(meeting, { joinRefused: opts?.joinRefused }).closed === null;
}

/** Lock, lobby, mute everyone and end, in one menu (Zoom's Security menu, Lark's host panel). */
export const HostMenu: React.FC<{ meeting: MeetingDetail; host: MeetingHostActions; triggerClassName?: string; side?: 'top' | 'bottom' }> = ({
  meeting,
  host,
  triggerClassName,
  side = 'top',
}) => (
  <MenuRoot>
    <MenuTrigger aria-label="Host controls" className={triggerClassName ?? controlButtonClass()}>
      <ShieldCheck aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
    </MenuTrigger>
    <MenuContent aria-label="Host controls" side={side} align="end">
      <MenuItem disabled={host.isBusy} onClick={host.onToggleLock}>
        {meeting.isLocked ? 'Unlock meeting' : 'Lock meeting'}
      </MenuItem>
      <MenuItem disabled={host.isBusy} onClick={host.onToggleLobby}>
        {meeting.isLobbyEnabled ? 'Turn off lobby' : 'Turn on lobby'}
      </MenuItem>
      <MenuItem disabled={host.isBusy} onClick={host.onToggleChat}>
        {meeting.isChatEnabled ? 'Turn off chat' : 'Turn on chat'}
      </MenuItem>
      {meeting.status === 'live' && (
        <MenuItem disabled={host.isBusy} onClick={host.onMuteAll}>
          Mute everyone
        </MenuItem>
      )}
      <MenuSeparator />
      <MenuItem destructive disabled={host.isBusy} onClick={host.onEndForAll}>
        End meeting for all
      </MenuItem>
    </MenuContent>
  </MenuRoot>
);
