import type { TeamResponse } from '../../../../api/clients/teams';
import { formatDateLong } from '../../deliveryWork/dates';
import { personName, type PersonOption } from './people';
import type { Draft } from './WorkFieldsForm';

interface Names {
  people: readonly PersonOption[];
  teams: readonly TeamResponse[];
  unknownName: string;
}

const PRIORITIES: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };

/** What the other person saved: short values in full, long ones by name only. */
function savedNow(key: keyof Draft, theirs: Draft, { people, teams, unknownName }: Names): string {
  const date = (label: string, value: string) =>
    value ? `${label} is now ${formatDateLong(value)}.` : `${label} was cleared.`;
  switch (key) {
    case 'title':
      return `Title is now “${theirs.title}”.`;
    case 'priority':
      return `Priority is now ${PRIORITIES[theirs.priority] ?? theirs.priority}.`;
    case 'assigneeId':
      return `Assignee is now ${personName(people, theirs.assigneeId, unknownName)}.`;
    case 'teamId':
      if (!theirs.teamId) return 'Owning team was cleared.';
      return `Owning team is now ${teams.find((team) => team.id === theirs.teamId)?.name ?? 'Team not available'}.`;
    case 'startOn':
      return date('Start date', theirs.startOn);
    case 'dueOn':
      return date('Due date', theirs.dueOn);
    case 'publishOn':
      return date('Publish date', theirs.publishOn);
    case 'labels':
      return theirs.labels ? `Labels are now ${theirs.labels}.` : 'Labels were cleared.';
    case 'description':
      return 'Description was changed.';
    case 'acceptance':
      return 'Acceptance criteria were changed.';
    case 'custom':
      return 'Custom fields were changed.';
  }
}

/** Why a save was refused, in words the person can decide on. */
export function refusedSaveMessage(clashed: readonly (keyof Draft)[], theirs: Draft, names: Names): string {
  if (!clashed.length) {
    return 'Not saved: someone else changed this work first, in fields you did not edit. Latest values were loaded; review your changes and save again.';
  }
  return [
    'Not saved: someone else changed what you edited.',
    ...clashed.map((key) => savedNow(key, theirs, names)),
    'Latest values were loaded. Save again to replace theirs with yours.',
  ].join('\n');
}
