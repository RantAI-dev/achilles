import { isTeamMember } from '../../lib/permissions';
import type { CalendarTone } from '../../lib/calendarTone';
import type { CalendarLayer, Team, UserProfile } from '../../types/achilles';

export interface CalendarLayerItem {
  id: CalendarLayer;
  label: string;
  tone: CalendarTone;
}

/** The calendars in the sidebar, named for this viewer; the event popover names its calendar the same way. */
export function calendarLayerItems(viewer: UserProfile, teams: readonly Team[]): CalendarLayerItem[] {
  const isGuest = viewer.orgRole === 'guest';
  const primaryTeam = teams.find((t) => isTeamMember(viewer.id, t));
  const items: CalendarLayerItem[] = [
    { id: 'personal', label: `Personal (${viewer.name.split(' ')[0]})`, tone: 'green' },
    { id: 'team', label: isGuest ? 'Shared syncs' : primaryTeam ? primaryTeam.name : 'Team syncs', tone: 'blue' },
  ];
  if (!isGuest) items.push({ id: 'rooms', label: 'Meeting rooms', tone: 'orange' });
  return items;
}
