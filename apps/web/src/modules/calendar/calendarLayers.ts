import { isTeamMember } from '../../lib/permissions';
import type { CalendarTone } from '../../lib/calendarTone';
import type { CalendarLayer, Team, UserProfile } from '../../types/achilles';
import type { CalendarViewEvent } from './calendarMappers';

export interface CalendarLayerItem {
  id: CalendarLayer;
  label: string;
  tone: CalendarTone;
}

/** The calendars in the sidebar, named for this viewer. */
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

/** The calendar one event is on: its own team, rooms even for a guest, and whose personal calendar. */
type LabelledEvent = Pick<CalendarViewEvent, 'layer' | 'teamId' | 'organizerId' | 'organizerDisplayName'>;
export function eventCalendarLabel(ev: LabelledEvent, viewer: UserProfile, teams: readonly Team[]): string {
  if (ev.layer === 'rooms') return 'Meeting rooms';
  if (ev.layer === 'team') return teams.find((t) => t.id === ev.teamId)?.name ?? calendarLayerItems(viewer, teams)[1].label;
  const owner = ev.organizerId === viewer.id || !ev.organizerDisplayName ? viewer.name : ev.organizerDisplayName;
  return `Personal (${owner.split(' ')[0]})`;
}
