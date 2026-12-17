import React from 'react';
import { Mail, MessageSquare, Phone } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { STATUS_DOT, STATUS_LABELS } from '../../components/ui/UserAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import type { ContactPerson } from './contactPeople';
import { usePersonActions, type PersonAction } from './usePersonActions';

/** Name, department and status share one grid, so the columns line up from row to row. */
export const LIST_GRID = 'grid grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_minmax(0,0.9fr)] items-center gap-4 max-md:grid-cols-[minmax(0,1fr)]';

export const ListShell: React.FC<{ children: React.ReactNode; label: string }> = ({ children, label }) => (
  <div className="mx-auto w-full max-w-[1040px] px-6 pt-3 pb-10" role="list" aria-label={label}>
    {children}
  </div>
);

export const RowAction: React.FC<{ label: string; action: PersonAction; children: React.ReactNode }> = ({ label, action, children }) =>
  action.run ? (
    <Tooltip content={label} side="top">
      <button
        type="button"
        aria-label={label}
        disabled={action.disabled}
        onClick={(e) => {
          e.stopPropagation();
          action.run?.();
        }}
        className="relative z-10 grid h-8 w-8 place-items-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-background hover:text-foreground disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {children}
      </button>
    </Tooltip>
  ) : null;

export const StatusText: React.FC<{ status: ContactPerson['status'] }> = ({ status }) =>
  status ? (
    <span className="flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
      <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-full', STATUS_DOT[status])} />
      <span className="truncate">{STATUS_LABELS[status]}</span>
    </span>
  ) : null;

interface PersonRowProps {
  person: ContactPerson;
  selected: boolean;
  onOpen: (id: string) => void;
}

/**
 * One person: avatar, name and title, department, presence. The whole row opens the profile; on hover
 * or keyboard focus the presence makes way for Message, Call and Email.
 */
const PersonRow: React.FC<PersonRowProps> = ({ person, selected, onOpen }) => {
  const { currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const actions = usePersonActions(person);
  const showPresence = canAccess('presence');
  const hasActions = !!(actions.message.run || actions.call.run || actions.email.run);
  const isYou = person.id === currentUser.id;
  const phoneStatus = showPresence && person.status && person.status !== 'available' ? person.status : null;

  return (
    <div
      role="listitem"
      className={cn(
        'group relative -mx-3 rounded-xl px-3 py-2.5 transition-colors duration-150',
        LIST_GRID,
        selected ? 'bg-hover' : 'hover:bg-hover/70 focus-within:bg-hover/70'
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onOpen(person.id)}
        className="flex min-w-0 items-center gap-3 text-left cursor-pointer focus-visible:outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring/40"
      >
        <span aria-hidden="true" className="inline-flex shrink-0">
          <PersonAvatar userId={person.id} name={person.name} size="md" showPresence={showPresence} />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-foreground">
            {person.name}
            {isYou && <span className="font-normal text-fg-3"> (you)</span>}
          </span>
          {(person.title || phoneStatus) && (
            <span className="block truncate text-[13px] text-fg-2">
              {person.title}
              {/* A phone has no presence column, so anything but Available joins the title line. */}
              {phoneStatus && <span className="md:hidden">{person.title ? ' · ' : ''}{STATUS_LABELS[phoneStatus]}</span>}
            </span>
          )}
        </span>
      </button>
      <span className="truncate text-[13px] text-fg-2 max-md:hidden">{person.departmentName}</span>
      <span className="relative flex h-8 min-w-0 items-center max-md:hidden">
        {showPresence && (
          <span className={cn('min-w-0 transition-opacity duration-150', hasActions && 'group-hover:opacity-0 group-focus-within:opacity-0')}>
            <StatusText status={person.status} />
          </span>
        )}
        {hasActions && (
          <span className="absolute inset-y-0 left-0 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
            <RowAction label={`Message ${person.name}`} action={actions.message}>
              <MessageSquare className="h-4 w-4" />
            </RowAction>
            <RowAction label={`Call ${person.name}`} action={actions.call}>
              <Phone className="h-4 w-4" />
            </RowAction>
            <RowAction label={`Email ${person.name}`} action={actions.email}>
              <Mail className="h-4 w-4" />
            </RowAction>
          </span>
        )}
      </span>
    </div>
  );
};

interface PeopleListProps {
  people: ContactPerson[];
  label: string;
  selectedId: string | null;
  onOpen: (id: string) => void;
  empty: React.ReactNode;
}

export const PeopleList: React.FC<PeopleListProps> = ({ people, label, selectedId, onOpen, empty }) =>
  people.length === 0 ? (
    <>{empty}</>
  ) : (
    <ListShell label={label}>
      {people.map((p) => (
        <PersonRow key={p.id} person={p} selected={p.id === selectedId} onOpen={onOpen} />
      ))}
    </ListShell>
  );

/** The quiet line a list shows when it has nothing: one sentence, no box. Focusable when something has to land on it. */
export const ListEmpty: React.FC<{
  children: React.ReactNode;
  role?: 'alert';
  tabIndex?: number;
  ref?: React.Ref<HTMLParagraphElement>;
}> = ({ children, role, tabIndex, ref }) => (
  <p
    ref={ref}
    role={role}
    tabIndex={tabIndex}
    className={cn('px-6 py-16 text-center text-sm focus:outline-none', role ? 'text-destructive' : 'text-muted-foreground')}
  >
    {children}
  </p>
);
