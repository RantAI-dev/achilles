import React from 'react';
import { CircleDot, Hand, Maximize2, Minimize2, MonitorUp, MoreHorizontal, Square, UserPlus } from 'lucide-react';
import { MEETING_REACTIONS, type MeetingReaction } from '../../api/media/mediaSession';
import {
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import { formatMeetingChatUnreadBadge } from './chat/meetingChatSeen';
import { controlButtonClass } from './stage/controls/ControlButton';
import type { StageMode, StageViewState } from './stage/stageLayout';
import type { FullscreenControl } from './stage/useFullscreen';

export interface MeetingBarMoreProps {
  /** Omit when the user cannot share. While sharing, pass it with `sharing` so the item stops the share. */
  onShare?: () => void;
  /** Labels the share item "Stop sharing". */
  sharing?: boolean;
  /** Omit to hide the Raise hand item (calls have no hand). */
  handRaised?: boolean;
  onRaiseHand?: () => void;
  /** Omit to hide the Add people item (calls add people by ringing, not here). */
  onAddPeople?: () => void;
  /** Omit to hide the Record item (non-hosts, calls, and capability-off starts). */
  onStartRecording?: () => void;
  /** Shown while a recording is active, even if capture was switched off mid-recording. */
  onStopRecording?: () => void;
  /** Shows a disabled Saving item in place of Record while the finished file is being written. */
  recordingFinishing?: boolean;
  /** Labels the stop item "Stopping..." and disables it while the stop is in flight. */
  recordingStopping?: boolean;
  /** Labels the record item "Starting..." and disables it while a start is in flight. */
  recordingStarting?: boolean;
  onReact: (reaction: MeetingReaction) => void;
  view?: StageViewState;
  onViewChange?: (next: StageViewState) => void;
  onPictureInPicture?: () => void;
  fullscreen?: FullscreenControl;
  /** On a phone the bar has no room for the panel buttons, so they lead the menu. */
  panels?: { key: string; label: string; icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>; onClick: () => void }[];
  /** Unread chat, shown on More while Chat lives inside it. */
  chatUnread?: number;
}

/** The More button; panels it holds return focus to it (data-meeting-more) when they close. */
function MoreTrigger({ chatUnread }: { chatUnread: number }) {
  const badge = formatMeetingChatUnreadBadge(chatUnread);
  return (
    <MenuTrigger
      aria-label={badge ? `More, ${badge} unread chat ${chatUnread === 1 ? 'message' : 'messages'}` : 'More'}
      data-meeting-more=""
      className={cn(controlButtonClass(), 'relative')}
    >
      <MoreHorizontal aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
      {badge && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-badge px-1 text-[11px] font-semibold tabular-nums text-badge-foreground ring-2 ring-zinc-950"
        >
          {badge}
        </span>
      )}
    </MenuTrigger>
  );
}

/**
 * Below 640 px the centre zone keeps mic, camera and Leave; everything else lives in this menu.
 * The six reactions sit inline, one row, as menu items named by the emoji.
 */
export const MeetingBarMore: React.FC<MeetingBarMoreProps> = ({
  onShare,
  sharing = false,
  handRaised = false,
  onRaiseHand,
  onAddPeople,
  onStartRecording,
  onStopRecording,
  recordingFinishing = false,
  recordingStopping = false,
  recordingStarting = false,
  onReact,
  view,
  onViewChange,
  onPictureInPicture,
  fullscreen,
  panels,
  chatUnread = 0,
}) => (
  <MenuRoot>
    <MoreTrigger chatUnread={chatUnread} />
    <MenuContent aria-label="More options" side="top" align="end">
      {panels && panels.length > 0 && (
        <>
          {panels.map(({ key, label, icon: Icon, onClick }) => (
            <MenuItem key={key} onClick={onClick}>
              <Icon aria-hidden="true" className="h-4 w-4" />
              {label}
            </MenuItem>
          ))}
          <MenuSeparator />
        </>
      )}
      {onShare && (
        <MenuItem onClick={onShare}>
          <MonitorUp aria-hidden="true" className="h-4 w-4" />
          {sharing ? 'Stop sharing' : 'Share screen'}
        </MenuItem>
      )}
      {onRaiseHand && (
        <MenuItem onClick={onRaiseHand}>
          <Hand aria-hidden="true" className="h-4 w-4" />
          {handRaised ? 'Lower hand' : 'Raise hand'}
        </MenuItem>
      )}
      {onAddPeople && (
        <MenuItem onClick={onAddPeople}>
          <UserPlus aria-hidden="true" className="h-4 w-4" />
          Add people
        </MenuItem>
      )}
      {onStartRecording && (
        <MenuItem disabled={recordingStarting} onClick={onStartRecording}>
          <CircleDot aria-hidden="true" className="h-4 w-4" />
          {recordingStarting ? 'Starting...' : 'Record'}
        </MenuItem>
      )}
      {recordingFinishing && !onStopRecording && (
        <MenuItem disabled>
          <CircleDot aria-hidden="true" className="h-4 w-4" />
          Saving recording…
        </MenuItem>
      )}
      {onStopRecording && (
        <MenuItem destructive disabled={recordingStopping} onClick={onStopRecording}>
          <Square aria-hidden="true" className="h-4 w-4" />
          {recordingStopping ? 'Stopping...' : 'Stop recording'}
        </MenuItem>
      )}
      <div className="flex items-center gap-1 px-1 py-1.5">
        {MEETING_REACTIONS.map((emoji) => (
          <MenuItem
            key={emoji}
            aria-label={emoji}
            onClick={() => onReact(emoji)}
            className="h-9 w-9 justify-center p-0 text-lg"
          >
            {emoji}
          </MenuItem>
        ))}
      </div>
      {view && onViewChange && (
        <>
          <MenuSeparator />
          <MenuRadioGroup
            value={view.mode}
            onValueChange={(value) => onViewChange({ ...view, mode: value as StageMode })}
          >
            <MenuRadioItem value="auto">Auto layout</MenuRadioItem>
            <MenuRadioItem value="speaker">Speaker view</MenuRadioItem>
            <MenuRadioItem value="gallery">Gallery view</MenuRadioItem>
          </MenuRadioGroup>
          <MenuItem onClick={() => onViewChange({ ...view, hideSelf: !view.hideSelf })}>
            {view.hideSelf ? 'Show my view' : 'Hide my view'}
          </MenuItem>
        </>
      )}
      {onPictureInPicture && (
        <MenuItem onClick={onPictureInPicture}>Picture in picture</MenuItem>
      )}
      {fullscreen?.supported && (
        <MenuItem onClick={() => void fullscreen.toggle()}>
          {fullscreen.isFullscreen ? (
            <Minimize2 aria-hidden="true" className="h-4 w-4" />
          ) : (
            <Maximize2 aria-hidden="true" className="h-4 w-4" />
          )}
          {fullscreen.isFullscreen ? 'Exit full screen' : 'Enter full screen'}
        </MenuItem>
      )}
    </MenuContent>
  </MenuRoot>
);
