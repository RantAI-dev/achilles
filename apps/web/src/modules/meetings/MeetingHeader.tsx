import React from 'react';
import { ArrowLeft, CalendarDays } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { setActiveMeetingId } from './state/meetingsNav';
import { describeMeeting } from './state/meetingPresentation';

interface MeetingHeaderProps {
  meeting: MeetingDetail;
  joinRefused?: boolean;
  /** Opens the meeting's event in Calendar; omitted when the meeting has none. */
  onOpenCalendarEvent?: () => void;
}

/**
 * The slim page header: the title and, beside it, Live or why the meeting is closed. An upcoming
 * meeting shows no status, since its time is on the page. New Meeting lives in the list.
 */
export const MeetingHeader: React.FC<MeetingHeaderProps> = ({ meeting, joinRefused = false, onOpenCalendarEvent }) => {
  const presentation = describeMeeting(meeting, { joinRefused });

  return (
    <header className="h-14 px-3 sm:px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
      <div className="flex items-center gap-2.5 min-w-0">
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
        <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground truncate">{meeting.title}</h1>
        {presentation.tone === 'live' && (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium text-[var(--cal-today)]">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse" />
            {presentation.label}
          </span>
        )}
        {presentation.tone === 'muted' && (
          <span className="shrink-0 text-[13px] text-muted-foreground">{presentation.label}</span>
        )}
      </div>

      {onOpenCalendarEvent && (
        <Tooltip content="Open in Calendar">
          <Button
            variant="ghost"
            size="iconSm"
            aria-label="Open in Calendar"
            onClick={onOpenCalendarEvent}
            className="shrink-0 text-muted-foreground"
          >
            <CalendarDays className="h-4 w-4" />
          </Button>
        </Tooltip>
      )}
    </header>
  );
};
