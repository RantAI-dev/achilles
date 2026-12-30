import React, { useEffect, useMemo, useState } from 'react';
import { Save } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { formatUserFacingError, isApiError } from '../../../../api/errors';
import type { ProjectChanges, WorkProject } from '../../../../api/clients/work/contexts';
import { useWorkApi } from './data';
import {
  activeUsersOf,
  canManageProjectCandidate,
  useDirectoryIdentity,
  visibilityLabel,
} from './identity';
import { ProjectLinksEditor } from './ProjectLinksEditor';
import {
  Badge,
  Field,
  InlineAlert,
  StatusNote,
  checkboxClass,
  inputClass,
  selectClass,
  textareaClass,
} from './shared';
import { GuestMark, GuestMemberNote, projectMemberCandidates } from './guestMembers';

interface ProjectDraft {
  name: string;
  description: string;
  color: string;
  visibility: string;
  leadId: string;
  ownerTeamId: string;
  memberIds: string[];
}

function draftFrom(project: WorkProject): ProjectDraft {
  return {
    name: project.name,
    description: project.description,
    color: project.color,
    visibility: project.visibility,
    leadId: project.leadId,
    ownerTeamId: project.ownerTeamId ?? '',
    memberIds: [...project.memberIds],
  };
}

function sameIds(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

export const ProjectSettings: React.FC<{ project: WorkProject }> = ({ project }) => {
  const { client, queryClient } = useWorkApi();
  const { currentUser, users, teams, isGuest } = useDirectoryIdentity();
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const candidates = useMemo(() => projectMemberCandidates(users), [users]);
  const visibleIds = useMemo(() => new Set(candidates.map((user) => user.id)), [candidates]);
  const [current, setCurrent] = useState(project);
  const [draft, setDraft] = useState<ProjectDraft>(() => draftFrom(project));
  const [extraMembers, setExtraMembers] = useState<string[]>(() =>
    project.memberIds.filter((id) => !visibleIds.has(id)),
  );
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // A newer read replaces the form only while nothing is edited; an edit keeps its version, so
  // the save is refused and reviewed instead of overwriting.
  const untouched = JSON.stringify(draft) === JSON.stringify(draftFrom(current));
  useEffect(() => {
    if (project.id === current.id && (project.version <= current.version || !untouched)) return;
    setCurrent(project);
    setDraft(draftFrom(project));
    setExtraMembers(project.memberIds.filter((id) => !visibleIds.has(id)));
    setError(null);
  }, [project.id, project.version, untouched]);

  useEffect(() => {
    setExtraMembers(current.memberIds.filter((id) => !visibleIds.has(id)));
  }, [visibleIds]);

  const archived = current.state === 'archived';
  const canManage = canManageProjectCandidate(currentUser, current, teams);
  const disabled = !canManage || archived || pending;
  const leadOptions = activeUsers.some((user) => user.id === draft.leadId)
    ? activeUsers
    : [currentUser, ...activeUsers];
  const ownerTeam = teams.find((team) => team.id === draft.ownerTeamId);
  const teamOptions = draft.ownerTeamId && !ownerTeam
    ? [{ id: draft.ownerTeamId, name: 'Unavailable team', handle: '' }, ...teams]
    : teams;

  const toggleMember = (userId: string) =>
    setDraft((prev) => ({
      ...prev,
      memberIds: prev.memberIds.includes(userId)
        ? prev.memberIds.filter((id) => id !== userId)
        : [...prev.memberIds, userId],
    }));

  const refreshLatest = async () => {
    const latest = await client.getProject(current.id);
    const preserved = latest.memberIds.filter((id) => !visibleIds.has(id));
    const mergedExtra = Array.from(new Set([...extraMembers, ...preserved]));
    setCurrent(latest);
    setExtraMembers(mergedExtra);
    setDraft((prev) => ({
      ...prev,
      leadId: latest.leadId === current.leadId ? prev.leadId : latest.leadId,
      visibility: latest.visibility === current.visibility ? prev.visibility : latest.visibility,
      ownerTeamId:
        (latest.ownerTeamId ?? '') === (current.ownerTeamId ?? '')
          ? prev.ownerTeamId
          : latest.ownerTeamId ?? '',
      memberIds: Array.from(
        new Set([
          ...prev.memberIds.filter((id) => visibleIds.has(id)),
          ...latest.memberIds.filter((id) => visibleIds.has(id)),
          ...mergedExtra,
        ]),
      ),
    }));
  };

  const buildChanges = (): { changes: ProjectChanges; error?: string } => {
    const changes: ProjectChanges = {};
    const name = draft.name.trim();
    if (!name) return { changes, error: 'Enter a project name.' };
    if (name.length > 120) return { changes, error: 'Keep the project name under 120 characters.' };
    if (!draft.color.trim() || draft.color.trim().length > 32) {
      return { changes, error: 'Choose a project color.' };
    }
    if (!['company', 'team', 'private'].includes(draft.visibility)) {
      return { changes, error: 'Choose a visibility.' };
    }
    const lead = leadOptions.find((user) => user.id === draft.leadId);
    if (!lead || lead.orgRole === 'guest') return { changes, error: 'Choose an active project lead.' };
    if (name !== current.name) changes.name = name;
    if (draft.description.trim() !== current.description) changes.description = draft.description.trim();
    if (draft.color.trim() !== current.color) changes.color = draft.color.trim();
    if (draft.visibility !== current.visibility) changes.visibility = draft.visibility;
    if (draft.leadId !== current.leadId) changes.leadId = draft.leadId;
    if (draft.ownerTeamId !== (current.ownerTeamId ?? '')) {
      changes.ownerTeamId = (draft.ownerTeamId || null) as unknown as string;
    }
    const memberIds = Array.from(new Set([...draft.memberIds, ...extraMembers]));
    if (!sameIds(memberIds, current.memberIds)) changes.memberIds = memberIds;
    return { changes };
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setStatus(null);
    if (isGuest || !canManage || archived) {
      setError('You cannot edit this project.');
      return;
    }
    const result = buildChanges();
    if (result.error) {
      setError(result.error);
      return;
    }
    if (Object.keys(result.changes).length === 0) {
      setStatus('No changes to save.');
      return;
    }
    setPending(true);
    try {
      const updated = await client.patchProject(current.id, {
        expectedVersion: current.version,
        changes: result.changes,
      });
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setCurrent(updated);
      setDraft(draftFrom(updated));
      setExtraMembers(updated.memberIds.filter((id) => !visibleIds.has(id)));
      setStatus('Project settings saved.');
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          await refreshLatest();
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError('This project changed. The latest version is loaded; review your draft and save again.');
        } catch (refreshErr) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError(formatUserFacingError(refreshErr, 'This project changed and the latest version could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'The project could not be saved. Try again.'));
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="w-full max-w-3xl space-y-4 px-4 py-4 md:px-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Project settings</h2>
          <p className="mt-0.5 text-xs text-fg-3">
            {current.key} · {current.name}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {archived && <Badge tone="gray">Archived</Badge>}
          <Badge tone={current.visibility === 'private' ? 'purple' : current.visibility === 'team' ? 'blue' : 'gray'}>
            {visibilityLabel(current.visibility)}
          </Badge>
        </div>
      </div>

      {!canManage && (
        <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
          Read only · Only the project lead, an organization admin, or the owner team lead can change project settings.
        </p>
      )}
      {archived && (
        <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
          Archived projects are read only. Project lifecycle actions live with delivery controls.
        </p>
      )}
      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}

      <form onSubmit={save} noValidate className="space-y-4 rounded-lg border border-border bg-card p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Project name" htmlFor="settings-project-name" className="sm:col-span-2">
            <input
              id="settings-project-name"
              type="text"
              value={draft.name}
              disabled={disabled}
              maxLength={120}
              onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
              className={inputClass}
            />
          </Field>
          <Field label="Project lead" htmlFor="settings-project-lead">
            <select
              id="settings-project-lead"
              value={draft.leadId}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, leadId: event.target.value }))}
              className={selectClass}
            >
              {leadOptions.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Owner team" htmlFor="settings-project-owner-team">
            <select
              id="settings-project-owner-team"
              value={draft.ownerTeamId}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, ownerTeamId: event.target.value }))}
              className={selectClass}
            >
              <option value="">No owner team</option>
              {teamOptions.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.handle ? `${team.name} (@${team.handle})` : team.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Visibility" htmlFor="settings-project-visibility">
            <select
              id="settings-project-visibility"
              value={draft.visibility}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, visibility: event.target.value }))}
              className={selectClass}
            >
              <option value="company">Company</option>
              <option value="team">Owner team only</option>
              <option value="private">Private</option>
            </select>
          </Field>
          <Field label="Color" htmlFor="settings-project-color">
            <input
              id="settings-project-color"
              type="color"
              value={draft.color}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, color: event.target.value }))}
              className="h-9 w-full cursor-pointer rounded-md border border-input bg-background px-1 disabled:opacity-60 max-md:h-11"
            />
          </Field>
          <Field label="Description" htmlFor="settings-project-description" className="sm:col-span-2">
            <textarea
              id="settings-project-description"
              value={draft.description}
              disabled={disabled}
              maxLength={1000}
              onChange={(event) => setDraft((prev) => ({ ...prev, description: event.target.value }))}
              className={textareaClass}
            />
          </Field>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-fg-2">Members</legend>
          <p className="text-xs text-fg-3">
            The lead and these members can always see this project.
          </p>
          {extraMembers.length > 0 && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
              {extraMembers.length} existing {extraMembers.length === 1 ? 'member is' : 'members are'} not visible in the
              directory and will be kept.
            </p>
          )}
          <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
            {candidates.map((user) => {
              const isSelf = user.id === currentUser.id;
              const checked = draft.memberIds.includes(user.id);
              return (
                <label
                  key={user.id}
                  htmlFor={`settings-project-member-${user.id}`}
                  className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                >
                  <input
                    id={`settings-project-member-${user.id}`}
                    aria-label={`${user.name}${isSelf ? ' (you)' : ''}${user.orgRole === 'guest' ? ', guest' : ''}`}
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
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
          <GuestMemberNote users={users} memberIds={draft.memberIds} visibility={draft.visibility} />
        </fieldset>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
          {pending && <StatusNote busy>Saving project…</StatusNote>}
          {canManage && (
            <Button type="submit" size="sm" disabled={disabled}>
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              Save project
            </Button>
          )}
        </div>
      </form>

      <ProjectLinksEditor
        project={current}
        canManage={canManage}
        onProjectUpdated={(updated) => setCurrent(updated)}
      />
    </div>
  );
};
