import React from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { Button } from '../../components/ui/button';
import { setActiveMeetingId } from './state/meetingsNav';
import { describeMeeting } from './state/meetingPresentation';

interface MeetingHeaderProps {
  meeting: MeetingDetail;
  canCreate: boolean;
  onNewMeeting: () => void;
  joinRefused?: boolean;
}

/** The slim page header: the title, the status pill and New Meeting. Host actions live in the bar. */
export const MeetingHeader: React.FC<MeetingHeaderProps> = ({ meeting, canCreate, onNewMeeting, joinRefused = false }) => {
  const presentation = describeMeeting(meeting, { joinRefused });
  const statusLabel = presentation.label;
  const statusPillClass =
    presentation.tone === 'live'
      ? 'border-border bg-muted/40 text-rose-600 dark:text-rose-400'
      : presentation.tone === 'upcoming'
        ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
        : 'border-border bg-muted/40 text-muted-foreground';

  return (
    <header className="h-14 px-3 sm:px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        {/* Below md the list and the page take turns, so this returns to the list. */}
        <Button
          variant="ghost"
          size="iconSm"
          aria-label="Back to meetings"
          onClick={() => setActiveMeetingId(null)}
          className="md:hidden shrink-0"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
          {meeting.title}
        </h1>
        <span
          className={`rounded-md border px-2.5 py-1 text-xs font-mono font-semibold tabular-nums shrink-0 ${statusPillClass}`}
        >
          {statusLabel}
        </span>
      </div>

      {/* On a phone the title needs the room, so New Meeting keeps only its icon there. */}
      {canCreate && (
        <Button variant="default" size="md" onClick={onNewMeeting} className="shrink-0 max-sm:px-2.5">
          <Plus className="h-4 w-4" />
          <span className="max-sm:sr-only">New Meeting</span>
        </Button>
      )}
    </header>
  );
};
