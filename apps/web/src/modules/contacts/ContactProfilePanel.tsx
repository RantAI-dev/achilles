import React, { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, Copy, Mail, MessageSquare, Phone, X } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useDirectory } from '../../api/queries/useContacts';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { ProfileHoursStrip } from '../../components/profile/ProfileHoursStrip';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { useIsPhone } from '../../lib/phone';
import { formatWorkingHours, localTimeIn, workingState, type WorkingState } from '../../lib/workingHours';
import { useAchilles } from '../../store/AchillesContext';
import { TeamIcon } from '../tasks/workTeams/TeamIcon';
import { ProfileRolesSection } from '../tasks/workTeams/ui/ProfileRolesSection';
import type { ContactPerson } from './contactPeople';
import { StatusText } from './PeopleList';
import { useContactsStore } from './contactsStore';
import { usePersonActions, type PersonAction } from './usePersonActions';

const BIG_AVATAR =
  '[&>.user-avatar]:h-16 [&>.user-avatar]:w-16 [&>.user-avatar]:text-xl [&>span]:h-3.5 [&>span]:w-3.5 [&>span]:right-0 [&>span]:bottom-0 [&>div:only-child]:h-16 [&>div:only-child]:w-16 max-md:[&>.user-avatar]:h-20 max-md:[&>.user-avatar]:w-20 max-md:[&>.user-avatar]:text-2xl max-md:[&>div:only-child]:h-20 max-md:[&>div:only-child]:w-20';

const LINK_ROW =
  '-mx-2 flex min-h-9 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11';

/** Every way to reach them but Message, as an icon with its name on hover. */
const IconAction: React.FC<{ label: string; action: PersonAction; children: React.ReactNode }> = ({ label, action, children }) =>
  action.run ? (
    <Tooltip content={label} side="bottom">
      <Button variant="outline" size="icon" aria-label={label} disabled={action.disabled} onClick={action.run} className="shrink-0 max-md:h-11 max-md:w-11">
        {children}
      </Button>
    </Tooltip>
  ) : null;

/** What the working day means right now, after the hours themselves. */
const STATE_TEXT: Record<WorkingState, string> = { working: ', working now', off_hours: ', off now', day_off: ', day off', unknown: '' };

/** One fact about the person: its name on the left, the value on the right, so the values share an edge. */
const Fact: React.FC<{ title: string; children: React.ReactNode; region?: boolean }> = ({ title, children, region }) => (
  <section aria-label={region ? title : undefined} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 py-1">
    <h3 className="pt-2 text-[13px] leading-5 text-fg-2 max-md:pt-3">{title}</h3>
    <div className="min-w-0">{children}</div>
  </section>
);

const TeamLink: React.FC<{ id: string; name: string; lead: boolean }> = ({ id, name, lead }) => {
  const { setContactsTab } = useAchilles();
  const isPhone = useIsPhone();
  return (
    <button
      type="button"
      onClick={() => {
        // On a phone the profile covers the list, so the team's list is shown by leaving the profile.
        useContactsStore.setState({ selectedTeamId: id, teamsDirectory: false, chartOpen: false, ...(isPhone ? { profileId: null } : {}) });
        setContactsTab('teams');
      }}
      className={LINK_ROW}
    >
      <TeamIcon name={name} id={id} />
      <span className="min-w-0 truncate text-sm text-foreground">{name}</span>
      {lead && <span className="ml-auto shrink-0 text-[13px] text-fg-2">Lead</span>}
    </button>
  );
};

const PersonLink: React.FC<{ id: string; name: string; aside?: string }> = ({ id, name, aside }) => {
  const setProfileId = useContactsStore((s) => s.setProfileId);
  return (
    <button type="button" onClick={() => setProfileId(id)} className={LINK_ROW}>
      <PersonAvatar userId={id} name={name} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm leading-5 text-foreground">{name}</span>
        {aside && <span className="block truncate text-[13px] leading-4 text-fg-2">{aside}</span>}
      </span>
    </button>
  );
};

/** The control that opened the profile, so closing it hands focus back there (also across person switches). */
let profileOpener: HTMLElement | null = null;

/** Called by the list when a row is chosen: on a phone the list goes inert right away, and focus with it. */
export function rememberProfileOpener(el: HTMLElement | null): void {
  profileOpener = el;
}

function useProfileFocus(panel: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    if (!profileOpener && document.activeElement instanceof HTMLElement && !el.contains(document.activeElement)) {
      profileOpener = document.activeElement === document.body ? null : document.activeElement;
    }
    el.focus({ preventScroll: true });
    return () => {
      // A different profile may mount right after this one (following Reports to / Leads): keep the opener then.
      setTimeout(() => {
        if (document.querySelector('[data-contact-profile]')) return;
        const back = profileOpener;
        profileOpener = null;
        if (back?.isConnected && (document.activeElement === document.body || !document.activeElement)) back.focus({ preventScroll: true });
      }, 0);
    };
  }, [panel]);
}

interface ContactProfilePanelProps {
  person: ContactPerson;
  onClose: () => void;
}

/**
 * The profile beside the list: who they are, the ways to reach them, their local time against their
 * working day, and where they sit (manager, the people they lead, their teams).
 */
export const ContactProfilePanel: React.FC<ContactProfilePanelProps> = ({ person, onClose }) => {
  const { currentUser, teams, showToast } = useAchilles();
  const { canAccess } = useAccess();
  const isGuest = currentUser.orgRole === 'guest';
  const { data: directory = [] } = useDirectory({ enabled: !isGuest && canAccess('contacts') });
  const actions = usePersonActions(person);
  const [now] = useState(() => new Date());
  const panelRef = useRef<HTMLElement>(null);
  useProfileFocus(panelRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const entry = directory.find((e) => e.id === person.id);
  const manager = entry?.managerId ? directory.find((e) => e.id === entry.managerId) : undefined;
  const reports = directory.filter((e) => e.managerId === person.id).sort((a, b) => a.displayName.localeCompare(b.displayName));
  const memberOf = isGuest ? [] : teams.filter((t) => t.leadId === person.id || t.memberIds.includes(person.id));
  const local = entry?.timeZone ? localTimeIn(entry.timeZone, now) : null;
  const workState = workingState(entry?.workingHours, entry?.timeZone, now);
  const hoursText = formatWorkingHours(entry?.workingHours);
  const showHours = canAccess('calendar') && !!local;
  const place = entry?.timeZone?.split('/').pop()?.replace(/_/g, ' ');
  const hasActions = !!(actions.message.run || actions.call.run || actions.email.run || actions.calendar.run);

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(person.email);
      showToast('Email copied', person.email, 'info');
    } catch {
      showToast('Could not copy the email', 'The browser blocked the clipboard.', 'info');
    }
  };

  return (
    <aside ref={panelRef} tabIndex={-1} data-contact-profile aria-label={`${person.name} profile`} className="relative flex w-[360px] shrink-0 flex-col border-l border-border bg-background max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-30 max-lg:shadow-[-12px_0_32px_-12px_rgb(0_0_0/0.18)] max-md:fixed max-md:inset-0 max-md:z-40 max-md:w-full max-md:border-l-0 max-md:shadow-none max-md:pt-[max(env(safe-area-inset-top),12px)] focus:outline-none">
      <div className="absolute right-3 top-3 z-10 max-md:hidden">
        <Tooltip content="Close" shortcut="Esc" side="bottom">
          <button
            type="button"
            aria-label="Close profile"
            onClick={onClose}
            className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
      {/* On a phone the profile is its own page: a round back button floats at the top left. */}
      <button
        type="button"
        aria-label="Back to the list"
        onClick={onClose}
        className="absolute left-4 top-[max(env(safe-area-inset-top),12px)] z-10 grid h-11 w-11 place-items-center rounded-full bg-background/90 text-foreground shadow-[0_1px_2px_rgba(16,24,40,0.06),0_4px_16px_rgba(16,24,40,0.08)] ring-1 ring-border backdrop-blur transition-transform duration-150 active:scale-[0.94] cursor-pointer md:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>

      <div className="flex-1 overflow-y-auto px-5 pt-5 pb-8 scroll-fade-y max-md:pt-12">
        <div className="flex items-center gap-4 pr-8 max-md:flex-col max-md:gap-3 max-md:pr-0 max-md:text-center">
          <PersonAvatar userId={person.id} name={person.name} size="lg" showPresence={canAccess('presence')} className={BIG_AVATAR} />
          <div className="min-w-0 max-w-full">
            <p className="text-lg leading-6 font-semibold tracking-[-0.015em] text-foreground [overflow-wrap:anywhere]">{person.name}</p>
            {person.title && <p className="mt-0.5 text-sm text-fg-2">{person.title}</p>}
            {canAccess('presence') && <StatusText status={person.status} />}
          </div>
        </div>

        {hasActions && (
          <div className="mt-5 flex gap-2">
            {actions.message.run && (
              <Button disabled={actions.message.disabled} onClick={actions.message.run} className="min-w-0 flex-1 max-md:h-11">
                <MessageSquare className="h-4 w-4" aria-hidden="true" />
                Message
              </Button>
            )}
            <IconAction label="Call" action={actions.call}>
              <Phone className="h-4 w-4" aria-hidden="true" />
            </IconAction>
            <IconAction label="Email" action={actions.email}>
              <Mail className="h-4 w-4" aria-hidden="true" />
            </IconAction>
            <IconAction label="Calendar" action={actions.calendar}>
              <CalendarDays className="h-4 w-4" aria-hidden="true" />
            </IconAction>
          </div>
        )}

        <div className="mt-5 border-t border-border pt-3">
          <Fact title="Email">
            <div className="group flex h-9 items-center gap-1 max-md:h-11">
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">{person.email}</span>
              <Tooltip content="Copy email" side="top">
                <button
                  type="button"
                  aria-label="Copy email"
                  onClick={() => void copyEmail()}
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 max-md:h-11 max-md:w-11 max-md:opacity-100 transition-[opacity,background-color] duration-150 hover:bg-hover hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          </Fact>

          {person.departmentName && (
            <Fact title="Department">
              <p className="flex min-h-9 items-center text-sm text-foreground max-md:min-h-11">{person.departmentName}</p>
            </Fact>
          )}

          {showHours && entry && local && (
            <Fact title="Local time" region>
              <p className="flex min-h-9 flex-wrap items-center gap-x-1.5 text-sm tabular-nums text-foreground max-md:min-h-11">
                {local.time}
                {place && <span className="text-fg-2">in {place}</span>}
              </p>
              <ProfileHoursStrip bandClass="cal-tone-blue bg-[color-mix(in_srgb,var(--ce-bar)_40%,transparent)]" hours={entry.workingHours} local={local} state={workState} />
              {hoursText && (
                <p className="mt-2 mb-1.5 text-[13px] text-fg-2">
                  {hoursText.replace(' · ', ', ')}
                  {STATE_TEXT[workState]}
                </p>
              )}
            </Fact>
          )}

          {manager && (
            <Fact title="Reports to">
              <PersonLink id={manager.id} name={manager.displayName} aside={manager.jobTitle} />
            </Fact>
          )}

          {reports.length > 0 && (
            <Fact title="Leads">
              {reports.map((r) => (
                <PersonLink key={r.id} id={r.id} name={r.displayName} aside={r.jobTitle} />
              ))}
            </Fact>
          )}

          {memberOf.length > 0 && (
            <Fact title="Teams">
              {memberOf.map((t) => (
                <TeamLink key={t.id} id={t.id} name={t.name} lead={t.leadId === person.id} />
              ))}
            </Fact>
          )}
        </div>

        <ProfileRolesSection userId={person.id} />
      </div>
    </aside>
  );
};
