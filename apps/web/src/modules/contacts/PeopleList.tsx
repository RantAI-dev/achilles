import React from 'react';
import { Mail, MessageSquare, Moon, Phone, type LucideIcon } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { STATUS_LABELS } from '../../components/ui/UserAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { localTimeIn, workingState } from '../../lib/workingHours';
import { useAchilles } from '../../store/AchillesContext';
import { useNow } from '../calls/useNow';
import type { ContactPerson } from './contactPeople';
import { usePersonActions, type PersonAction } from './usePersonActions';

const NARROW_COLUMNS = '@md/list:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_8rem]';
const WIDE_COLUMNS = '@4xl/list:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.3fr)_15rem]';
const WIDE_COLUMNS_WITH_TIME = '@5xl/list:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.3fr)_5rem_15rem]';

/** The columns follow the list's own width, so an open profile beside it folds Email away, not the window size. */
const peopleGrid = (withTime: boolean) =>
  cn('grid items-center gap-4', NARROW_COLUMNS, WIDE_COLUMNS, withTime && WIDE_COLUMNS_WITH_TIME);

/** One row of any Contacts list: text lines up with the page title, a hairline between rows. */
export const LIST_ROW =
  'group relative min-h-14 px-2 py-2 transition-colors duration-150 shadow-[inset_0_-1px_0_var(--border)] max-md:shadow-none max-md:rounded-xl max-md:min-h-[60px]';

/** The quiet column labels over a list, as the app's tables have them. The rows say the same to a screen reader. */
export const ListHeader: React.FC<{ className: string; children: React.ReactNode }> = ({ className, children }) => (
  // The outer box shows and hides it: the grid classes set their own display.
  <div aria-hidden="true" className="sticky top-0 z-20 hidden bg-background shadow-[inset_0_-1px_0_var(--border)] @md/list:block">
    <div className={cn('h-9 px-2 text-[13px] text-fg-3', className)}>{children}</div>
  </div>
);

export const ListShell: React.FC<{ children: React.ReactNode; label: string; header?: React.ReactNode }> = ({ children, label, header }) => (
  <div className="@container/list px-4 pb-10">
    {header}
    <div role="list" aria-label={label}>
      {children}
    </div>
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

/** Presence in words. The avatar beside it carries the coloured dot, so the words stand alone. */
export const StatusText: React.FC<{ status: ContactPerson['status'] }> = ({ status }) =>
  status ? <span className="block truncate text-[13px] text-fg-2">{STATUS_LABELS[status]}</span> : null;

/** The time where they are, with a moon when their working day is over. */
const LocalTimeCell: React.FC<{ person: ContactPerson; now: Date }> = ({ person, now }) => {
  const local = person.timeZone ? localTimeIn(person.timeZone, now) : null;
  if (!local) return <span />;
  const state = workingState(person.workingHours, person.timeZone, now);
  const away = state === 'off_hours' || state === 'day_off';
  return (
    <span className="flex items-center gap-1.5 text-[13px] tabular-nums text-fg-2">
      {local.time}
      {away && (
        <>
          <Moon className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
          <span className="sr-only">{state === 'day_off' ? 'day off' : 'outside working hours'}</span>
        </>
      )}
    </span>
  );
};

interface PersonRowProps {
  person: ContactPerson;
  selected: boolean;
  lead: boolean;
  /** Set when the list shows local times. */
  now: Date | null;
  onOpen: (id: string) => void;
}

/**
 * One person: avatar, name and title, department, email, presence. The whole row opens the profile;
 * Message, Call and Email come in on hover or keyboard focus, beside the presence where there is room
 * and in its place where there is not.
 */
const PersonRow: React.FC<PersonRowProps> = ({ person, selected, lead, now, onOpen }) => {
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
      className={cn(LIST_ROW, peopleGrid(!!now), selected ? 'bg-brand-soft' : 'hover:bg-hover focus-within:bg-hover')}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onOpen(person.id)}
        className="flex min-w-0 items-center gap-3 text-left cursor-pointer focus-visible:outline-none after:absolute after:inset-0 max-md:after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/40"
      >
        <span aria-hidden="true" className="inline-flex shrink-0">
          <PersonAvatar userId={person.id} name={person.name} size="md" showPresence={showPresence} />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-foreground max-md:text-[15px]">
            {person.name}
            {isYou && <span className="font-normal text-fg-3"> (you)</span>}
            {lead && <span className="font-normal text-fg-3"> · Team lead</span>}
          </span>
          {(person.title || phoneStatus) && (
            <span className="block truncate text-[13px] text-fg-2">
              {person.title}
              {/* A narrow list has no presence column, so anything but Available joins the title line. */}
              {phoneStatus && <span className="@md/list:hidden">{person.title ? ' · ' : ''}{STATUS_LABELS[phoneStatus]}</span>}
            </span>
          )}
        </span>
      </button>
      <span className="hidden truncate text-[13px] text-fg-2 @md/list:block">{person.departmentName}</span>
      <span className="hidden truncate text-[13px] text-fg-2 @4xl/list:block">{person.email}</span>
      {now && (
        <span className="hidden @5xl/list:block">
          <LocalTimeCell person={person} now={now} />
        </span>
      )}
      <span className="relative hidden h-8 min-w-0 items-center @md/list:flex">
        {showPresence && (
          <span
            className={cn(
              'min-w-0 transition-opacity duration-150',
              hasActions &&
                'group-hover:opacity-0 group-focus-within:opacity-0 @4xl/list:group-hover:opacity-100 @4xl/list:group-focus-within:opacity-100'
            )}
          >
            <StatusText status={person.status} />
          </span>
        )}
        {hasActions && (
          <span className="absolute inset-y-0 -left-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 @4xl/list:left-auto @4xl/list:right-0">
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
  /** The person who leads the team being listed. */
  leadId?: string | null;
  onOpen: (id: string) => void;
  empty: React.ReactNode;
}

export const PeopleList: React.FC<PeopleListProps> = ({ people, label, selectedId, leadId, onOpen, empty }) => {
  const { canAccess } = useAccess();
  const tick = useNow(60_000);
  // A list where everyone shares one time zone would repeat one time on every row.
  const zones = new Set(people.map((p) => p.timeZone).filter(Boolean));
  const now = canAccess('calendar') && zones.size > 1 ? new Date(tick) : null;
  if (people.length === 0) return <>{empty}</>;
  return (
    <ListShell
      label={label}
      header={
        <ListHeader className={peopleGrid(!!now)}>
          <span>Name</span>
          <span>{people.some((p) => p.departmentName) && 'Department'}</span>
          <span className="hidden @4xl/list:block">Email</span>
          {now && <span className="hidden @5xl/list:block">Local time</span>}
          <span>{canAccess('presence') && 'Status'}</span>
        </ListHeader>
      }
    >
      {people.map((p) => (
        <PersonRow key={p.id} person={p} selected={p.id === selectedId} lead={p.id === leadId} now={now} onOpen={onOpen} />
      ))}
    </ListShell>
  );
};

/** What a list shows when it has nothing: one sentence under a quiet icon. Focusable when something has to land on it. */
export const ListEmpty: React.FC<{
  children: React.ReactNode;
  icon?: LucideIcon;
  role?: 'alert';
  tabIndex?: number;
  ref?: React.Ref<HTMLParagraphElement>;
}> = ({ children, icon: Icon, role, tabIndex, ref }) => (
  <div className="flex flex-col items-center gap-3 px-6 py-20 text-center">
    {Icon && <Icon aria-hidden="true" strokeWidth={1.5} className="h-7 w-7 text-fg-3" />}
    <p
      ref={ref}
      role={role}
      tabIndex={tabIndex}
      className={cn('max-w-[44ch] text-sm text-balance focus:outline-none', role ? 'text-destructive' : 'text-fg-2')}
    >
      {children}
    </p>
  </div>
);
