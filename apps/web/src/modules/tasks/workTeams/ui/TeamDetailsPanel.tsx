import React, { useEffect, useRef } from 'react';
import { ArrowUpRight, ChevronLeft, Pin, UsersRound } from 'lucide-react';
import { useIsPhone } from '../../../../lib/phone';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import { cn } from '../../../../lib/cn';
import { Switch } from '../../../../components/ui/switch';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import type { Team, UserProfile } from '../../../../types/achilles';
import type { WorkTeams } from '../contract';
import { TeamTile } from '../TeamIcon';
import { ContextGlyph, openRoster, useOpenPersonProfile } from './WorkTeamBits';

interface TeamDetailsPanelProps {
  team: Team;
  workTeams: WorkTeams;
  members: UserProfile[];
  /** Everyone, for the contact of a linked project who may not be on the team. */
  users: UserProfile[];
  currentUserId: string;
  canManage: boolean;
  canLink: boolean;
  onManage: () => void;
  onLink: () => void;
  onOpenPeople: () => void;
  onClose: () => void;
}

const SectionHead: React.FC<{ title: string; count?: number; action?: React.ReactNode }> = ({ title, count, action }) => (
  <div className="mb-1 flex h-8 items-center gap-2">
    <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
    {count !== undefined && <span className="text-xs tabular-nums text-fg-3">{count}</span>}
    {action && <span className="ml-auto">{action}</span>}
  </div>
);

const linkButton =
  'inline-flex h-7 items-center rounded-md px-1.5 text-[13px] font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

/** Who is on the team, what it works on, and its few settings; opened from the team's name. */
export const TeamDetailsPanel: React.FC<TeamDetailsPanelProps> = ({
  team,
  workTeams,
  members,
  users,
  currentUserId,
  canManage,
  canLink,
  onManage,
  onLink,
  onOpenPeople,
  onClose,
}) => {
  const openProfile = useOpenPersonProfile();
  const lead = members.find((m) => m.id === team.leadId);
  const linked = workTeams.links.filter((link) => link.teamId === team.id);
  const pinned = workTeams.pinnedIds.includes(team.id);
  const isPhone = useIsPhone();
  const ref = useRef<HTMLElement>(null);
  // On a phone the panel is a page of its own, so Back closes it instead of leaving the team.
  usePhoneBack(isPhone, onClose);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, [team.id]);

  // Esc closes it from anywhere on the page, but not while a dialog, menu or field has the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement as HTMLElement | null;
      if (el?.closest('[role="dialog"],[role="menu"],[role="listbox"]') || el?.matches('input,textarea,select,[contenteditable="true"]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={`${team.name} details`}
      className={cn(
        'relative flex min-h-0 w-[400px] shrink-0 flex-col border-l border-border bg-background outline-none animate-in fade-in slide-in-from-right-2 duration-200 motion-reduce:animate-none',
        // Under 1024 px it lies over the list instead of squeezing it; on a phone it fills the screen.
        'max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-20 max-lg:w-[360px] max-lg:shadow-xl',
        'max-md:fixed max-md:inset-0 max-md:z-50 max-md:w-full max-md:border-l-0 max-md:shadow-none'
      )}
    >
      {/* The line on its left closes the panel, like the work details beside a list. */}
      <button
        type="button"
        onClick={onClose}
        aria-label="Close team details"
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-pointer max-md:hidden transition-colors duration-150 after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 hover:after:bg-ring focus-visible:outline-none focus-visible:after:bg-ring"
      />
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-5 text-[13px] font-medium text-fg-2 max-md:h-14 max-md:px-2">
        {isPhone && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Back to team"
            className="grid h-11 w-11 place-items-center rounded-full text-foreground transition-colors duration-150 active:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
        )}
        Team details
      </div>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5 scroll-fade-y">
        <div className="flex items-center gap-3">
          <TeamTile name={team.name} id={team.id} className="h-11 w-11 rounded-xl" />
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold tracking-[-0.01em] text-foreground">{team.name}</h2>
            <p className="truncate text-[13px] text-fg-3">
              @{team.handle}
              {lead ? ` · Led by ${lead.name}` : ''}
            </p>
          </div>
        </div>

        <section aria-label="Members">
          <SectionHead
            title="Members"
            count={members.length}
            action={canManage && <button type="button" onClick={onManage} aria-label="Manage members" className={linkButton}>Manage</button>}
          />
          {members.length === 0 ? (
            <p className="py-2 text-[13px] text-fg-3">No members are visible for this team.</p>
          ) : (
            <ul aria-label="Team members">
              {members.map((member) => (
                <li key={member.id} className="flex min-h-10 items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => openProfile(member.id)}
                    className="inline-flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-left text-[13.5px] font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <PersonAvatar userId={member.id} name={member.name} size="sm" />
                    <span className="truncate">{member.name}</span>
                  </button>
                  {member.id === team.leadId ? (
                    <span className="shrink-0 rounded-md bg-brand-soft px-1.5 py-0.5 text-[11.5px] font-medium text-brand-text">Team lead</span>
                  ) : (
                    <span className="shrink-0 text-xs text-fg-3">Member</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Projects">
          <SectionHead
            title="Projects"
            count={linked.length}
            action={canLink && <button type="button" onClick={onLink} className={linkButton}>Link project</button>}
          />
          {linked.length === 0 ? (
            <p className="py-2 text-[13px] text-fg-3">No linked products or projects. Work can still come to this team directly.</p>
          ) : (
            <ul aria-label="Linked projects">
              {linked.map((link) => {
                const context = workTeams.contexts.find((c) => c.key === link.context);
                if (!context) return null;
                const myRole = link.roles[currentUserId];
                const contact = users.find((u) => u.id === link.contactId);
                return (
                  <li key={link.context}>
                    <button
                      type="button"
                      onClick={() => openRoster(workTeams, link.context)}
                      className="flex min-h-11 w-full items-center gap-2.5 rounded-md text-left transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <ContextGlyph context={context} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium text-foreground">{context.name}</span>
                        <span className="block truncate text-xs text-fg-3">
                          {[link.responsibility, myRole ? `You · ${myRole}` : contact ? contact.name : 'Contact needed'].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-label="Settings">
          <SectionHead title="Settings" />
          <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-[13.5px] text-foreground">
            <Pin className="h-4 w-4 shrink-0 text-fg-2" aria-hidden="true" />
            <span className="flex-1">Pin to sidebar</span>
            <Switch checked={pinned} onCheckedChange={() => workTeams.togglePin(team.id)} aria-label="Pin to sidebar" />
          </label>
          <button
            type="button"
            onClick={onOpenPeople}
            className="flex min-h-10 w-full items-center gap-2.5 rounded-md text-left text-[13.5px] text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <UsersRound className="h-4 w-4 shrink-0 text-fg-2" aria-hidden="true" />
            <span className="flex-1">Open in People</span>
            <ArrowUpRight className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
          </button>
        </section>
      </div>
    </aside>
  );
};
