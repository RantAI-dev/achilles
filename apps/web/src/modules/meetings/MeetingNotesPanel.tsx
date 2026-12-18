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

interface MeetingNotesPanelProps {
  meetingId: string;
  meetingTitle: string;
  isIdle: boolean;
  notes: MeetingNotes;
  isGuest: boolean;
  getUserById: (id: string) => UserProfile;
}

export const MeetingNotesPanel: React.FC<MeetingNotesPanelProps> = ({
  meetingId,
  meetingTitle,
  isIdle,
  notes,
  isGuest,
  getUserById,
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
    <div className="flex flex-col flex-1 min-h-0">
      <div className="p-3 border-b border-border">
        <SegmentedControl<'minutes' | 'transcript'>
          size="sm"
          fullWidth
          value={tab}
          onValueChange={setTab}
          ariaLabel="Meeting notes view"
          options={[
            { value: 'minutes', label: 'Minutes', icon: <Sparkles className="h-3.5 w-3.5" /> },
            { value: 'transcript', label: 'Transcript', count: notes.transcript.length },
          ]}
        />
      </div>

      <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-5">
        {tab === 'minutes' ? (
          <>
            <div className="rounded-lg border border-border bg-muted/40 p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-primary mb-1.5">
                {isIdle ? 'Agenda & Kickoff Brief' : 'Executive Summary'}
              </p>
              <p className="text-sm text-foreground/90 leading-relaxed">
                {notes.executiveSummary}
              </p>
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                Key Decisions
              </h3>
              {notes.keyDecisions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                  No key decisions recorded yet.
                </div>
              ) : (
                <ul className="space-y-2">
                  {notes.keyDecisions.map((d, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/35 p-3 text-sm text-foreground/90"
                    >
                      <CheckCircle2 className="h-4 w-4 text-emerald-500 mt-0.5 shrink-0" />
                      <span>{d}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Action Items (1-Click Sync)
                </h3>
                <span className="text-xs font-mono text-muted-foreground">Auto-extracted</span>
              </div>
              {notes.actionItems.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                  Action items will appear here once extracted by Copilot.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {notes.actionItems.map((item) => {
                    const pushed = isMeetingActionPushed(pushedActions, meetingId, item.id);
                    return (
                      <div
                        key={item.id}
                        data-meeting-action-id={item.id}
                        data-meeting-action-highlighted={
                          highlighted?.actionItemId === item.id ? 'true' : undefined
                        }
                        tabIndex={-1}
                        className={cn(
                          'rounded-lg border bg-background/60 p-3.5 space-y-2.5 outline-none',
                          highlighted?.actionItemId === item.id
                            ? 'border-primary/60 ring-2 ring-primary/25'
                            : 'border-border',
                        )}
                      >
                        <p className="text-sm font-medium text-foreground leading-snug">
                          {item.title}
                        </p>
                        <MeetingActionWork
                          meetingId={meetingId}
                          meetingTitle={meetingTitle}
                          projectId={notes.projectId}
                          action={item}
                          isGuest={isGuest}
                          pushed={pushed}
                          onPushed={() => markMeetingActionPushed(meetingId, item.id)}
                          getUserById={getUserById}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="space-y-3.5">
            <div className="rounded-md bg-muted/40 border border-border px-3 py-2 text-xs text-muted-foreground">
              Speaker-tagged transcript synced with verified Achilles accounts.
            </div>
            {notes.transcript.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-muted/20 p-4 text-xs text-muted-foreground text-center">
                No transcript entries recorded yet.
              </div>
            ) : (
              notes.transcript.map((entry) => {
                const speaker = getUserById(entry.speakerId);
                return (
                  <div key={entry.id} className="flex items-start gap-2.5">
                    <UserAvatar user={speaker} size="sm" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {speaker.name}
                        </span>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {entry.timestamp}
                        </span>
                      </div>
                      <p className="mt-0.5 text-sm text-foreground/85 leading-relaxed">
                        {entry.text}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
};
