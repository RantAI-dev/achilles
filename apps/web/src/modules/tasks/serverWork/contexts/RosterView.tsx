import { useServerNavigation } from '../navigation';
import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Box,
  FolderKanban,
  Pencil,
  Plus,
  UserPlus,
  UsersRound,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { formatUserFacingError, isRefused } from '../../../../api/errors';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import type { ServerContextsProps } from '../contract';
import { ContributorDialog } from './ContributorDialog';
import {
  useContributorsQuery,
  useInvalidateDirectory,
  useRosterTeamsQuery,
} from './data';
import {
  canManageContextCandidate,
  findUser,
  targetFromProps,
  useDirectoryIdentity,
} from './identity';
import { CreateWorkTeamDialog } from './CreateWorkTeamDialog';
import { LinkTeamDialog } from './LinkTeamDialog';
import { ParticipantsDialog } from './ParticipantsDialog';
import {
  Badge,
  EmptyState,
  ErrorState,
  InlineAlert,
  LoadingState,
} from './shared';

export const RosterView: React.FC<ServerContextsProps> = ({ product, project, open }) => {
  const { users, teams: directoryTeams, currentUser, isGuest } = useDirectoryIdentity();
  const invalidateDirectory = useInvalidateDirectory();
  const target = targetFromProps(product, project);
  const kind = target?.kind ?? 'project';
  const contextId = target?.id ?? '';
  const { setFocus } = useServerNavigation();
  const openWork = (id: string, openOnly = false) => {
    setFocus(`${kind}:${contextId}`);
    open({ kind: 'team', id, tab: 'work', ...(openOnly ? { openOnly } : {}) });
  };
  const linkedQuery = useRosterTeamsQuery(kind, contextId);
  const contributorsQuery = useContributorsQuery(kind, contextId);
  const otherQuery = useRosterTeamsQuery(kind, contextId, 'workOnly');
  const [linkDialog, setLinkDialog] = useState<
    { mode: 'create' } | { mode: 'edit'; teamId: string } | null
  >(null);
  const [contributorDialog, setContributorDialog] = useState<
    { mode: 'create' } | { mode: 'edit'; userId: string } | null
  >(null);
  const [createTeamOpen, setCreateTeamOpen] = useState(false);
  const [participantsTeamId, setParticipantsTeamId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const linkedRows = linkedQuery.isError ? [] : linkedQuery.data ?? [];
  const contributorRows = contributorsQuery.isError ? [] : contributorsQuery.data ?? [];
  const otherRows = otherQuery.isError ? [] : otherQuery.data ?? [];
  const linkedTeamIds = useMemo(() => new Set(linkedRows.map((row) => row.teamId)), [linkedRows]);

  const serverCapabilities = [...linkedRows, ...contributorRows, ...otherRows].map(
    (row) => row.canManageParticipation,
  );
  const candidate = target ? canManageContextCandidate(currentUser, target, directoryTeams) : false;
  const canManage = serverCapabilities.length > 0 ? serverCapabilities.some(Boolean) : candidate;
  const archived = target?.archived ?? false;
  const writable = canManage && !archived && !isGuest;
  const canCreateTeam = !isGuest && canDeleteOrCreateTeam(currentUser);
  const participantsRow = participantsTeamId
    ? linkedRows.find((row) => row.teamId === participantsTeamId)
    : undefined;
  const editingLink =
    linkDialog?.mode === 'edit'
      ? linkedRows.find((row) => row.teamId === linkDialog.teamId)
      : undefined;
  const editingContributor =
    contributorDialog?.mode === 'edit'
      ? contributorRows.find((row) => row.userId === contributorDialog.userId)
      : undefined;

  if (!target) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <ErrorState
          denied
          message="Open a visible product or project to view its teams and contributors roster."
        />
      </div>
    );
  }

  const rosterError = linkedQuery.isError || contributorsQuery.isError;
  const refused =
    (linkedQuery.isError && isRefused(linkedQuery.error)) ||
    (contributorsQuery.isError && isRefused(contributorsQuery.error));
  const retryRoster = () => {
    void linkedQuery.refetch();
    void contributorsQuery.refetch();
    if (otherQuery.isError) void otherQuery.refetch();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="Teams"
        count={linkedQuery.data ? linkedRows.length : undefined}
        leading={
          <span className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-card text-fg-2" aria-hidden="true">
            {target.kind === 'product' ? <Box className="h-4 w-4" /> : <FolderKanban className="h-4 w-4" />}
          </span>
        }
        className="max-md:h-auto max-md:flex-wrap max-md:gap-y-2 max-md:py-2.5"
      >
        <Button type="button" variant="ghost" size="sm" onClick={() => open({ kind: 'directory' })}>
          <UsersRound className="h-3.5 w-3.5" aria-hidden="true" />
          People directory
        </Button>
        {writable && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setActionError(null);
              setContributorDialog({ mode: 'create' });
            }}
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            Add person
          </Button>
        )}
        {writable && (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setActionError(null);
              setLinkDialog({ mode: 'create' });
            }}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add team
          </Button>
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-16 md:px-6">
        <div className="mx-auto w-full max-w-[1180px] space-y-4">
          {archived && (
            <p role="status" className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-fg-2">
              Archived {target.kind === 'product' ? 'product' : 'project'} · The roster is read only. Work, history and
              links are kept for reference.
            </p>
          )}
          {!archived && !canManage && (
            <p role="status" className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-fg-2">
              Read only · You can view this roster but cannot change its teams or contributors.
            </p>
          )}
          <p className="text-xs leading-relaxed text-fg-3">
            Roster for <span className="font-medium text-foreground">{target.name}</span>. Local roles and contacts apply
            to this context only. Linking teams or adding contributors never changes People membership, ACL or project
            ownership.
          </p>
          <InlineAlert>{actionError}</InlineAlert>

          {linkedQuery.isPending || contributorsQuery.isPending ? (
            <LoadingState label="Loading roster…" />
          ) : rosterError ? (
            <ErrorState
              denied={refused}
              message={
                refused
                  ? 'This roster is unavailable for your current access.'
                  : formatUserFacingError(
                      linkedQuery.error ?? contributorsQuery.error,
                      'The roster could not be loaded. Try again.',
                    )
              }
              onRetry={retryRoster}
            />
          ) : (
            <>
              <section aria-labelledby="roster-teams-heading" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <h2 id="roster-teams-heading" className="text-[15px] font-semibold text-foreground">
                    Teams <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{linkedRows.length}</span>
                  </h2>
                </div>
                <div className="hidden grid-cols-[minmax(170px,1.45fr)_minmax(145px,1.15fr)_minmax(100px,0.7fr)_minmax(85px,0.55fr)_2.5rem] items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-fg-3 md:grid">
                  <span>Team &amp; responsibility</span>
                  <span>Point of contact</span>
                  <span>Participants</span>
                  <span>Open work</span>
                  <span className="sr-only">Actions</span>
                </div>
                {linkedRows.length === 0 ? (
                  <EmptyState>
                    No teams linked yet.{writable ? ' Use Add team above, create one, or add a person directly.' : ''}
                  </EmptyState>
                ) : (
                  <ul aria-label={`Teams in ${target.name}`} className="border-b border-border">
                    {linkedRows.map((row) => {
                      const contact = findUser(users, row.contactId);
                      const contactRole = row.participants.find(
                        (participant) => participant.userId === row.contactId,
                      )?.roleLabel;
                      const participantIds = row.participants.map((participant) => participant.userId);
                      const rowWritable = writable && row.canManageParticipation;
                      return (
                        <li
                          key={row.teamId}
                          className="grid grid-cols-1 gap-x-4 gap-y-3 border-b border-border px-3 py-3.5 last:border-b-0 md:grid-cols-[minmax(170px,1.45fr)_minmax(145px,1.15fr)_minmax(100px,0.7fr)_minmax(85px,0.55fr)_2.5rem] md:items-center"
                        >
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => openWork(row.teamId)}
                              className="inline-flex min-h-9 max-md:min-h-11 max-w-full items-start gap-2.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand-text" aria-hidden="true">
                                <UsersRound className="h-3.5 w-3.5" />
                              </span>
                              <span className="min-w-0">
                                <span className="block truncate text-sm font-semibold text-foreground">{row.teamName}</span>
                                <span className="mt-0.5 block break-words text-xs text-fg-3">
                                  {row.responsibility || 'No responsibility set'}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => open({ kind: 'team', id: row.teamId, tab: 'contexts' })}
                              aria-label={`Open ${row.teamName} contexts`}
                              className="mt-1 inline-flex min-h-8 max-md:min-h-11 items-center gap-1 rounded-md px-1 text-xs font-medium text-fg-2 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 md:ml-[38px]"
                            >
                              Contexts
                              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </div>
                          <div className="min-w-0">
                            {contact ? (
                              <span className="flex min-w-0 items-start gap-2">
                                <PersonAvatar userId={contact.id} name={contact.name} size="sm" />
                                <span className="min-w-0">
                                  <span className="block truncate text-sm font-medium text-foreground">{contact.name}</span>
                                  <span className="mt-0.5 block text-xs text-fg-3">
                                    <span className="md:hidden">Contact · </span>
                                    {row.hasMissingContact ? 'Contact needed' : contactRole || 'Role needed'}
                                  </span>
                                </span>
                              </span>
                            ) : (
                              <Badge tone={row.hasMissingContact ? 'red' : 'gray'}>
                                {row.hasMissingContact ? 'Contact needed' : 'Contact unavailable'}
                              </Badge>
                            )}
                          </div>
                          <div>
                            <button
                              type="button"
                              onClick={() => setParticipantsTeamId(row.teamId)}
                              aria-label={`View ${row.teamName} roles`}
                              className="inline-flex min-h-9 max-md:min-h-11 max-w-full items-center gap-2 rounded-md text-left text-sm text-fg-2 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              <span className="inline-flex items-center" aria-hidden="true">
                                {participantIds.slice(0, 3).map((id, index) => {
                                  const user = findUser(users, id);
                                  if (!user) return null;
                                  return (
                                    <span key={id} className={index > 0 ? '-ml-1.5 rounded-full ring-2 ring-background' : 'rounded-full ring-2 ring-background'}>
                                      <PersonAvatar userId={id} name={user.name} size="xs" />
                                    </span>
                                  );
                                })}
                              </span>
                              <span className="truncate tabular-nums">
                                {participantIds.length} {participantIds.length === 1 ? 'person' : 'people'}
                              </span>
                            </button>
                          </div>
                          <div>
                            <button
                              type="button"
                              onClick={() => openWork(row.teamId, true)}
                              aria-label={`View open work for ${row.teamName} in ${target.name}`}
                              className="inline-flex min-h-9 max-md:min-h-11 items-center gap-1 rounded-md text-sm text-fg-2 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              <span className="tabular-nums">{row.openCount} open</span>
                              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            </button>
                          </div>
                          <div className="flex justify-end md:justify-start">
                            {rowWritable && (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionError(null);
                                  setLinkDialog({ mode: 'edit', teamId: row.teamId });
                                }}
                                aria-label={`Edit ${row.teamName} participation`}
                                title="Edit participation"
                                className="grid h-9 w-9 place-items-center rounded-md text-fg-3 transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
                              >
                                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                            )}
                          </div>
                          {row.myRoleLabel && (
                            <div className="flex items-center gap-1.5 text-xs text-brand-text md:col-span-5 md:pl-[38px]">
                              <PersonAvatar userId={currentUser.id} name={currentUser.name} size="xs" />
                              <span className="truncate">Your role · {row.myRoleLabel}</span>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section aria-label="Individual contributors" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[15px] font-semibold text-foreground">
                    Individual contributors{' '}
                    <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{contributorRows.length}</span>
                  </h2>
                  {writable && (
                    <button
                      type="button"
                      onClick={() => setContributorDialog({ mode: 'create' })}
                      className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-primary transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                    >
                      <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      Add contributor
                    </button>
                  )}
                </div>
                {contributorRows.length === 0 ? (
                  <p className="border-b border-border px-3 py-4 text-sm text-fg-3">
                    Add a contributor directly without creating a team.
                  </p>
                ) : (
                  <ul className="border-b border-border">
                    {contributorRows.map((row) => {
                      const user = findUser(users, row.userId);
                      const name = user?.name ?? row.displayName;
                      return (
                        <li key={row.userId} className="flex min-w-0 flex-wrap items-center gap-3 border-b border-border px-3 py-3 last:border-b-0">
                          <PersonAvatar userId={row.userId} name={name} size="sm" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">{name}</span>
                            <span className="block break-words text-xs text-fg-2">{row.roleLabel}</span>
                          </span>
                          {writable && row.canManageParticipation && (
                            <button
                              type="button"
                              onClick={() => setContributorDialog({ mode: 'edit', userId: row.userId })}
                              aria-label={`Edit ${name} contributor`}
                              title="Edit contributor"
                              className="grid h-9 w-9 shrink-0 place-items-center rounded-md text-fg-3 transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {otherQuery.isError && (
                <section aria-label="Other teams with work here" className="space-y-2">
                  <InlineAlert>
                    {formatUserFacingError(otherQuery.error, 'Other teams with work could not be loaded.')}
                  </InlineAlert>
                  <Button type="button" variant="outline" size="sm" onClick={() => void otherQuery.refetch()}>
                    Retry other teams
                  </Button>
                </section>
              )}

              {otherRows.length > 0 && (
                <section aria-label="Other teams with work here" className="space-y-2">
                  <h2 className="text-[15px] font-semibold text-foreground">Other teams with work here</h2>
                  <p className="text-xs text-fg-3">
                    Teams that own visible work in this context without a roster link. Assignees alone do not imply
                    participation.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {otherRows.map((row) => (
                      <button
                        key={row.teamId}
                        type="button"
                        aria-label={row.teamName}
                        onClick={() => openWork(row.teamId)}
                        className="inline-flex min-h-9 max-md:min-h-11 items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <UsersRound className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                        <span className="truncate">{row.teamName}</span>
                        <span className="text-xs tabular-nums text-fg-3">{row.openCount} open</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {linkDialog && (
        <LinkTeamDialog
          key={linkDialog.mode === 'edit' ? `edit-${linkDialog.teamId}` : 'create'}
          open
          onOpenChange={(next) => {
            if (!next) setLinkDialog(null);
          }}
          target={target}
          existing={linkDialog.mode === 'edit' ? editingLink : undefined}
          linkedTeamIds={linkedTeamIds}
          directoryTeams={directoryTeams}
          users={users}
          canManage={writable}
          canCreateTeam={canCreateTeam}
          onCreateNewTeam={() => {
            setLinkDialog(null);
            setCreateTeamOpen(true);
          }}
        />
      )}

      {contributorDialog && (
        <ContributorDialog
          key={
            contributorDialog.mode === 'edit'
              ? `edit-${contributorDialog.userId}`
              : 'create'
          }
          open
          onOpenChange={(next) => {
            if (!next) setContributorDialog(null);
          }}
          target={target}
          existing={contributorDialog.mode === 'edit' ? editingContributor : undefined}
          contributors={contributorRows}
          users={users}
          canManage={writable}
        />
      )}

      <ParticipantsDialog
        open={Boolean(participantsRow)}
        onOpenChange={(next) => {
          if (!next) setParticipantsTeamId(null);
        }}
        row={participantsRow}
        contextName={target.name}
        users={users}
        canEdit={Boolean(participantsRow && writable && participantsRow.canManageParticipation)}
        onEdit={() => {
          if (!participantsRow) return;
          setLinkDialog({ mode: 'edit', teamId: participantsRow.teamId });
        }}
      />

      {createTeamOpen && (
        <CreateWorkTeamDialog
          open
          onOpenChange={setCreateTeamOpen}
          defaultContext={{ kind: target.kind, id: target.id, name: target.name }}
          onCreated={(created) => {
            setActionError(null);
            void invalidateDirectory();
            open({ kind: 'team', id: created.teamId, tab: 'work' });
          }}
        />
      )}
    </div>
  );
};
