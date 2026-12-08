import React, { useState } from 'react';
import { Building2, CalendarDays, Clock, Copy, Mail, MessageSquare } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useDepartments } from '../../api/queries/useDepartments';
import { useUserAvailability } from '../../api/queries/useCalendar';
import { useDirectory, useDirectoryEntry } from '../../api/queries/useContacts';
import { ProfileCallButton } from '../../modules/calls/ProfileCallButton';
import { useOpenChatDm } from '../../modules/chat/useOpenChatDm';
import { departmentPath } from '../../modules/contacts/departmentTree';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import {
  formatWorkingHours,
  localTimeIn,
  offsetFromViewer,
  workingState,
  type WorkingState,
} from '../../lib/workingHours';
import { Button } from '../ui/button';
import { availabilityLabel } from './availabilityLabel';
import { PersonAvatar } from './PersonAvatar';
import { ProfileHoursStrip } from './ProfileHoursStrip';

const STATE_LABELS: Record<WorkingState, string> = {
  working: 'Working now',
  off_hours: 'Outside working hours',
  day_off: 'Day off',
  unknown: '',
};

/** `+7 h from you`, `-3 h 30 min from you`; '' when the zone is unknown or the same as the viewer's. */
function offsetLabel(minutes: number | null): string {
  if (!minutes) return '';
  const sign = minutes > 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60);
  const rest = abs % 60;
  return `${sign}${hours} h${rest ? ` ${rest} min` : ''} from you`;
}

interface ProfileCardProps {
  userId: string;
  onClose: () => void;
}

/** The body of a person's profile card. The host decides whether it is a popover or a centred dialog. */
export const ProfileCard: React.FC<ProfileCardProps> = ({ userId, onClose }) => {
  const entry = useDirectoryEntry(userId);
  const { data: directory = [], isSuccess: directoryLoaded, isError: directoryFailed } = useDirectory();
  const { data: departments = [] } = useDepartments();
  const { currentUser, showToast, navigateToEntity } = useAchilles();
  const viewer = useDirectoryEntry(currentUser.id);
  const { canAccess } = useAccess();
  const openChatDm = useOpenChatDm();
  const [now] = useState(() => new Date());
  // Availability and the calendar link are about someone else: the viewer's own card shows neither.
  const isOtherPerson = userId !== currentUser.id;
  const calendarOpen = canAccess('calendar') && isOtherPerson;
  const { data: availability } = useUserAvailability(calendarOpen ? userId : null);
  const availabilityLine = calendarOpen ? availabilityLabel(availability?.status) : null;

  // Before the directory answers, the person may still arrive; once it has, an absent person has
  // left the directory (for example, deactivated since the card was opened).
  if (!entry) {
    return (
      <div className="w-80 max-w-[calc(100vw-2rem)] p-4 space-y-3">
        <p className="text-sm text-muted-foreground">
          {directoryLoaded
            ? 'This person is no longer in the directory.'
            : directoryFailed
              ? 'The directory could not be loaded. Close the card and try again.'
              : 'Loading profile\u2026'}
        </p>
        <Button variant="outline" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }

  const path = departmentPath(departments, entry.departmentId).join(' › ');
  const manager = entry.managerId ? directory.find((e) => e.id === entry.managerId) : undefined;
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const storedLocal = entry.timeZone ? localTimeIn(entry.timeZone, now) : null;
  // An unset stored zone, or one the browser cannot use (legacy display strings like "WIB (GMT+7)"),
  // falls back to the browser zone, exactly like chat. The card names the zone actually used so the
  // two viewers never disagree silently. The hours strip needs the stored zone, so it only renders
  // when that zone works; the fallback only supplies the clock reading.
  const usesBrowserZone = !storedLocal;
  const local = storedLocal ?? localTimeIn(browserZone, now);
  const viewerZone = viewer?.timeZone || browserZone;
  const offset = entry.timeZone ? offsetFromViewer(entry.timeZone, viewerZone, now) : null;
  const workState = workingState(entry.workingHours, entry.timeZone, now);
  const state = STATE_LABELS[workState];
  const hoursText = formatWorkingHours(entry.workingHours) || 'No working hours set';

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(entry.email);
      showToast('Email copied', entry.email, 'info');
    } catch {
      showToast('Could not copy the email', 'The browser blocked the clipboard.', 'info');
    }
  };

  return (
    <div className="w-80 max-w-[calc(100vw-2rem)] p-4 space-y-3.5">
      <div className="flex items-start gap-3">
        <PersonAvatar userId={entry.id} name={entry.displayName} size="md" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground truncate">{entry.displayName}</h2>
          {entry.jobTitle && <p className="text-xs text-muted-foreground truncate">{entry.jobTitle}</p>}
          {availabilityLine && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-foreground">
              <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${availabilityLine.dotClass}`} />
              {availabilityLine.label}
            </p>
          )}
        </div>
      </div>

      <div className="space-y-1.5 text-xs">
        {path && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Building2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate text-foreground">{path}</span>
          </p>
        )}
        {manager && (
          <p className="text-muted-foreground">
            Reports to <strong className="font-medium text-foreground">{manager.displayName}</strong>
          </p>
        )}
        <p className="flex items-center gap-2 text-muted-foreground">
          <Mail className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate font-mono text-foreground">{entry.email}</span>
        </p>
      </div>

      {local && (
        <div className="rounded-md border border-border bg-muted/40 p-3 space-y-2.5">
          <div className="flex items-baseline justify-between gap-2 tabular-nums">
            <span className="flex items-center gap-1.5 text-lg font-semibold text-foreground">
              <Clock className="h-4 w-4 text-muted-foreground" />
              {local.time}
            </span>
            <span className="text-xs text-muted-foreground">{offsetLabel(offset)}</span>
          </div>
          {storedLocal && <ProfileHoursStrip hours={entry.workingHours} local={storedLocal} state={workState} />}
          <p className="text-xs text-muted-foreground">
            {hoursText}
            {state && <span className="text-foreground"> · {state}</span>}
          </p>
          {usesBrowserZone && (
            <p className="text-xs text-muted-foreground">
              Time zone not set or not recognized. Showing this browser's zone ({browserZone}).
            </p>
          )}
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        {canAccess('chat') && (
          <Button
            variant="default"
            size="sm"
            className="flex-1"
            onClick={() => {
              onClose();
              void openChatDm(entry.id, 'dm');
            }}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Message
          </Button>
        )}
        <ProfileCallButton userId={entry.id} onClose={onClose} />
        <Button variant="outline" size="sm" className="flex-1" onClick={() => void copyEmail()}>
          <Copy className="h-3.5 w-3.5" />
          Copy email
        </Button>
      </div>

      {calendarOpen && (
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          onClick={() => {
            // The store is set before the Calendar opens, so the Calendar mounts already overlaying this person.
            onClose();
            useCalendarUiStore.getState().viewUserCalendar(entry.id);
            navigateToEntity('calendar');
          }}
        >
          <CalendarDays className="h-3.5 w-3.5" />
          View Calendar
        </Button>
      )}
    </div>
  );
};
