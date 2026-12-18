import React, { useState } from 'react';
import { Pin, PinOff, Plus, Search, UsersRound } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { formatUserFacingError, isRefused } from '../../../../api/errors';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import type { ServerDestination } from '../contract';
import { CreateWorkTeamDialog } from './CreateWorkTeamDialog';
import { useInvalidateDirectory, useWorkApi, useWorkTeamsQuery } from './data';
import { findUser, useDirectoryIdentity } from './identity';
import { EmptyState, ErrorState, InlineAlert, LoadingState } from './shared';

export const DirectoryView: React.FC<{
  open: (destination: ServerDestination) => void;
}> = ({ open }) => {
  const { client, queryClient } = useWorkApi();
  const invalidateDirectory = useInvalidateDirectory();
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);
  const query = useWorkTeamsQuery(search);
  const teams = query.isError ? [] : query.data ?? [];
  const canCreate = !isGuest && canDeleteOrCreateTeam(currentUser);

  const togglePin = async (teamId: string, pinned: boolean) => {
    if (pinningId) return;
    setPinError(null);
    setPinningId(teamId);
    try {
      if (pinned) await client.unpinWorkTeam(teamId);
      else await client.pinWorkTeam(teamId);
      await queryClient.invalidateQueries({ queryKey: ['work'] });
    } catch (err) {
      setPinError(formatUserFacingError(err, 'The team pin could not be updated. Try again.'));
    } finally {
      setPinningId(null);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="Teams"
        count={query.data ? teams.length : undefined}
        leading={<span className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-card text-fg-2" aria-hidden="true"><UsersRound className="h-4 w-4" /></span>}
        className="max-md:h-auto max-md:flex-wrap max-md:gap-y-2 max-md:py-2.5"
      >
        {canCreate && (
          <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New team
          </Button>
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-12 md:px-6">
        <div className="mx-auto max-w-4xl space-y-3">
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <label className="relative min-w-[180px] flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search teams by name or handle"
                aria-label="Search teams"
                className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              />
            </label>
            {query.isFetching && !query.isPending && (
              <span role="status" className="text-xs text-fg-3">
                Searching teams…
              </span>
            )}
          </div>
          <InlineAlert>{pinError}</InlineAlert>
          {!canCreate && !isGuest && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
              Creating teams is limited to organization owners and admins. You can still open a team and pin it for yourself.
            </p>
          )}
          {query.isPending ? (
            <LoadingState label="Loading teams…" />
          ) : query.isError ? (
            <ErrorState
              denied={isRefused(query.error)}
              message={
                isRefused(query.error)
                  ? 'The team directory is unavailable for your current access.'
                  : formatUserFacingError(query.error, 'Teams could not be loaded. Try again.')
              }
              onRetry={() => void query.refetch()}
            />
          ) : teams.length === 0 ? (
            <EmptyState
              action={
                canCreate ? (
                  <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    New team
                  </Button>
                ) : undefined
              }
            >
              {search.trim()
                ? `No teams match “${search.trim()}”.`
                : 'No teams yet. Create a team to organize people and link it to a product or project.'}
            </EmptyState>
          ) : (
            <>
              <div className="hidden grid-cols-[minmax(0,1.6fr)_minmax(0,0.7fr)_minmax(0,0.8fr)_minmax(0,0.7fr)_2.5rem] items-center gap-x-4 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-fg-3 md:grid">
                <span>Team</span>
                <span>Members</span>
                <span>Contexts</span>
                <span>Open work</span>
                <span className="sr-only">Pin</span>
              </div>
              <ul aria-label="Teams" className="border-b border-border">
                {teams.map((team) => {
                  const lead = findUser(users, team.leadId);
                  const pinned = team.isPinned;
                  const busy = pinningId === team.id;
                  return (
                    <li
                      key={team.id}
                      className="grid grid-cols-1 items-center gap-x-4 gap-y-2 border-b border-border px-3 py-3 last:border-b-0 md:grid-cols-[minmax(0,1.6fr)_minmax(0,0.7fr)_minmax(0,0.8fr)_minmax(0,0.7fr)_2.5rem]"
                    >
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => open({ kind: 'team', id: team.id, tab: 'work' })}
                          className="inline-flex min-h-10 max-w-full items-start gap-2.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                        >
                          <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand-text" aria-hidden="true">
                            <UsersRound className="h-3.5 w-3.5" />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-semibold text-foreground">{team.name}</span>
                            <span className="mt-0.5 block truncate text-xs text-fg-3">
                              @{team.handle}
                              {lead ? ` · Led by ${lead.name}` : ''}
                            </span>
                          </span>
                        </button>
                      </div>
                      <span className="text-[13px] text-fg-2 max-md:pl-[38px]">
                        <span className="tabular-nums">{team.memberCount}</span> {team.memberCount === 1 ? 'member' : 'members'}
                      </span>
                      <span className="text-[13px] text-fg-2 max-md:pl-[38px]">
                        <span className="tabular-nums">{team.contextCount}</span> {team.contextCount === 1 ? 'context' : 'contexts'}
                      </span>
                      <button
                        type="button"
                        onClick={() => open({ kind: 'team', id: team.id, tab: 'work' })}
                        aria-label={`Open work for ${team.name}`}
                        className="inline-flex min-h-8 items-center gap-1 justify-self-start rounded-md text-left text-[13px] text-fg-2 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 max-md:pl-[38px]"
                      >
                        <span className="tabular-nums">{team.openCount} open</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void togglePin(team.id, pinned)}
                        disabled={busy}
                        aria-label={pinned ? `Unpin ${team.name}` : `Pin ${team.name}`}
                        aria-pressed={pinned}
                        title={pinned ? 'Unpin team' : 'Pin team'}
                        className={`grid h-9 w-9 place-items-center justify-self-start rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 disabled:opacity-50 ${
                          pinned ? 'bg-brand-soft text-brand-text' : 'text-fg-3 hover:bg-hover hover:text-foreground'
                        }`}
                      >
                        {pinned ? <Pin className="h-3.5 w-3.5" aria-hidden="true" /> : <PinOff className="h-3.5 w-3.5" aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </div>

      {createOpen && (
        <CreateWorkTeamDialog
          open
          onOpenChange={setCreateOpen}
          onCreated={(created) => {
            void invalidateDirectory();
            open({ kind: 'team', id: created.teamId, tab: 'work' });
          }}
        />
      )}
    </div>
  );
};
