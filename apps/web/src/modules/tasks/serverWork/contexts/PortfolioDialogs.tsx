import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatUserFacingError } from '../../../../api/errors';
import type {
  NewProject,
  WorkProduct,
  WorkProject,
} from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { useWorkApi } from './data';
import {
  projectKeyFromName,
  useDirectoryIdentity,
  activeUsersOf,
} from './identity';
import {
  Field,
  InlineAlert,
  StatusNote,
  checkboxClass,
  dialogContentClass,
  inputClass,
  isConflictError,
  selectClass,
  textareaClass,
} from './shared';
import { GuestMark, GuestMemberNote, projectMemberCandidates } from './guestMembers';

export const NewProjectDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  products: WorkProduct[];
  onCreated: (project: WorkProject) => void;
}> = ({ open, onOpenChange, products, onCreated }) => {
  const { client, queryClient } = useWorkApi();
  const { currentUser, users, teams, isGuest } = useDirectoryIdentity();
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const availableProducts = useMemo(
    () => products.filter((product) => !product.isArchived),
    [products],
  );
  const [name, setName] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [color, setColor] = useState('#6366f1');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState('company');
  const [leadId, setLeadId] = useState(currentUser.id);
  const [ownerTeamId, setOwnerTeamId] = useState('');
  const [targetOn, setTargetOn] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([currentUser.id]);
  const [productIds, setProductIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<WorkProject | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const keyRef = useRef<string>(randomUuid());

  useEffect(() => {
    if (!open) return;
    keyRef.current = randomUuid();
    setName('');
    setKeyInput('');
    setColor('#6366f1');
    setDescription('');
    setVisibility('company');
    setLeadId(currentUser.id);
    setOwnerTeamId('');
    setTargetOn('');
    setMemberIds([currentUser.id]);
    setProductIds([]);
    setError(null);
    setFieldErrors({});
    setCreated(null);
    setStatus(null);
    setPosting(false);
  }, [open, currentUser.id]);

  const leadUser = activeUsers.find((user) => user.id === leadId);
  const leadOptions = activeUsers.some((user) => user.id === leadId)
    ? activeUsers
    : currentUser.id === leadId
      ? [currentUser, ...activeUsers]
      : activeUsers;
  const pending = posting || status !== null;

  const toggleMember = (userId: string) =>
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );

  const toggleProduct = (productId: string) =>
    setProductIds((prev) =>
      prev.includes(productId) ? prev.filter((id) => id !== productId) : [...prev, productId],
    );

  const saveLinks = async (project: WorkProject) => {
    const links = productIds.map((productId) => ({
      productId,
      mode: 'all',
      itemIds: [] as string[],
    }));
    let version = project.version;
    let refreshed = project;
    try {
      refreshed = await client.replaceProjectLinks(project.id, {
        expectedVersion: version,
        links,
      });
    } catch (err) {
      if (isConflictError(err)) {
        try {
          const latest = await client.getProject(project.id);
          version = latest.version;
          refreshed = latest;
          refreshed = await client.replaceProjectLinks(project.id, {
            expectedVersion: version,
            links,
          });
        } catch (retryErr) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setCreated(refreshed);
          setStatus(null);
          setError(formatUserFacingError(retryErr, 'The project was created, but its product links could not be saved.'));
          return;
        }
      } else {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        setCreated(project);
        setStatus(null);
        setError(formatUserFacingError(err, 'The project was created, but its product links could not be saved.'));
        return;
      }
    }
    await queryClient.invalidateQueries({ queryKey: ['work'] });
    setStatus(null);
    onOpenChange(false);
    onCreated(refreshed);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    if (created) {
      setStatus('Saving product links…');
      await saveLinks(created);
      return;
    }
    if (isGuest) {
      setError('Guests cannot create projects.');
      return;
    }
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = 'Enter a project name.';
    else if (trimmedName.length > 120) errors.name = 'Keep the project name under 120 characters.';
    const trimmedKey = keyInput.trim();
    if (trimmedKey && !/^[A-Za-z0-9]{2,5}$/.test(trimmedKey)) {
      errors.key = 'Use 2 to 5 letters or numbers for the project key.';
    }
    if (!leadUser || leadUser.orgRole === 'guest') errors.leadId = 'Choose an active project lead.';
    if (!['company', 'private', 'team'].includes(visibility)) errors.visibility = 'Choose a visibility.';
    if (!color.trim() || color.trim().length > 32) errors.color = 'Choose a project color.';
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    const body: NewProject = {
      key: trimmedKey || projectKeyFromName(trimmedName),
      name: trimmedName,
      description: description.trim(),
      color: color.trim(),
      visibility,
      leadId,
      ownerTeamId: ownerTeamId || null,
      memberIds: Array.from(new Set([currentUser.id, ...memberIds])),
      targetOn: targetOn || null,
    };
    setStatus('Creating project…');
    setPosting(true);
    let project: WorkProject;
    try {
      project = await client.createProject(body, keyRef.current);
    } catch (err) {
      setPosting(false);
      if (isConflictError(err)) await queryClient.invalidateQueries({ queryKey: ['work'] });
      setStatus(null);
      setError(formatUserFacingError(err, 'The project could not be created. Try again.'));
      return;
    }
    setPosting(false);
    if (productIds.length > 0) {
      setCreated(project);
      setStatus('Saving product links…');
      await saveLinks(project);
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ['work'] });
    setStatus(null);
    onOpenChange(false);
    onCreated(project);
  };

  const locked = Boolean(created);

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title="New project"
        description="A project can stand alone or link to one or more products."
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Project name" htmlFor="new-project-name" error={fieldErrors.name} className="sm:col-span-2">
                <input
                  id="new-project-name"
                  type="text"
                  value={name}
                  disabled={locked || pending}
                  maxLength={120}
                  placeholder="Give this project a name"
                  onChange={(event) => setName(event.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field
                label="Key"
                htmlFor="new-project-key"
                hint="Optional, 2–5 letters or numbers. Generated from the name when blank."
                error={fieldErrors.key}
              >
                <input
                  id="new-project-key"
                  type="text"
                  value={keyInput}
                  disabled={locked || pending}
                  maxLength={5}
                  placeholder="e.g. Q4L"
                  onChange={(event) => setKeyInput(event.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Color" htmlFor="new-project-color" error={fieldErrors.color}>
                <input
                  id="new-project-color"
                  type="color"
                  value={color}
                  disabled={locked || pending}
                  onChange={(event) => setColor(event.target.value)}
                  className="h-9 w-full cursor-pointer rounded-md border border-input bg-background px-1 disabled:opacity-60 max-md:h-11"
                />
              </Field>
              <Field label="Project lead" htmlFor="new-project-lead" error={fieldErrors.leadId}>
                <select
                  id="new-project-lead"
                  value={leadId}
                  disabled={locked || pending}
                  onChange={(event) => setLeadId(event.target.value)}
                  className={selectClass}
                >
                  {leadOptions.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Owner team" htmlFor="new-project-owner-team" hint="Optional. People team that owns this project.">
                <select
                  id="new-project-owner-team"
                  value={ownerTeamId}
                  disabled={locked || pending}
                  onChange={(event) => setOwnerTeamId(event.target.value)}
                  className={selectClass}
                >
                  <option value="">No owner team</option>
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name} (@{team.handle})
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Visibility" htmlFor="new-project-visibility" error={fieldErrors.visibility}>
                <select
                  id="new-project-visibility"
                  value={visibility}
                  disabled={locked || pending}
                  onChange={(event) => setVisibility(event.target.value)}
                  className={selectClass}
                >
                  <option value="company">Company</option>
                  <option value="team">Owner team only</option>
                  <option value="private">Private</option>
                </select>
              </Field>
              <Field label="Target date" htmlFor="new-project-target" hint="Optional.">
                <input
                  id="new-project-target"
                  type="date"
                  value={targetOn}
                  disabled={locked || pending}
                  onChange={(event) => setTargetOn(event.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Description" htmlFor="new-project-description" className="sm:col-span-2">
                <textarea
                  id="new-project-description"
                  value={description}
                  disabled={locked || pending}
                  maxLength={1000}
                  placeholder="What should this project achieve?"
                  onChange={(event) => setDescription(event.target.value)}
                  className={textareaClass}
                />
              </Field>
            </div>

            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Members</legend>
              <p className="text-xs text-fg-3">
                These people can see a private or team project. You are always included.
              </p>
              <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
                {projectMemberCandidates(users).map((user) => {
                  const isSelf = user.id === currentUser.id;
                  return (
                    <label
                      key={user.id}
                      htmlFor={`new-project-member-${user.id}`}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                    >
                      <input
                        id={`new-project-member-${user.id}`}
                        aria-label={`${user.name}${isSelf ? ' (you)' : ''}${user.orgRole === 'guest' ? ', guest' : ''}`}
                        type="checkbox"
                        checked={isSelf || memberIds.includes(user.id)}
                        disabled={isSelf || locked || pending}
                        onChange={() => toggleMember(user.id)}
                        className={checkboxClass}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {user.name}
                        {isSelf ? ' (you)' : ''}
                      </span>
                      <GuestMark user={user} />
                      {user.role && <span className="shrink-0 truncate text-xs text-fg-3">{user.role}</span>}
                    </label>
                  );
                })}
              </div>
              <GuestMemberNote users={users} memberIds={memberIds} visibility={visibility} />
            </fieldset>

            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Products · optional</legend>
              <p className="text-xs text-fg-3">
                Leave all unchecked for a standalone project. A checked product shows all of this project's work.
              </p>
              {availableProducts.length === 0 ? (
                <p className="text-xs text-fg-3">No active products are available to link.</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  {availableProducts.map((product) => (
                    <label
                      key={product.id}
                      htmlFor={`new-project-product-${product.id}`}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-hover"
                    >
                      <input
                        id={`new-project-product-${product.id}`}
                        type="checkbox"
                        checked={productIds.includes(product.id)}
                        disabled={locked || pending}
                        onChange={() => toggleProduct(product.id)}
                        className={checkboxClass}
                      />
                      <span className="min-w-0 flex-1 truncate">{product.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
            {status && <StatusNote busy>{status}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={isGuest || pending}>
              {pending
                ? created
                  ? 'Saving product links…'
                  : 'Creating project…'
                : created
                  ? 'Retry product links'
                  : 'Create project'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
