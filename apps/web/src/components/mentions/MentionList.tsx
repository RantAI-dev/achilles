// The list of people under an `@`. Focus stays where the person types.
import React, { useContext } from 'react';
import { cn } from '../../lib/cn';
import { getInitials } from '../../lib/initials';
import { AchillesContext } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { UserAvatar } from '../ui/UserAvatar';
import { listKey, optionId, useShowOption, type KeyPress } from './listNav';
import type { MentionPerson } from './mentionAt';

interface PeopleKeys<T extends MentionPerson> {
  people: readonly T[];
  marked: number;
  setMarked: (next: number) => void;
  take: (person: T) => void;
  close: () => void;
}

/** True when the list used the key. */
export function peopleKey<T extends MentionPerson>(event: KeyPress, { people, take, ...keys }: PeopleKeys<T>) {
  return listKey(event, { ...keys, count: people.length, take: (index) => take(people[index]) });
}

function avatarProfileFor(person: MentionPerson, users: readonly UserProfile[] | undefined): UserProfile {
  const known = users?.find((u) => u.id === person.id);
  if (known) return known;
  return {
    id: person.id,
    name: person.displayName,
    initials: getInitials(person.displayName),
    role: person.isGuest ? 'Guest' : '',
    orgRole: person.isGuest ? 'guest' : 'member',
    departmentId: '',
    departmentName: '',
    email: '',
    timezone: 'UTC',
    workingHours: '',
    status: 'available',
    avatarColor: '#64748B',
  };
}

export interface MentionListProps<T extends MentionPerson = MentionPerson> {
  id: string;
  people: readonly T[];
  loading: boolean;
  marked: number;
  onMark: (index: number) => void;
  onTake: (person: T) => void;
  className?: string;
  style?: React.CSSProperties;
  ref?: React.Ref<HTMLDivElement>;
}

export function MentionList<T extends MentionPerson = MentionPerson>(props: MentionListProps<T>) {
  const { id, people, loading, marked, onMark, onTake, className, style, ref } = props;
  const app = useContext(AchillesContext);
  useShowOption(id, marked, !style || style.top !== undefined);
  return (
    <div
      ref={ref}
      style={style}
      className={cn(
        'w-64 max-w-full rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg',
        className,
      )}
    >
      <div id={id} role="listbox" aria-label="People to mention" className="max-h-56 overflow-y-auto">
        {people.map((person, index) => (
          <div
            key={person.id}
            id={optionId(id, index)}
            role="option"
            aria-selected={index === marked}
            // A press must not take focus from where the person types.
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => onMark(index)}
            onClick={() => onTake(person)}
            className={cn(
              'flex min-h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm max-md:min-h-11',
              index === marked && 'bg-accent text-accent-foreground',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="inline-flex shrink-0">
                <UserAvatar user={avatarProfileFor(person, app?.users)} size="xs" />
              </span>
              <span data-mention-name="" className="truncate">
                {person.displayName}
              </span>
            </span>
            {person.isGuest && <span className="shrink-0 text-xs text-muted-foreground">Guest</span>}
          </div>
        ))}
      </div>
      {people.length === 0 && (
        <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
          {loading ? 'Searching…' : 'No people found'}
        </p>
      )}
    </div>
  );
}
