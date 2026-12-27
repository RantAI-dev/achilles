import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import { useCreateTeam } from '../../../../api/queries/useTeams';
import { formatMutationError } from '../../../../api/errors';
import { type Appearance, appearanceChanges } from '../../../../lib/appearance';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import { AppearancePicker } from '../../../../components/appearance/AppearancePicker';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { Select } from '../../../../components/ui/select';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { slugifyHandle } from '../../../admin/CreateTeamDialog';
import type { ContextKey, WorkTeams } from '../contract';
import { teamVisual } from '../teamVisual';
import { contextName, InlineAlert } from './WorkTeamBits';

interface CreateWorkTeamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Context linked after the People refresh, or null for a standalone team. */
  defaultContext?: ContextKey | null;
  workTeams: WorkTeams;
  /** When opened from a task, confirm the assignee joins and assign the task after save. */
  assignTask?: { id: string; key?: string; title: string; assigneeId: string | null };
}

/**
 * On-demand team creation through the People team mutation. Identity, handle and membership live in
 * People; a linked context only adds the initial Delivery / Team lead participation after the
 * directory refresh so the roster sees the real team.
 */
export const CreateWorkTeamDialog: React.FC<CreateWorkTeamDialogProps> = ({
  open,
  onOpenChange,
  defaultContext = null,
  workTeams,
  assignTask,
}) => {
  const { currentUser, users, teams, showToast } = useAchilles();
  const createTeam = useCreateTeam();
  const allowed = canDeleteOrCreateTeam(currentUser);
  const activeUsers = useMemo(
    () => users.filter((u) => u.orgRole !== 'guest').sort((a, b) => a.name.localeCompare(b.name)),
    [users]
  );
  const contextOptions = useMemo(() => {
    const options = workTeams.contexts.filter((c) => !c.archived && c.canManage);
    return [
      { value: '__none__', label: 'No context (standalone)' },
      ...options.map((c) => ({ value: c.key as string, label: `${c.key.startsWith('product:') ? 'Product' : 'Project'} · ${c.name}` })),
    ];
  }, [workTeams.contexts]);

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const nameId = useId();
  const [look, setLook] = useState<Required<Appearance>>({ icon: null, color: null });
  const [leadId, setLeadId] = useState(currentUser.id);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [contextValue, setContextValue] = useState('__none__');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ teamId: string; context: ContextKey | null; leadId: string; name: string } | null>(null);
  const [linkFailure, setLinkFailure] = useState<{ teamId: string; message: string } | null>(null);
  const assignee = assignTask ? activeUsers.find((u) => u.id === assignTask.assigneeId) : undefined;
  // Not autoFocus: it would take the focus before the dialog notes the button to give it back to.
  const nameInputRef = useRef<HTMLInputElement>(null);
  const linkHandledRef = useRef<string | null>(null);
  const busy = createTeam.isPending || pending !== null;

  useEffect(() => {
    if (!open) return;
    setName('');
    setHandle('');
    setHandleEdited(false);
    setLook({ icon: null, color: null });
    setLeadId(currentUser.id);
    setMemberIds([]);
    setError(null);
    setPending(null);
    setLinkFailure(null);
    linkHandledRef.current = null;
    const offered = workTeams.contexts.some((c) => c.key === defaultContext && !c.archived && c.canManage);
    setContextValue(offered && defaultContext ? defaultContext : '__none__');
    // The form resets only when it opens; a background directory refresh must not wipe a draft.
  }, [open, currentUser.id, defaultContext, assignTask?.id]);

  useEffect(() => {
    if (!pending) return;
    // Wait until the People read has refreshed the context with the real team before writing the local link.
    if (!teams.some((t) => t.id === pending.teamId)) return;
    if (linkHandledRef.current === pending.teamId) return;
    linkHandledRef.current = pending.teamId;
    let failure: string | null = null;
    if (pending.context) {
      failure = workTeams.saveLink(
        {
          context: pending.context,
          teamId: pending.teamId,
          responsibility: 'Delivery',
          contactId: pending.leadId,
          roles: { [pending.leadId]: 'Team lead' },
        },
        'create'
      );
    }
    setPending(null);
    if (failure) {
      setLinkFailure({
        teamId: pending.teamId,
        message: `Team ${pending.name} was created in People, but linking it to ${contextName(
          workTeams.contexts,
          pending.context
        )} failed: ${failure}`,
      });
      return;
    }
    if (assignTask) {
      const assignProblem = workTeams.assign(assignTask.id, pending.teamId);
      if (assignProblem) {
        setLinkFailure({
          teamId: pending.teamId,
          message: `Team ${pending.name} was created, but assigning ${assignTask.key ?? assignTask.title} failed: ${assignProblem}`,
        });
        return;
      }
      onOpenChange(false);
      showToast('Team created', `${assignTask.key ?? assignTask.title} is assigned to ${pending.name}.`, 'success');
      return;
    }
    onOpenChange(false);
    showToast(
      'Team created',
      pending.context
        ? `${pending.name} is linked to ${contextName(workTeams.contexts, pending.context)}.`
        : `${pending.name} was created in People.`,
      'success'
    );
    workTeams.navigate({ kind: 'team', teamId: pending.teamId, tab: 'work' });
  }, [pending, teams, workTeams, onOpenChange, showToast, assignTask]);

  const leadUser = activeUsers.find((u) => u.id === leadId);
  const leadOptions = activeUsers.map((u) => ({ value: u.id, label: u.role ? `${u.name} · ${u.role}` : u.name }));
  const contextKey = contextValue === '__none__' ? null : (contextValue as ContextKey);
  const contextLabel = contextKey ? contextName(workTeams.contexts, contextKey) : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allowed || busy) return;
    setError(null);
    const trimmedName = name.trim();
    const resolvedHandle = slugifyHandle(handle || trimmedName);
    if (!trimmedName) {
      setError('Enter a team name.');
      return;
    }
    if (!resolvedHandle) {
      setError('Enter a team handle using letters, digits or hyphens.');
      return;
    }
    if (teams.some((t) => t.handle.toLowerCase() === resolvedHandle.toLowerCase())) {
      setError('This handle is already taken in People. Choose another handle.');
      return;
    }
    if (!leadUser) {
      setError('Choose an active team lead.');
      return;
    }
    const resolvedMembers = Array.from(new Set([leadId, ...(assignee ? [assignee.id] : []), ...memberIds])).filter((id) =>
      activeUsers.some((u) => u.id === id)
    );
    try {
      const created = await createTeam.mutateAsync({
        name: trimmedName,
        handle: resolvedHandle,
        description: '',
        leadId,
        memberIds: resolvedMembers,
        autoSpace: false,
        ...appearanceChanges(look),
      });
      setPending({ teamId: created.id, context: contextKey, leadId, name: trimmedName });
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open && allowed && workTeams.enabled} onOpenChange={handleOpenChange}>
      <DialogContent initialFocus={nameInputRef} className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col" showCloseButton={false}>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>New team</DialogTitle>
              <DialogDescription className="mt-0.5">
                Create the team in People, then optionally link it to a product or project as its first context.
              </DialogDescription>
            </div>
            <DialogClose disabled={busy} />
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor={nameId} className="block text-xs font-medium text-foreground">
                  Team name
                </label>
                <div className="flex items-center gap-2">
                  <AppearancePicker label="Team icon" auto={teamVisual(name)} value={look} onChange={setLook} disabled={busy} tileClassName="h-9 w-9" />
                  <input
                    ref={nameInputRef}
                    id={nameId}
                    type="text"
                    required
                    value={name}
                    disabled={busy}
                    onChange={(e) => {
                      const next = e.target.value;
                      setName(next);
                      if (!handleEdited) setHandle(slugifyHandle(next));
                      setError(null);
                    }}
                    placeholder="e.g. Social Media"
                    className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 disabled:opacity-60"
                  />
                </div>
              </div>
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Team handle</span>
                <div className="flex h-9 items-center rounded-md border border-input bg-background px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
                  <span className="mr-1 text-xs font-mono text-fg-3">@</span>
                  <input
                    type="text"
                    value={handle}
                    disabled={busy}
                    spellCheck={false}
                    onChange={(e) => {
                      setHandleEdited(true);
                      setHandle(slugifyHandle(e.target.value));
                      setError(null);
                    }}
                    placeholder="social-media"
                    className="w-full min-w-0 bg-transparent font-mono text-sm text-foreground placeholder:text-fg-3 focus:outline-none disabled:opacity-60"
                  />
                </div>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Context</span>
                <Select
                  value={contextValue}
                  onValueChange={setContextValue}
                  options={contextOptions}
                  disabled={busy}
                  aria-label="Team context"
                  className="w-full"
                />
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Team lead</span>
                <Select
                  value={leadId}
                  onValueChange={(next) => {
                    setLeadId(next);
                    setMemberIds((prev) => prev.filter((id) => id !== next));
                  }}
                  options={leadOptions}
                  disabled={busy}
                  aria-label="Team lead"
                  className="w-full"
                  renderValue={() =>
                    leadUser ? (
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <UserAvatar user={leadUser} size="xs" />
                        <span className="truncate">{leadUser.name}</span>
                      </span>
                    ) : (
                      'Select lead'
                    )
                  }
                />
              </div>
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-foreground">Members</legend>
              <p className="text-[11px] text-fg-3">The lead is always included. Everyone joins People; local roster roles are assigned separately.</p>
              <div className="max-h-44 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
                {activeUsers.map((u) => {
                  const isLead = u.id === leadId;
                  const isAssignee = assignTask?.assigneeId === u.id;
                  const checked = isLead || isAssignee || memberIds.includes(u.id);
                  return (
                    <label
                      key={u.id}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground transition-colors duration-150 hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isLead || isAssignee || busy}
                        onChange={() =>
                          setMemberIds((prev) =>
                            prev.includes(u.id) ? prev.filter((id) => id !== u.id) : [...prev, u.id]
                          )
                        }
                        className="h-4 w-4 accent-primary"
                      />
                      <UserAvatar user={u} size="xs" />
                      <span className="min-w-0 flex-1 truncate">{u.name}</span>
                      {isLead ? (
                        <span className="shrink-0 rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                          Lead
                        </span>
                      ) : isAssignee ? (
                        <span className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-fg-2">
                          Assignee
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="rounded-lg border border-border bg-muted/35 p-3 text-xs leading-relaxed text-fg-2">
              <p className="font-semibold text-foreground">What happens on save</p>
              <p className="mt-1">
                <span className="font-medium text-foreground">{name.trim() || 'This team'}</span> is created in People as{' '}
                <span className="font-mono text-[11px]">@{slugifyHandle(handle || name) || 'team'}</span> with{' '}
                {leadUser?.name ?? 'the chosen lead'} as team lead. No Workspace Space is created.
              </p>
              {contextLabel ? (
                <p className="mt-1">
                  It links to <span className="font-medium text-foreground">{contextLabel}</span>. {leadUser?.name ?? 'The lead'} starts as
                  the point of contact for <span className="font-medium text-foreground">Delivery</span> with the{' '}
                  <span className="font-medium text-foreground">Team lead</span> role. Other members join the directory but are not roster
                  participants until you give them a role.
                </p>
              ) : (
                <p className="mt-1">
                  It starts standalone with no product or project linked. It can receive work right away or be linked later from Team →
                  Contexts.
                </p>
              )}
              {assignTask && (
                <p className="mt-1">
                  Task <span className="font-medium text-foreground">{assignTask.key ?? assignTask.title}</span> will be assigned to this team.
                  {assignee ? ` ${assignee.name} joins as a member.` : ' The current assignee is not an active member and is not added.'}
                </p>
              )}
            </div>

            {(error || linkFailure) && (
              <InlineAlert>
                {linkFailure?.message ?? error}
                {linkFailure && (
                  <span className="mt-2 flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onOpenChange(false);
                        workTeams.navigate({ kind: 'team', teamId: linkFailure.teamId, tab: 'work' });
                      }}
                    >
                      Open team
                    </Button>
                  </span>
                )}
              </InlineAlert>
            )}
            {busy && (
              <p role="status" className="text-xs text-fg-3">
                {pending ? 'Team created in People. Waiting for the directory refresh before linking…' : 'Saving the team in People…'}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !name.trim() || Boolean(linkFailure)}>
              {busy
                ? 'Creating team…'
                : assignTask
                  ? 'Create team & assign work'
                  : contextLabel
                    ? 'Create & link team'
                    : 'Create team'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
