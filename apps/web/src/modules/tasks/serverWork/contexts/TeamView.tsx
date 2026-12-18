import { useAccess } from '../../../../api/AccessProvider';
import { useServerNavigation } from '../navigation';
import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Box,
  FolderKanban,
  Settings2,
  UsersRound,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { formatUserFacingError, isRefused } from '../../../../api/errors';
import type { ServerContextsProps } from '../contract';
import { ManageTeamDialog } from '../../../../components/overlays/ManageTeamDialog';
import { useInvalidateDirectory, useInvalidateWork, useTeamContextsQuery, useWorkTeamsQuery } from './data';
import { findUser, useDirectoryIdentity } from './identity';
import { TeamSettingsDialog } from './TeamSettingsDialog';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
} from './shared';

type TeamTab = 'work' | 'members' | 'contexts' | 'intake' | 'calendar';

function normalizeTab(tab?: string): TeamTab {
  if (tab === 'contexts' || tab === 'work' || tab === 'intake' || tab === 'calendar') return tab;
  return 'members';
}

export const TeamView: React.FC<React.PropsWithChildren<ServerContextsProps>> = ({ teamId, tab, open, children }) => {
  const { setFocus } = useServerNavigation();
  const intake = useAccess().route('approvals') === 'api';
  const { currentUser, users, teams: directoryTeams } = useDirectoryIdentity();
  const teamsQuery = useWorkTeamsQuery('');
  const [managing, setManaging] = useState(false);
  const invalidateWork = useInvalidateWork();
  const invalidateDirectory = useInvalidateDirectory();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const team = teamId && !teamsQuery.isError
    ? (teamsQuery.data ?? []).find((row) => row.id === teamId)
    : undefined;
  const activeTab = normalizeTab(tab);
  const contextsQuery = useTeamContextsQuery(teamId ?? '');
  const directoryTeam = teamId ? directoryTeams.find((row) => row.id === teamId) : undefined;
  const lead = findUser(users, team?.leadId);
  const members = useMemo(() => {
    if (!team) return [];
    const ids = new Set<string>([team.leadId]);
    for (const id of directoryTeam?.memberIds ?? []) ids.add(id);
    const byId = new Map(users.map((user) => [user.id, user]));
    return Array.from(ids)
      .map((id) => byId.get(id))
      .filter((user): user is NonNullable<typeof user> => Boolean(user))
      .sort((a, b) => {
        if (a.id === team.leadId) return -1;
        if (b.id === team.leadId) return 1;
        return a.name.localeCompare(b.name);
      });
  }, [team, directoryTeam, users]);

  if (!teamId) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <ErrorState denied message="Choose a team from the directory to open its members and contexts." />
      </div>
    );
  }

  if (teamsQuery.isPending) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="px-4 py-4 md:px-6">
          <LoadingState label="Loading team…" />
        </div>
      </div>
    );
  }

  if (teamsQuery.isError) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <ErrorState
          denied={isRefused(teamsQuery.error)}
          message={
            isRefused(teamsQuery.error)
              ? 'This team is unavailable for your current access.'
              : formatUserFacingError(teamsQuery.error, 'The team could not be loaded. Try again.')
          }
          onRetry={() => void teamsQuery.refetch()}
        />
      </div>
    );
  }

  if (!team) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <ErrorState
          denied
          message="This team is no longer available. It may have been removed or you may not be able to read it."
        />
        <div className="mt-3 flex justify-center">
          <Button type="button" variant="outline" size="sm" onClick={() => open({ kind: 'directory' })}>
            Browse teams
          </Button>
        </div>
      </div>
    );
  }

  const goTab = (next: TeamTab) => open({ kind: 'team', id: team.id, tab: next });
  const memberCount = Math.max(team.memberCount, members.length);
  const hiddenMemberCount = Math.max(0, team.memberCount - members.length);
  const contexts = contextsQuery.isError ? [] : contextsQuery.data ?? [];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title={team.name}
        leading={
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-soft text-brand-text" aria-hidden="true">
            <UsersRound className="h-4 w-4" />
          </span>
        }
        className="max-md:h-auto max-md:flex-wrap max-md:gap-y-2 max-md:py-2.5"
      >
        <Button type="button" variant="outline" size="sm" onClick={() => open({ kind: 'directory' })}>
          All teams
        </Button>
        {team.canManageWorkflow && (
          <Button type="button" size="sm" onClick={() => setSettingsOpen(true)}>
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
            Team settings
          </Button>
        )}
      </PageHeader>

      <div className="shrink-0 border-b border-border px-4 md:px-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs text-fg-2">
          <span className="font-mono text-[11px] text-fg-3">@{team.handle}</span>
          <span className="tabular-nums">
            {memberCount} {memberCount === 1 ? 'member' : 'members'}
            {lead ? ` · Led by ${lead.name}` : ''}
          </span>
          <span className="tabular-nums">
            {team.contextCount} {team.contextCount === 1 ? 'context' : 'contexts'} · {team.openCount} open
          </span>
        </div>
        <div role="tablist" aria-label="Team views" className="flex flex-wrap items-center gap-4 overflow-x-auto">
          {([
            ['work', 'Work'],
            ['calendar', 'Calendar'],
            ...(intake ? [['intake', 'Intake'] as const] : []),
            ['members', 'Members'],
            ['contexts', 'Contexts'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={key === activeTab}
              onClick={() => goTab(key)}
              className={`relative inline-flex min-h-10 items-center gap-1.5 px-1 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 ${
                key === activeTab
                  ? 'text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground'
                  : 'text-fg-2 hover:text-foreground'
              }`}
            >
              {label}
              {key === 'members' && <span className="text-xs font-normal tabular-nums text-fg-3">{team.memberCount}</span>}
              {key === 'contexts' && <span className="text-xs font-normal tabular-nums text-fg-3">{team.contextCount}</span>}
            </button>
          ))}
        </div>
      </div>

      {activeTab !== 'members' && activeTab !== 'contexts' ? children :
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-16 md:px-6">
        <div className="mx-auto w-full max-w-[880px]">
          {activeTab === 'members' && (
            <section aria-labelledby="team-members-heading">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                <h2 id="team-members-heading" className="text-[15px] font-semibold text-foreground">
                  Directory members <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{team.memberCount}</span>
                </h2>
                {directoryTeam && team.canManageMembers && (
                  <Button type="button" size="sm" variant="outline" onClick={() => setManaging(true)}>
                    Manage members
                  </Button>
                )}
              </div>
              <p className="mt-3 text-xs leading-relaxed text-fg-3">
                Membership comes from People. Context roles live on each roster and never change People membership or
                access on their own.
              </p>
              {members.length === 0 ? (
                <EmptyState className="mt-3">No directory members are visible for this team.</EmptyState>
              ) : (
                <ul aria-label="Directory members" className="mt-2 border-b border-border">
                  {members.map((member) => (
                    <li key={member.id} className="flex min-w-0 items-center gap-3 border-b border-border px-2 py-2.5 last:border-b-0">
                      <PersonAvatar userId={member.id} name={member.name} size="sm" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">
                          {member.name}
                          {member.id === currentUser.id ? ' (you)' : ''}
                        </p>
                        <p className="truncate text-xs text-fg-3">
                          {member.role || 'Directory member'}
                          {member.email ? ` · ${member.email}` : ''}
                        </p>
                      </div>
                      <Badge tone={member.id === team.leadId ? 'green' : 'gray'}>
                        {member.id === team.leadId ? 'Team lead' : 'Member'}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
              {hiddenMemberCount > 0 && (
                <p role="status" className="mt-3 text-xs text-fg-3">
                  {hiddenMemberCount} more {hiddenMemberCount === 1 ? 'member is' : 'members are'} not visible in your
                  directory.
                </p>
              )}
            </section>
          )}

          {activeTab === 'contexts' && (
            <section aria-labelledby="team-contexts-heading">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                <h2 id="team-contexts-heading" className="text-[15px] font-semibold text-foreground">
                  Products &amp; projects{' '}
                  <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{contexts.length}</span>
                </h2>
              </div>
              {contextsQuery.isPending ? (
                <LoadingState label="Loading team contexts…" />
              ) : contextsQuery.isError ? (
                <ErrorState
                  denied={isRefused(contextsQuery.error)}
                  message={
                    isRefused(contextsQuery.error)
                      ? 'Team contexts are unavailable for your current access.'
                      : formatUserFacingError(contextsQuery.error, 'Team contexts could not be loaded. Try again.')
                  }
                  onRetry={() => void contextsQuery.refetch()}
                  className="mt-3"
                />
              ) : contexts.length === 0 ? (
                <EmptyState className="mt-3">
                  Independent team · No linked products or projects. This team can receive work directly.
                </EmptyState>
              ) : (
                <ul aria-label="Linked contexts" className="mt-2 border-b border-border">
                  {contexts.map((row) => {
                    const contact = findUser(users, row.contactId);
                    const isProduct = row.contextType === 'product';
                    return (
                      <li key={row.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-2 py-3 last:border-b-0">
                        <button
                          type="button"
                          onClick={() =>
                            open({
                              kind: isProduct ? 'product' : 'project',
                              id: row.contextId,
                              tab: 'teams',
                            })
                          }
                          className="inline-flex min-h-9 min-w-[180px] flex-1 items-center gap-2.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                        >
                          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-border bg-card text-fg-2" aria-hidden="true">
                            {isProduct ? <Box className="h-3.5 w-3.5" /> : <FolderKanban className="h-3.5 w-3.5" />}
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {row.name}
                              {row.key ? ` · ${row.key}` : ''}
                            </span>
                            <span className="mt-0.5 block truncate text-xs text-fg-3">{row.responsibility}</span>
                          </span>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                        </button>
                        <div className="min-w-[140px] text-xs text-fg-2">
                          {contact ? (
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <PersonAvatar userId={contact.id} name={contact.name} size="xs" />
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-foreground">{contact.name}</span>
                                <span className="block truncate text-fg-3">
                                  {row.hasMissingContact ? 'Contact needed' : 'Point of contact'}
                                </span>
                              </span>
                            </span>
                          ) : (
                            <Badge tone={row.hasMissingContact ? 'red' : 'gray'}>
                              {row.hasMissingContact ? 'Contact needed' : 'Contact unavailable'}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.isArchived && <Badge tone="gray">Archived</Badge>}
                          <span className="text-xs tabular-nums text-fg-3">
                            {row.participantCount} {row.participantCount === 1 ? 'participant' : 'participants'}
                          </span>
                          {row.myRoleLabel && (
                            <Badge tone="blue">Your role · {row.myRoleLabel}</Badge>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setFocus(`${isProduct ? 'product' : 'project'}:${row.contextId}`);
                              open({ kind: 'team', id: team.id, tab: 'work' });
                            }}
                            aria-label={`Open work for ${team.name} in ${row.name}`}
                            className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                          >
                            <span className="tabular-nums">{row.openCount} open</span>
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}

        </div>
      </div>}

      {managing && directoryTeam && team.canManageMembers && (
        <ManageTeamDialog team={directoryTeam} open onOpenChange={next => {
          setManaging(next);
          if (!next) {
            void invalidateDirectory();
            void invalidateWork();
          }
        }} />
      )}
      {settingsOpen && team.canManageWorkflow && (
        <TeamSettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          team={team}
        />
      )}
    </div>
  );
};
