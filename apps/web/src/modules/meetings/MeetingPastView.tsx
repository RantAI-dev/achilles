import React from 'react';
import { CalendarCheck2, CalendarX2 } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { getTimezoneIana } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { UserProfile } from '../../types/achilles';
import { MeetingNotesPanel } from './MeetingNotesPanel';
import { MeetingRecordingsPanel, type RecordingToast } from './MeetingRecordingsPanel';
import type { MeetingNotes } from './state/meetingNotes';
import { formatOccurrence, useMeetingOccurrence } from './state/meetingSchedule';

interface MeetingPastViewProps {
  meeting: MeetingDetail;
  closed: 'ended' | 'expired';
  /** Why it ended, e.g. "Ended by host"; ended meetings only. */
  endReasonLabel?: string;
  /** Participants, Chat and the other panels, on the right of the title row. */
  toolbar: React.ReactNode;
  isHost: boolean;
  isGuest: boolean;
  viewerZone: string;
  showToast: RecordingToast;
  notes: MeetingNotes | null;
  getUserById: (id: string) => UserProfile;
}

/** Recordings as video cards under a small heading: the page of a past meeting, and below Join in grace. */
export const RecordingsSection: React.FC<{ meetingId: string; isHost: boolean; viewerZone: string; showToast: RecordingToast }> = (props) => (
  <section className="@container flex flex-col gap-3 text-left">
    <h3 className="text-[13px] font-semibold text-foreground">Recordings</h3>
    <MeetingRecordingsPanel {...props} layout="cards" />
  </section>
);

const COPY = {
  ended: { title: 'This meeting has ended', icon: CalendarCheck2 },
  expired: { title: 'This meeting link has expired', icon: CalendarX2 },
} as const;

/** A meeting that is over reads as a page of what came out of it: recordings first, then notes. */
export const MeetingPastView: React.FC<MeetingPastViewProps> = ({
  meeting,
  closed,
  endReasonLabel,
  toolbar,
  isHost,
  isGuest,
  viewerZone,
  showToast,
  notes,
  getUserById,
}) => {
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const occurrence = useMeetingOccurrence(meeting);
  const when = occurrence ? formatOccurrence(occurrence, Date.now(), timeZone) : null;
  const { title, icon: Icon } = COPY[closed];
  const meta = [when, closed === 'ended' ? endReasonLabel : null].filter(Boolean);

  return (
    <div className="@container h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[880px] flex-col gap-8 px-4 py-6 @2xl:px-8 @2xl:py-8">
        <div className="flex flex-wrap items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-muted text-muted-foreground">
            <Icon aria-hidden="true" className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
            <p className="text-[13px] text-muted-foreground">
              {meta.map((piece, i) => (
                <React.Fragment key={piece}>
                  {i > 0 && <span aria-hidden="true"> · </span>}
                  <span>{piece}</span>
                </React.Fragment>
              ))}
              {/* A phone keeps this to one line: the header already says Expired. */}
              {closed === 'expired' && (
                <span className="max-md:hidden">
                  {meta.length > 0 && <span aria-hidden="true"> · </span>}
                  <span>Links close 30 days after the event ends.</span>
                </span>
              )}
            </p>
          </div>
          {toolbar}
        </div>

        {meeting.kind !== 'call' && (
          <RecordingsSection meetingId={meeting.id} isHost={isHost} viewerZone={viewerZone} showToast={showToast} />
        )}

        {notes && (
          <MeetingNotesPanel
            meetingId={meeting.id}
            meetingTitle={meeting.title}
            isIdle={false}
            notes={notes}
            isGuest={isGuest}
            getUserById={getUserById}
            inline
          />
        )}
      </div>
    </div>
  );
};
