import React from 'react';
import { Plus, Video } from 'lucide-react';
import { Tooltip } from '../ui/tooltip';
import { useAccess } from '../../api/AccessProvider';
import { useMeetingsList } from '../../api/queries/useMeetings';
import { isListedMeeting } from '../../modules/meetings/state/listedMeetings';
import {
  setActiveMeetingId,
  setCreateDialogOpen,
  useMeetingsNav,
} from '../../modules/meetings/state/meetingsNav';
import { formatMeetingStatusLabel } from '../../modules/meetings/state/statusLabel';
import { useAchilles } from '../../store/AchillesContext';

export const MeetingsSidebarSection: React.FC = () => {
  const { currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const { activeMeetingId } = useMeetingsNav();
  const { data: allMeetings = [] } = useMeetingsList({ enabled: canAccess('meetings') });
  // Calls are kept out of Rooms & Schedule (docs/calendar-meetings.md); an opened call still renders.
  const meetings = allMeetings.filter(isListedMeeting);
  const isGuest = currentUser.orgRole === 'guest';

  const resolvedActiveId =
    meetings.find((m) => m.id === activeMeetingId)?.id ?? meetings[0]?.id ?? null;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="h-14 px-4 flex items-center justify-between shrink-0">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">Meetings</h2>
        <span className="text-xs text-muted-foreground">Video Rooms</span>
      </div>

      <div className="flex-1 px-2 pb-2 overflow-y-auto scroll-fade-y">
        <div className="px-2 pt-2 mb-1.5 flex items-center justify-between">
          <p className="text-xs font-medium text-muted-foreground">Rooms &amp; Schedule</p>
          {!isGuest && (
            <Tooltip content="New Meeting">
              <button
                type="button"
                onClick={() => setCreateDialogOpen(true)}
                aria-label="New Meeting"
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
        <div className="space-y-2">
          {meetings.map((m) => {
            const active = resolvedActiveId === m.id;
            const badgeLabel = formatMeetingStatusLabel(m);
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => setActiveMeetingId(m.id)}
                className={`w-full text-left rounded-lg border p-3 transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  active
                    ? 'border-transparent bg-brand-soft'
                    : 'border-border bg-background/60 hover:bg-sidebar-accent'
                }`}
              >
                <div className="flex items-center justify-between gap-1 mb-1.5">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      m.status === 'live'
                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : m.status === 'idle'
                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                          : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    <Video className="h-3 w-3" />
                    {badgeLabel}
                  </span>
                </div>
                <p className="text-sm font-semibold text-foreground truncate">{m.title}</p>
                <p className="text-xs text-muted-foreground truncate mt-0.5">
                  {m.kind === 'instant' ? 'Instant room' : 'Scheduled'}
                  {m.isLobbyEnabled ? ' · Lobby on' : ''}
                  {m.isLocked ? ' · Locked' : ''}
                </p>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
