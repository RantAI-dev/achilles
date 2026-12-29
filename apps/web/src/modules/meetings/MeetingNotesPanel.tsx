import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Sparkles } from 'lucide-react';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import type { UserProfile } from '../../types/achilles';
import {
  isMeetingActionPushed,
  markMeetingActionPushed,
  usePushedMeetingActions,
  type MeetingNotes,
} from './state/meetingNotes';
import { clearMeetingActionFocus, useMeetingActionFocus } from './state/meetingActionFocus';
import { MeetingActionWork } from './MeetingWorkControls';

const HEADING = 'mb-2 text-[13px] font-semibold text-foreground';

interface MeetingNotesPanelProps {
  meetingId: string;
  meetingTitle: string;
  isIdle: boolean;
  notes: MeetingNotes;
  isGuest: boolean;
  getUserById: (id: string) => UserProfile;
  /** On the page of a past meeting: no strip, no inner scroll, the page scrolls instead. */
  inline?: boolean;
}

export const MeetingNotesPanel: React.FC<MeetingNotesPanelProps> = ({
  meetingId,
  meetingTitle,
  isIdle,
  notes,
  isGuest,
  getUserById,
  inline = false,
}) => {
  const [tab, setTab] = useState<'minutes' | 'transcript'>('minutes');
  const pushedActions = usePushedMeetingActions();
  const actionFocus = useMeetingActionFocus();
  const [highlighted, setHighlighted] = useState<{
    actionItemId: string;
    nonce: number;
  } | null>(null);
  const handledFocusRef = useRef<number | null>(null);

  useEffect(() => {
    if (!actionFocus || actionFocus.meetingId !== meetingId) return;
    if (handledFocusRef.current === actionFocus.nonce) return;
    handledFocusRef.current = actionFocus.nonce;
    setTab('minutes');
    setHighlighted({ actionItemId: actionFocus.actionItemId, nonce: actionFocus.nonce });
  }, [actionFocus, meetingId]);

  useEffect(() => {
    if (!highlighted) return;
    const run = () => {
      const target = Array.from(
        document.querySelectorAll<HTMLElement>('[data-meeting-action-id]'),
      ).find((el) => el.getAttribute('data-meeting-action-id') === highlighted.actionItemId);
      if (target) {
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'center' });
        }
        if (typeof target.focus === 'function') target.focus({ preventScroll: true });
      }
      clearMeetingActionFocus(highlighted.nonce);
    };
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(run);
      return () => {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      };
    }
    run();
    return undefined;
  }, [highlighted, tab, notes.actionItems]);

  return (
    <div className={inline ? 'flex flex-col gap-4' : 'flex flex-col flex-1 min-h-0'}>
      <div className={inline ? 'self-start' : 'p-3 border-b border-border'}>
        <SegmentedControl<'minutes' | 'transcript'>
          size="sm"
          fullWidth={!inline}
          value={tab}
          onValueChange={setTab}
          ariaLabel="Meeting notes view"
          options={[
            { value: 'minutes', label: 'Minutes', icon: <Sparkles className="h-3.5 w-3.5" /> },
            { value: 'transcript', label: 'Transcript', count: notes.transcript.length },
          ]}
        />
      </div>

      {/* Headings and lists on the panel, no boxes inside it (DESIGN: no box inside a box). */}
      <div className={inline ? undefined : 'flex-1 overflow-y-auto px-4 pt-4 pb-24'}>
        {tab === 'minutes' ? (
          <>
            <h3 className={HEADING}>{isIdle ? 'Agenda' : 'Summary'}</h3>
            <p className="text-sm leading-relaxed text-foreground/90">{notes.executiveSummary}</p>

            <h3 className={`${HEADING} mt-6`}>Decisions</h3>
            {notes.keyDecisions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No decisions recorded yet.</p>
            ) : (
              <ul className="space-y-2.5">
                {notes.keyDecisions.map((d, i) => (
                  <li key={i} className="flex items-start gap-2.5 text-sm leading-snug text-foreground/90">
                    <CheckCircle2 aria-hidden className="mt-px h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{d}</span>
                  </li>
                ))}
              </ul>
            )}

            <h3 className={`${HEADING} mt-6`}>Action items</h3>
            {notes.actionItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">Action items show here once Copilot finds them.</p>
            ) : (
              <ul className="-mx-2">
                {notes.actionItems.map((item) => {
                  const isHighlighted = highlighted?.actionItemId === item.id;
                  return (
                    <li
                      key={item.id}
                      data-meeting-action-id={item.id}
                      data-meeting-action-highlighted={isHighlighted ? 'true' : undefined}
                      tabIndex={-1}
                      className={cn(
                        'space-y-1.5 rounded-lg px-2 py-2 outline-none hover:bg-muted/60',
                        isHighlighted && 'ring-2 ring-primary/40',
                      )}
                    >
                      <p className="text-sm font-medium leading-snug text-foreground">{item.title}</p>
                      <MeetingActionWork
                        meetingId={meetingId}
                        meetingTitle={meetingTitle}
                        projectId={notes.projectId}
                        action={item}
                        isGuest={isGuest}
                        pushed={isMeetingActionPushed(pushedActions, meetingId, item.id)}
                        onPushed={() => markMeetingActionPushed(meetingId, item.id)}
                        getUserById={getUserById}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : notes.transcript.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No transcript yet.</p>
        ) : (
          <div className="space-y-4">
            {notes.transcript.map((entry) => {
              const speaker = getUserById(entry.speakerId);
              return (
                <div key={entry.id} className="flex items-start gap-2.5">
                  <UserAvatar user={speaker} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="text-sm font-semibold text-foreground">{speaker.name}</span>
                      <span className="text-xs text-muted-foreground tabular-nums">{entry.timestamp}</span>
                    </div>
                    <p className="mt-0.5 text-sm leading-relaxed text-foreground/85">{entry.text}</p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
