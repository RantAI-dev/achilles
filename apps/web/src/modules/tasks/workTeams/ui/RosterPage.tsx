import React, { useState } from 'react';
import { ArrowUpRight, Layers, Pencil, Plus, UserPlus } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import type { Contributor, Participation, WorkTeams } from '../contract';
import { CreateWorkTeamDialog } from './CreateWorkTeamDialog';
import { LinkTeamDialog } from './LinkTeamDialog';
import { ParticipantsDialog } from './ParticipantsDialog';
import { PersonDialog } from './PersonDialog';
import {
  AvatarStack,
  ContextGlyph,
  contextName,
  openOpenWork,
  openPeopleTeamsDirectory,
  PeopleDirectoryButton,
  TeamTile,
  useOpenPersonProfile,
} from './WorkTeamBits';

function personLabel(count: number) {
  return `${count} ${count === 1 ? 'person' : 'people'}`;
}

/** The Teams roster of one product or project: linked teams, direct contributors and other teams with work here. */
export const RosterPage: React.FC<{ workTeams: WorkTeams }> = ({ workTeams }) => {
  const { currentUser, users, teams: directoryTeams, setActiveModule, setContactsTab } = useAchilles();
  const openProfile = useOpenPersonProfile();
  const pageContext = workTeams.page?.kind === 'roster' ? workTeams.page.context : null;
  const context = pageContext ? workTeams.contexts.find((c) => c.key === pageContext) : undefined;
  const [linkDialog, setLinkDialog] = useState<{ mode: 'create' | 'edit'; existing?: Participation } | null>(null);
  const [personDialog, setPersonDialog] = useState<{ mode: 'create' | 'edit'; existing?: Contributor } | null>(null);
  const [rolesTeamId, setRolesTeamId] = useState<string | null>(null);
  const [createTeamOpen, setCreateTeamOpen] = useState(false);

  if (!context || !pageContext) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <p className="text-sm text-fg-2">This roster is unavailable. It may have been removed or you may not be able to read its context.</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => openPeopleTeamsDirectory(setActiveModule, setContactsTab)}
        >
          People directory
        </Button>
      </div>
    );
  }

  const writable = context.canManage && !context.archived;
  const canCreateTeam = canDeleteOrCreateTeam(currentUser);
  const links = workTeams.links.filter((link) => link.context === pageContext);
  const contributors = workTeams.contributors.filter((c) => c.context === pageContext);
  const linkedTeamIds = new Set(links.map((link) => link.teamId));
  const otherTeams = workTeams.involved(pageContext).filter((team) => !linkedTeamIds.has(team.id));
  const focusContext = workTeams.focus && workTeams.focus !== pageContext ? workTeams.focus : null;
  const rolesLink = rolesTeamId ? links.find((link) => link.teamId === rolesTeamId) ?? null : null;
  const rolesTeam = rolesTeamId ? directoryTeams.find((team) => team.id === rolesTeamId) : undefined;

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        title={context.name}
        leading={<ContextGlyph context={context} />}
        className="max-md:h-auto max-md:flex-wrap max-md:gap-y-2 max-md:py-2.5 max-md:[&>div:first-child]:w-full"
      >
        <PeopleDirectoryButton onClick={() => openPeopleTeamsDirectory(setActiveModule, setContactsTab)} />
        {writable && (
          <Button variant="outline" size="sm" className="max-md:h-10" onClick={() => setPersonDialog({ mode: 'create' })}>
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            Add person
          </Button>
        )}
        {writable && (
          <Button size="sm" className="max-md:h-10" onClick={() => setLinkDialog({ mode: 'create' })}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add team
          </Button>
        )}
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scroll-fade-y">
        <div className="mx-auto w-full max-w-[1180px] px-6 pt-1 pb-16 max-md:px-4">
          {context.archived && (
            <p className="mb-4 rounded-lg bg-muted/50 px-3 py-2 text-xs text-fg-2" role="status">
              Archived project · The roster is read only. Work, history and links are kept for reference.
            </p>
          )}
          {!context.archived && !context.canManage && (
            <p className="mb-4 rounded-lg bg-muted/50 px-3 py-2 text-xs text-fg-2" role="status">
              Read only · You can view this roster but cannot change its teams or people.
            </p>
          )}
          {focusContext && (
            <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-2">
              <Layers className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
              <span>
                Full roster for <span className="font-medium text-foreground">{context.name}</span>. Work focus is{' '}
                {contextName(workTeams.contexts, focusContext)}.
              </span>
              {!context.archived && (
                <button
                  type="button"
                  onClick={() => workTeams.setFocus(pageContext)}
                  className="inline-flex h-7 items-center rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Focus here
                </button>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2 pb-2">
            <h2 className="text-[15px] font-semibold text-foreground">
              Teams <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{links.length}</span>
            </h2>
          </div>

          <div className="hidden grid-cols-[minmax(160px,1.45fr)_minmax(145px,1.1fr)_minmax(95px,0.7fr)_minmax(78px,0.55fr)_2rem] items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-fg-3 md:grid">
            <span>Team &amp; responsibility</span>
            <span>Point of contact</span>
            <span>Participants</span>
            <span>Open work</span>
            <span className="sr-only">Actions</span>
          </div>

          {links.length === 0 ? (
            <p className="border-b border-border px-3 py-8 text-center text-sm text-fg-3">
              No teams linked yet.{writable ? ' Add a team or add a person directly.' : ''}
            </p>
          ) : (
            <ul aria-label={`Teams in ${context.name}`} className="border-b border-border">
              {links.map((link) => {
                const team = directoryTeams.find((t) => t.id === link.teamId);
                if (!team) return null;
                const contact = link.contactId ? users.find((u) => u.id === link.contactId) : undefined;
                const contactRole = contact ? link.roles[contact.id] : '';
                const participantIds = Object.keys(link.roles);
                const openCount = workTeams.work(team.id, pageContext, true).length;
                const myRole = link.roles[currentUser.id];
                return (
                  <li
                    key={link.teamId}
                    className="grid grid-cols-1 gap-x-4 gap-y-3 border-b border-border px-3 py-3.5 last:border-b-0 md:grid-cols-[minmax(160px,1.45fr)_minmax(145px,1.1fr)_minmax(95px,0.7fr)_minmax(78px,0.55fr)_2rem] md:items-center"
                  >
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })}
                        className="inline-flex min-h-8 max-md:min-h-11 max-w-full items-start gap-2.5 rounded-md text-left transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <TeamTile team={team} />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-semibold text-foreground">{team.name}</span>
                          <span className="mt-0.5 block break-words text-xs text-fg-3">{link.responsibility}</span>
                        </span>
                      </button>
                    </div>
                    <div className="min-w-0 md:pl-0">
                      {contact ? (
                        <button
                          type="button"
                          onClick={() => openProfile(contact.id)}
                          className="inline-flex min-h-8 max-md:min-h-11 max-w-full items-start gap-2 rounded-md text-left transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          <PersonAvatar userId={contact.id} name={contact.name} size="sm" />
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-foreground">{contact.name}</span>
                            <span className="mt-0.5 block text-xs text-fg-3">
                              <span className="md:hidden">Contact · </span>
                              {contactRole || 'Role needed'}
                            </span>
                          </span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center rounded-md bg-destructive/10 px-2 py-1 text-xs font-medium text-destructive">
                          Contact needed
                        </span>
                      )}
                    </div>
                    <div>
                      <button
                        type="button"
                        onClick={() => setRolesTeamId(team.id)}
                        aria-label={`View ${team.name} roles`}
                        className="inline-flex min-h-8 max-md:min-h-11 max-w-full items-center gap-2 rounded-md text-left text-sm text-fg-2 transition-colors duration-150 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <AvatarStack ids={participantIds} users={users} />
                        <span className="truncate tabular-nums">{personLabel(participantIds.length)}</span>
                      </button>
                    </div>
                    <div>
                      <button
                        type="button"
                        onClick={() => openOpenWork(workTeams, team.id, pageContext)}
                        aria-label={`View open work for ${team.name} in ${context.name}`}
                        className="inline-flex min-h-8 max-md:min-h-11 items-center gap-1 rounded-md text-sm text-fg-2 transition-colors duration-150 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="tabular-nums">{openCount} open</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      </button>
                    </div>
                    <div className="flex justify-end md:justify-start">
                      {writable && (
                        <button
                          type="button"
                          onClick={() => setLinkDialog({ mode: 'edit', existing: link })}
                          aria-label={`Edit ${team.name} participation`}
                          title="Edit participation"
                          className="grid h-8 w-8 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:w-10"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {myRole && (
                      <div className="flex items-center gap-1.5 text-xs text-brand-text md:col-span-5 md:pl-[38px]">
                        <span className="inline-flex">
                          <PersonAvatar userId={currentUser.id} name={currentUser.name} size="xs" />
                        </span>
                        <span className="truncate">Your role · {myRole}</span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <section className="mt-8" aria-label="Individual contributors">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-semibold text-foreground">
                Individual contributors <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{contributors.length}</span>
              </h2>
              {writable && (
                <button
                  type="button"
                  onClick={() => setPersonDialog({ mode: 'create' })}
                  className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10"
                >
                  <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add person
                </button>
              )}
            </div>
            {contributors.length === 0 ? (
              <p className="border-b border-border px-3 py-4 text-sm text-fg-3">Add a contributor directly without creating a team.</p>
            ) : (
              <ul className="border-b border-border">
                {contributors.map((row) => {
                  const user = users.find((u) => u.id === row.userId);
                  if (!user) return null;
                  return (
                    <li key={row.userId} className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-3 last:border-b-0">
                      <button
                        type="button"
                        onClick={() => openProfile(user.id)}
                        className="inline-flex min-h-8 max-md:min-h-11 min-w-0 items-center gap-2.5 rounded-md text-left text-sm font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <PersonAvatar userId={user.id} name={user.name} size="sm" />
                        <span className="truncate">{user.name}</span>
                      </button>
                      <span className="min-w-0 flex-1 break-words text-sm text-fg-2">{row.role}</span>
                      {writable && (
                        <button
                          type="button"
                          onClick={() => setPersonDialog({ mode: 'edit', existing: row })}
                          aria-label={`Edit ${user.name} contributor`}
                          title="Edit contributor"
                          className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:w-10"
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

          {otherTeams.length > 0 && (
            <section className="mt-8" aria-label="Other teams with work here">
              <h2 className="mb-2 text-[15px] font-semibold text-foreground">Other teams with work here</h2>
              <p className="mb-3 text-xs text-fg-3">
                Teams that own visible work in this context without a roster link. Assignees alone do not imply participation.
              </p>
              <div className="flex flex-wrap gap-2">
                {otherTeams.map((team) => (
                  <button
                    key={team.id}
                    type="button"
                    onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })}
                    className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <TeamTile team={team} className="h-6 w-6" />
                    <span className="truncate">{team.name}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>

      <LinkTeamDialog
        open={linkDialog !== null}
        onOpenChange={(next) => {
          if (!next) setLinkDialog(null);
        }}
        workTeams={workTeams}
        directoryTeams={directoryTeams}
        users={users}
        mode={linkDialog?.mode ?? 'create'}
        contextKey={pageContext}
        existing={linkDialog?.existing}
        onCreateNewTeam={
          writable && canCreateTeam
            ? () => {
                setLinkDialog(null);
                setCreateTeamOpen(true);
              }
            : undefined
        }
      />
      <PersonDialog
        open={personDialog !== null}
        onOpenChange={(next) => {
          if (!next) setPersonDialog(null);
        }}
        workTeams={workTeams}
        contextKey={pageContext}
        users={users}
        existing={personDialog?.existing}
      />
      <ParticipantsDialog
        open={Boolean(rolesLink)}
        onOpenChange={(next) => {
          if (!next) setRolesTeamId(null);
        }}
        team={rolesTeam}
        link={rolesLink}
        contextName={context.name}
        users={users}
        writable={writable}
        onOpenProfile={openProfile}
        onEdit={() => {
          if (!rolesLink) return;
          setLinkDialog({ mode: 'edit', existing: rolesLink });
        }}
      />
      <CreateWorkTeamDialog
        open={createTeamOpen}
        onOpenChange={setCreateTeamOpen}
        defaultContext={pageContext}
        workTeams={workTeams}
      />
    </div>
  );
};
