import React, { useEffect, useRef, useState } from 'react';
import { Building2, CalendarDays, ChevronLeft, Copy, Mail, MessageSquare, Phone, Users, X } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useDirectory } from '../../api/queries/useContacts';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { ProfileHoursStrip } from '../../components/profile/ProfileHoursStrip';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { formatWorkingHours, localTimeIn, workingState } from '../../lib/workingHours';
import { useAchilles } from '../../store/AchillesContext';
import { ProfileRolesSection } from '../tasks/workTeams/ui/ProfileRolesSection';
import type { ContactPerson } from './contactPeople';
import { StatusText } from './PeopleList';
import { useContactsStore } from './contactsStore';
import { usePersonActions, type PersonAction } from './usePersonActions';

const BIG_AVATAR =
  '[&>.user-avatar]:h-20 [&>.user-avatar]:w-20 [&>.user-avatar]:text-2xl [&>span]:h-3.5 [&>span]:w-3.5 [&>span]:right-1 [&>span]:bottom-1 [&>div:only-child]:h-20 [&>div:only-child]:w-20';

const ActionTile: React.FC<{ label: string; action: PersonAction; children: React.ReactNode }> = ({ label, action, children }) =>
  action.run ? (
    <button
      type="button"
      disabled={action.disabled}
      onClick={action.run}
      className={cn(
        'flex h-[58px] min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl text-xs font-medium cursor-pointer',
        'transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-50',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 bg-muted text-foreground hover:bg-hover'
      )}
    >
      {children}
      {label}
    </button>
  ) : null;

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="mt-6">
    <h3 className="mb-2 text-xs font-medium text-fg-3">{title}</h3>
    {children}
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
      className="-mx-2 flex h-9 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <Users className="h-4 w-4 shrink-0 text-fg-3" />
      <span className="truncate">{name}</span>
      {lead && <span className="text-xs text-fg-3">Lead</span>}
    </button>
  );
};

const PersonLink: React.FC<{ id: string; name: string; aside?: string }> = ({ id, name, aside }) => {
  const setProfileId = useContactsStore((s) => s.setProfileId);
  return (
    <button
      type="button"
      onClick={() => setProfileId(id)}
      className="-mx-2 flex h-10 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 text-left transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <PersonAvatar userId={id} name={name} size="sm" />
      <span className="min-w-0 flex-1 truncate text-sm text-foreground">{name}</span>
      {aside && <span className="max-w-[45%] shrink-0 truncate text-xs text-fg-3">{aside}</span>}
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
    <aside ref={panelRef} tabIndex={-1} data-contact-profile aria-label={`${person.name} profile`} className="flex w-[360px] shrink-0 flex-col border-l border-border bg-background max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-30 max-lg:shadow-[-12px_0_32px_-12px_rgb(0_0_0/0.18)] max-md:fixed max-md:inset-0 max-md:z-40 max-md:w-full max-md:border-l-0 max-md:shadow-none max-md:pt-[max(env(safe-area-inset-top),12px)] focus:outline-none">
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border pl-5 pr-3 max-md:hidden">
        <h2 className="text-[15px] font-semibold text-foreground">Profile</h2>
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

      <div className="flex-1 overflow-y-auto px-5 pt-6 pb-8 scroll-fade-y max-md:pt-12">
        <div className="flex flex-col items-center text-center">
          <PersonAvatar userId={person.id} name={person.name} size="lg" showPresence={canAccess('presence')} className={BIG_AVATAR} />
          <p className="mt-3 max-w-full text-lg font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">{person.name}</p>
          {person.title && <p className="text-sm text-fg-2">{person.title}</p>}
          {canAccess('presence') && person.status && (
            <div className="mt-2">
              <StatusText status={person.status} />
            </div>
          )}
        </div>

        {hasActions && (
          <div className="mt-5 flex gap-2">
            <ActionTile label="Message" action={actions.message}>
              <MessageSquare className="h-4 w-4" />
            </ActionTile>
            <ActionTile label="Call" action={actions.call}>
              <Phone className="h-4 w-4" />
            </ActionTile>
            <ActionTile label="Email" action={actions.email}>
              <Mail className="h-4 w-4" />
            </ActionTile>
            <ActionTile label="Calendar" action={actions.calendar}>
              <CalendarDays className="h-4 w-4" />
            </ActionTile>
          </div>
        )}

        {showHours && entry && local && (
          <section className="mt-6" aria-label="Local time">
            <p className="mb-2 flex items-baseline gap-2 tabular-nums">
              <span className="text-xl font-semibold text-foreground">{local.time}</span>
              {place && <span className="text-xs text-fg-3">{place}</span>}
            </p>
            <ProfileHoursStrip bandClass="cal-tone-blue bg-[color-mix(in_srgb,var(--ce-bar)_40%,transparent)]" hours={entry.workingHours} local={local} state={workingState(entry.workingHours, entry.timeZone, now)} />
            {hoursText && <p className="mt-2 text-xs text-fg-3">{hoursText.replace(' · ', ', ')}</p>}
          </section>
        )}

        <div className="mt-6 space-y-1">
          <div className="group -mx-2 flex h-9 items-center gap-2.5 rounded-lg px-2">
            <Mail className="h-4 w-4 shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">{person.email}</span>
            <Tooltip content="Copy email" side="top">
              <button
                type="button"
                aria-label="Copy email"
                onClick={() => void copyEmail()}
                className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground opacity-0 max-md:opacity-100 transition-[opacity,background-color] duration-150 hover:bg-hover hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
          {person.departmentName && (
            <div className="-mx-2 flex h-9 items-center gap-2.5 px-2">
              <Building2 className="h-4 w-4 shrink-0 text-fg-3" />
              <span className="truncate text-sm text-foreground">{person.departmentName}</span>
            </div>
          )}
        </div>

        {manager && (
          <Section title="Reports to">
            <PersonLink id={manager.id} name={manager.displayName} aside={manager.jobTitle} />
          </Section>
        )}

        {reports.length > 0 && (
          <Section title="Leads">
            {reports.map((r) => (
              <PersonLink key={r.id} id={r.id} name={r.displayName} aside={r.jobTitle} />
            ))}
          </Section>
        )}

        {memberOf.length > 0 && (
          <Section title="Teams">
            {memberOf.map((t) => (
              <TeamLink key={t.id} id={t.id} name={t.name} lead={t.leadId === person.id} />
            ))}
          </Section>
        )}

        <ProfileRolesSection userId={person.id} />
      </div>
    </aside>
  );
};
