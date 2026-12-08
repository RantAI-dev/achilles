import React from 'react';
import { DoorOpen, Lock, Plus, ShieldCheck, Unlock } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { Button } from '../../components/ui/button';

interface MeetingHeaderProps {
  meeting: MeetingDetail;
  isHost: boolean;
  canCreate: boolean;
  isPatchPending: boolean;
  onNewMeeting: () => void;
  onToggleLock: () => void;
  onToggleLobby: () => void;
}

export function formatMeetingStatusLabel(meeting: Pick<MeetingDetail, 'status' | 'endReason'>): string {
  if (meeting.status === 'idle') return 'Not started';
  if (meeting.status === 'live') return 'Live';
  switch (meeting.endReason) {
    case 'empty':
      return 'Ended · Everyone left';
    case 'max_duration':
      return 'Ended · Reached 12 hours';
    case 'host_ended':
      return 'Ended · Ended by host';
    default:
      return 'Ended';
  }
}

export const MeetingHeader: React.FC<MeetingHeaderProps> = ({
  meeting,
  isHost,
  canCreate,
  isPatchPending,
  onNewMeeting,
  onToggleLock,
  onToggleLobby,
}) => {
  const statusLabel = formatMeetingStatusLabel(meeting);
  const statusPillClass =
    meeting.status === 'live'
      ? 'border-border bg-muted/40 text-rose-600 dark:text-rose-400'
      : meeting.status === 'idle'
        ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
        : 'border-border bg-muted/40 text-muted-foreground';

  return (
    <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
          {meeting.title}
        </h1>
        <span className="hidden sm:inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
          <ShieldCheck className="h-3.5 w-3.5" />
          Verified Room
        </span>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <span
          className={`rounded-md border px-2.5 py-1 text-xs font-mono font-semibold tabular-nums shrink-0 ${statusPillClass}`}
        >
          {statusLabel}
        </span>

        {isHost && meeting.status !== 'ended' && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPatchPending}
              onClick={onToggleLock}
              aria-label={meeting.isLocked ? 'Unlock meeting' : 'Lock meeting'}
            >
              {meeting.isLocked ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              <span className="hidden md:inline">
                {meeting.isLocked ? 'Unlock meeting' : 'Lock meeting'}
              </span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPatchPending}
              onClick={onToggleLobby}
              aria-label={meeting.isLobbyEnabled ? 'Turn off lobby' : 'Turn on lobby'}
            >
              <DoorOpen className="h-3.5 w-3.5" />
              <span className="hidden md:inline">
                {meeting.isLobbyEnabled ? 'Turn off lobby' : 'Turn on lobby'}
              </span>
            </Button>
          </>
        )}

        {canCreate && (
          <Button variant="default" size="md" onClick={onNewMeeting} className="shrink-0">
            <Plus className="h-4 w-4" />
            <span>New Meeting</span>
          </Button>
        )}
      </div>
    </header>
  );
};
