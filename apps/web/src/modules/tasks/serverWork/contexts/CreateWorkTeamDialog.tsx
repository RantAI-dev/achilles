import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Users } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatUserFacingError } from '../../../../api/errors';
import type { CreateWorkTeamRequest, CreatedWorkTeam } from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import { useProductsQuery, useProjectsQuery, useWorkApi, type RosterKind } from './data';
import {
  activeUsersOf,
  canManageContextCandidate,
  slugifyHandle,
  targetFromProps,
  useDirectoryIdentity,
  type ContextTarget,
} from './identity';
import {
  Field,
  InlineAlert,
  StatusNote,
  checkboxClass,
  dialogContentClass,
  inputClass,
  selectClass,
} from './shared';

export interface DefaultContext {
  kind: RosterKind;
  id: string;
  name: string;
}

export const CreateWorkTeamDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultContext?: DefaultContext | null;
  onCreated: (created: CreatedWorkTeam) => void;
}> = ({ open, onOpenChange, defaultContext, onCreated }) => {
  const { client, queryClient } = useWorkApi();
  const { currentUser, users, teams, isGuest } = useDirectoryIdentity();
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const productsQuery = useProductsQuery();
  const projectsQuery = useProjectsQuery();
  const defaultValue = defaultContext ? `${defaultContext.kind}:${defaultContext.id}` : '';
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const [leadId, setLeadId] = useState(currentUser.id);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [contextValue, setContextValue] = useState(defaultValue);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const keyRef = useRef(randomUuid());
  const allowed = canDeleteOrCreateTeam(currentUser);

  useEffect(() => {
    if (!open) return;
    keyRef.current = randomUuid();
    setName('');
    setHandle('');
    setHandleEdited(false);
    setLeadId(currentUser.id);
    setMemberIds([]);
    setContextValue(defaultValue);
    setError(null);
    setFieldErrors({});
    setStatus(null);
    setPosting(false);
  }, [open, currentUser.id, defaultValue]);

  const contextOptions = useMemo(() => {
    const rows: DefaultContext[] = [];
    const seen = new Set<string>();
    const add = (target: ContextTarget | null) => {
      if (!target || target.archived || seen.has(`${target.kind}:${target.id}`)) return;
      if (!canManageContextCandidate(currentUser, target, teams)) return;
      seen.add(`${target.kind}:${target.id}`);
      rows.push({ kind: target.kind, id: target.id, name: target.name });
    };
    for (const project of projectsQuery.isError ? [] : projectsQuery.data ?? []) {
      add(targetFromProps(undefined, project));
    }
    for (const product of productsQuery.isError ? [] : productsQuery.data ?? []) {
      add(targetFromProps(product, undefined));
    }
    if (defaultContext && !seen.has(`${defaultContext.kind}:${defaultContext.id}`)) {
      seen.add(`${defaultContext.kind}:${defaultContext.id}`);
      rows.unshift(defaultContext);
    }
    return rows;
  }, [productsQuery.data, productsQuery.isError, projectsQuery.data, projectsQuery.isError, currentUser, teams, defaultContext]);

  const leadOptions = activeUsers.some((user) => user.id === leadId)
    ? activeUsers
    : [currentUser, ...activeUsers];
  const leadUser = leadOptions.find((user) => user.id === leadId);
  const pending = posting || status !== null;

  const selectedContext = contextValue
    ? contextOptions.find((row) => `${row.kind}:${row.id}` === contextValue) ?? null
    : null;
  const contextFetching = productsQuery.isPending || projectsQuery.isPending;
  const contextFailed = productsQuery.isError && projectsQuery.isError;

  const toggleMember = (userId: string) =>
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    if (isGuest || !allowed) {
      setError('Only an organization owner or admin can create a team.');
      return;
    }
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = 'Enter a team name.';
    else if (trimmedName.length > 120) errors.name = 'Keep the team name under 120 characters.';
    const resolvedHandle = slugifyHandle(handle || trimmedName);
    if (!resolvedHandle) errors.handle = 'Enter a team handle using letters, digits or hyphens.';
    if (!leadUser || leadUser.orgRole === 'guest') errors.leadId = 'Choose an active team lead.';
    if (contextValue && !selectedContext) errors.context = 'Choose an available context.';
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    const memberList = Array.from(
      new Set([leadId, ...memberIds].filter((id) => activeUsers.some((user) => user.id === id))),
    );
    const context = selectedContext
      ? { kind: selectedContext.kind, id: selectedContext.id, responsibility: 'Delivery', leadRoleLabel: 'Team lead' }
      : null;
    const body: CreateWorkTeamRequest = {
      team: {
        name: trimmedName,
        handle: resolvedHandle,
        leadId,
        memberIds: memberList,
        autoSpace: false,
      },
      settings: {
        template: 'Custom',
        defaultView: 'Board',
      },
      context,
      assignment: null,
    };
    setStatus('Creating team…');
    setPosting(true);
    let created: CreatedWorkTeam;
    try {
      created = await client.createWorkTeam(body, keyRef.current);
    } catch (err) {
      setPosting(false);
      if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === 'conflict') {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
      }
      setStatus(null);
      setError(formatUserFacingError(err, 'The team could not be created. Try again.'));
      return;
    }
    setPosting(false);
    await queryClient.invalidateQueries({ queryKey: ['work'] });
    setStatus(null);
    onOpenChange(false);
    onCreated(created);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title="New team"
        description="Creates the team in People without a Workspace Space. Optionally link a product or project in the same transaction."
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-fg-2">
              <Users className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
              <p className="min-w-0">
                Membership lives in People. If you link a context, the lead starts as the point of contact with role
                <span className="font-medium text-foreground"> Team lead </span>
                and responsibility <span className="font-medium text-foreground">Delivery</span>. No automatic Workspace
                Space is created.
              </p>
            </div>
            <InlineAlert>{error}</InlineAlert>
            {!allowed && (
              <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                Only an organization owner or admin can create a team. You can still link an existing team from a roster.
              </p>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Team name" htmlFor="create-team-name" error={fieldErrors.name}>
                <input
                  id="create-team-name"
                  type="text"
                  value={name}
                  disabled={pending || !allowed}
                  maxLength={120}
                  placeholder="e.g. Social Media"
                  onChange={(event) => {
                    const next = event.target.value;
                    setName(next);
                    if (!handleEdited) setHandle(slugifyHandle(next));
                  }}
                  className={inputClass}
                />
              </Field>
              <Field label="Team handle" htmlFor="create-team-handle" error={fieldErrors.handle}>
                <input
                  id="create-team-handle"
                  type="text"
                  value={handle}
                  disabled={pending || !allowed}
                  maxLength={24}
                  placeholder="social-media"
                  spellCheck={false}
                  onChange={(event) => {
                    setHandleEdited(true);
                    setHandle(slugifyHandle(event.target.value));
                  }}
                  className={inputClass}
                />
              </Field>
              <Field label="Team lead" htmlFor="create-team-lead" error={fieldErrors.leadId}>
                <select
                  id="create-team-lead"
                  value={leadId}
                  disabled={pending || !allowed}
                  onChange={(event) => {
                    const next = event.target.value;
                    setLeadId(next);
                    setMemberIds((prev) => prev.filter((id) => id !== next));
                  }}
                  className={selectClass}
                >
                  {leadOptions.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                      {user.role ? ` · ${user.role}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="Context"
                htmlFor="create-team-context"
                error={fieldErrors.context}
                hint={
                  contextFetching
                    ? 'Loading contexts…'
                    : contextFailed
                      ? 'Context options could not be loaded. You can create a standalone team.'
                      : 'Optional. Linked in the same transaction.'
                }
              >
                <select
                  id="create-team-context"
                  value={selectedContext ? `${selectedContext.kind}:${selectedContext.id}` : ''}
                  disabled={pending || !allowed}
                  onChange={(event) => setContextValue(event.target.value)}
                  className={selectClass}
                >
                  <option value="">No context (standalone)</option>
                  {contextOptions.map((row) => (
                    <option key={`${row.kind}:${row.id}`} value={`${row.kind}:${row.id}`}>
                      {row.kind === 'product' ? 'Product' : 'Project'} · {row.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>

            {contextFailed && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
                <InlineAlert className="flex-1 border-0 bg-transparent p-0">
                  Context options could not be loaded. You can still create a standalone team.
                </InlineAlert>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    void productsQuery.refetch();
                    void projectsQuery.refetch();
                  }}
                >
                  Retry contexts
                </Button>
              </div>
            )}
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Members</legend>
              <p className="text-xs text-fg-3">
                The lead is always included. Other members join People; context roles are assigned separately.
              </p>
              <div className="max-h-44 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
                {activeUsers.map((user) => {
                  const isLead = user.id === leadId;
                  const checked = isLead || memberIds.includes(user.id);
                  return (
                    <label
                      key={user.id}
                      htmlFor={`create-team-member-${user.id}`}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                    >
                      <input
                        id={`create-team-member-${user.id}`}
                        aria-label={user.name}
                        type="checkbox"
                        checked={checked}
                        disabled={isLead || pending || !allowed}
                        onChange={() => toggleMember(user.id)}
                        className={checkboxClass}
                      />
                      <span className="min-w-0 flex-1 truncate">{user.name}</span>
                      {isLead && (
                        <span className="shrink-0 rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                          Lead
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs leading-relaxed text-fg-2">
              <p className="font-semibold text-foreground">What happens on save</p>
              <p className="mt-1">
                <span className="font-medium text-foreground">{name.trim() || 'This team'}</span> is created in People as{' '}
                <span className="font-mono text-[11px]">@{slugifyHandle(handle || name) || 'team'}</span> with{' '}
                {leadUser?.name ?? 'the chosen lead'} as lead and no Workspace Space.
              </p>
              <p className="mt-1">
                {selectedContext
                  ? `${leadUser?.name ?? 'The lead'} starts as contact for ${selectedContext.name} with responsibility Delivery and role Team lead.`
                  : 'No product or project is linked. The team can receive work directly or be linked later.'}
              </p>
            </div>
            {status && <StatusNote busy>{status}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending || !allowed || isGuest}>
              {pending ? 'Creating team…' : 'Create team'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
