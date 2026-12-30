import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVersionAtOpen } from '../heldVersion';
import { Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../api/errors';
import type {
  CreateTeamLink,
  TeamRosterRow,
  UpdateTeamLink,
} from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import type { Team, UserProfile } from '../../../../types/achilles';
import { useWorkApi } from './data';
import { eligibleTeamMembers, findUser, type ContextTarget } from './identity';
import {
  Field,
  InlineAlert,
  StatusNote,
  dialogContentClass,
  inputClass,
  selectClass,
} from './shared';

interface ParticipantInput {
  userId: string;
  roleLabel: string;
}

export const LinkTeamDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ContextTarget;
  existing?: TeamRosterRow;
  linkedTeamIds: ReadonlySet<string>;
  directoryTeams: Team[];
  users: UserProfile[];
  canManage: boolean;
  canCreateTeam: boolean;
  onCreateNewTeam: () => void;
}> = ({
  open,
  onOpenChange,
  target,
  existing,
  linkedTeamIds,
  directoryTeams,
  users,
  canManage,
  canCreateTeam,
  onCreateNewTeam,
}) => {
  const { client, queryClient } = useWorkApi();
  const editing = Boolean(existing);
  const [openedVersion, retakeVersion] = useVersionAtOpen(open, existing?.version ?? 0, existing?.teamId);
  const [teamId, setTeamId] = useState(existing?.teamId ?? '');
  const [responsibility, setResponsibility] = useState(existing?.responsibility ?? '');
  const [contactId, setContactId] = useState(existing?.contactId ?? '');
  const [roleInputs, setRoleInputs] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  usePhoneBack(open, () => {
    if (pending) return false;
    onOpenChange(false);
  });
  const keyRef = useRef(randomUuid());

  const availableTeams = useMemo(
    () =>
      directoryTeams
        .filter((team) => team.id === existing?.teamId || !linkedTeamIds.has(team.id))
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [directoryTeams, linkedTeamIds, existing?.teamId],
  );

  const selectedTeam = editing
    ? directoryTeams.find((team) => team.id === existing?.teamId)
    : availableTeams.find((team) => team.id === teamId);

  const members = useMemo(() => {
    if (selectedTeam) {
      const eligible = eligibleTeamMembers(selectedTeam, users);
      const ids = new Set(eligible.map((user) => user.id));
      const extra = (existing?.participants ?? [])
        .map((participant) => findUser(users, participant.userId))
        .filter((user): user is UserProfile => Boolean(user && user.orgRole !== 'guest' && !ids.has(user.id)));
      return [...eligible, ...extra];
    }
    if (!existing) return [];
    return existing.participants
      .map((participant) => findUser(users, participant.userId))
      .filter((user): user is UserProfile => Boolean(user && user.orgRole !== 'guest'))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [selectedTeam, users, existing]);

  const initializeForTeam = (nextTeamId: string, editRow?: TeamRosterRow) => {
    if (editRow) {
      setTeamId(editRow.teamId);
      setResponsibility(editRow.responsibility);
      setContactId(editRow.contactId ?? '');
      setRoleInputs(
        Object.fromEntries(editRow.participants.map((participant) => [participant.userId, participant.roleLabel])),
      );
      return;
    }
    setTeamId(nextTeamId);
    setResponsibility('');
    const team = directoryTeams.find((row) => row.id === nextTeamId);
    const teamMembers = team ? eligibleTeamMembers(team, users) : [];
    const leadId = teamMembers.find((member) => member.id === team?.leadId)?.id ?? teamMembers[0]?.id ?? '';
    setContactId(leadId);
    setRoleInputs(
      Object.fromEntries(teamMembers.map((member) => [member.id, member.id === leadId ? 'Team lead' : ''])),
    );
  };

  useEffect(() => {
    if (!open) return;
    keyRef.current = randomUuid();
    setError(null);
    setPending(false);
    setConfirmRemove(false);
    initializeForTeam(existing?.teamId ?? '', existing);
    // Seed the draft only when the dialog opens or switches row; a version refresh must keep the draft.
  }, [open, existing?.teamId]);

  const chooseTeam = (nextTeamId: string) => {
    setError(null);
    initializeForTeam(nextTeamId);
  };

  const toggleRole = (userId: string, value: string) => {
    setError(null);
    setRoleInputs((prev) => ({ ...prev, [userId]: value }));
  };

  const readDraft = ():
    | { ok: true; responsibility: string; contactId: string; participants: ParticipantInput[] }
    | { ok: false; error: string } => {
    const trimmedResponsibility = responsibility.trim();
    if (trimmedResponsibility.length < 1 || trimmedResponsibility.length > 96) {
      return { ok: false, error: 'Enter a responsibility of 1 to 96 characters.' };
    }
    const activeMemberIds = new Set(members.map((member) => member.id));
    const participants: ParticipantInput[] = [];
    for (const member of members) {
      const role = (roleInputs[member.id] ?? '').trim();
      if (!role) continue;
      if (role.length > 60) {
        return { ok: false, error: `Enter a role of 1 to 60 characters for ${member.name}.` };
      }
      if (!activeMemberIds.has(member.id)) {
        return { ok: false, error: 'Choose only current team members as participants.' };
      }
      participants.push({ userId: member.id, roleLabel: role });
    }
    if (participants.length === 0) {
      return { ok: false, error: 'Give at least one team member a role in this context.' };
    }
    const contact = participants.find((participant) => participant.userId === contactId);
    if (!contact) {
      return { ok: false, error: 'Choose a point of contact and give them a role.' };
    }
    participants.sort((a, b) => a.userId.localeCompare(b.userId));
    return { ok: true, responsibility: trimmedResponsibility, contactId, participants };
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!canManage || target.archived) {
      setError('This roster is read only.');
      return;
    }
    if (!editing && !selectedTeam) {
      setError('Choose an existing team.');
      return;
    }
    const draft = readDraft();
    if (!draft.ok) {
      setError(draft.error);
      return;
    }
    setPending(true);
    try {
      if (editing && existing) {
        if (existing.version === null || existing.version === undefined) {
          setError('This participation needs a refresh before it can be changed.');
          setPending(false);
          return;
        }
        const body: UpdateTeamLink = {
          teamId: existing.teamId,
          responsibility: draft.responsibility,
          contactId: draft.contactId,
          participants: draft.participants,
          expectedVersion: openedVersion,
        };
        if (target.kind === 'project') {
          await client.updateProjectTeam(target.id, existing.teamId, body);
        } else {
          await client.updateProductTeam(target.id, existing.teamId, body);
        }
      } else if (selectedTeam) {
        const body: CreateTeamLink = {
          teamId: selectedTeam.id,
          responsibility: draft.responsibility,
          contactId: draft.contactId,
          participants: draft.participants,
        };
        if (target.kind === 'project') {
          await client.linkProjectTeam(target.id, body, keyRef.current);
        } else {
          await client.linkProductTeam(target.id, body, keyRef.current);
        }
      }
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setPending(false);
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        await retakeVersion();
        setError('This participation changed. The latest values are loaded; review your draft and save again.');
      } else {
        setError(formatUserFacingError(err, 'The team participation could not be saved. Try again.'));
      }
      setPending(false);
    }
  };

  const remove = async () => {
    if (!existing || !canManage || pending) return;
    if (existing.version === null || existing.version === undefined) {
      setError('This participation needs a refresh before it can be removed.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (target.kind === 'project') {
        await client.unlinkProjectTeam(target.id, existing.teamId, openedVersion);
      } else {
        await client.unlinkProductTeam(target.id, existing.teamId, openedVersion);
      }
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setPending(false);
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        await retakeVersion();
        setError('This participation changed. The latest values are loaded; review and try again.');
      } else {
        setError(formatUserFacingError(err, 'The team could not be removed from this context. Try again.'));
      }
      setPending(false);
    }
  };

  const selectedTeamName =
    existing?.teamName ?? selectedTeam?.name ?? availableTeams.find((team) => team.id === teamId)?.name ?? 'team';
  const contactOptions = members.map((member) => ({ id: member.id, name: member.name }));

  if (open && confirmRemove && existing) {
    return (
      <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
        <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>
                Remove {selectedTeamName} from {target.name}?
              </DialogTitle>
              <DialogDescription className="mt-1">
                This removes the team&apos;s local roles and contact from this context only. The team, its People
                members, access, ACL, assigned work and history stay unchanged.
              </DialogDescription>
            </div>
            <DialogClose disabled={pending} />
          </div>
          <div className="space-y-3 px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <p className="text-xs leading-relaxed text-fg-3">
              Work owned by {selectedTeamName} in {target.name} remains and appears under Other teams with work here.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirmRemove(false)}>
              Keep team
            </Button>
            <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => void remove()}>
              {pending ? 'Removing…' : 'Remove team'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title={editing ? 'Edit participation' : 'Add team'}
        description={
          editing
            ? `${selectedTeamName} · ${target.name}`
            : 'Bring in an existing team and choose who takes part. This does not change who is on the team or who has access.'
        }
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {existing?.hasMissingContact && (
              <p role="status" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                The previous point of contact is no longer active on this team. Choose a current team member as contact.
              </p>
            )}
            {!canManage && (
              <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                Read only · You can view this participation but cannot change it.
              </p>
            )}
            {!editing && (
              <Field label="Existing team" htmlFor="link-team-team">
                <select
                  id="link-team-team"
                  value={teamId}
                  disabled={pending || !canManage}
                  onChange={(event) => chooseTeam(event.target.value)}
                  className={selectClass}
                >
                  <option value="">Choose an existing team</option>
                  {availableTeams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name} (@{team.handle})
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {!editing && canManage && canCreateTeam && (
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onCreateNewTeam();
                }}
                className="inline-flex h-8 items-center gap-1 rounded-md px-1 text-xs font-medium text-primary transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Create new team
              </button>
            )}
            <Field label="Responsibility" htmlFor="link-team-responsibility">
              <input
                id="link-team-responsibility"
                type="text"
                value={responsibility}
                maxLength={96}
                disabled={pending || !canManage}
                placeholder="e.g. Campaign delivery"
                onChange={(event) => {
                  setResponsibility(event.target.value);
                  setError(null);
                }}
                className={inputClass}
              />
            </Field>
            <Field label="Point of contact" htmlFor="link-team-contact">
              <select
                id="link-team-contact"
                value={contactId}
                disabled={pending || !canManage || members.length === 0}
                onChange={(event) => {
                  setContactId(event.target.value);
                  setError(null);
                }}
                className={selectClass}
              >
                <option value="">Select a team member</option>
                {contactOptions.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </Field>
            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold text-foreground">Roles in {target.name}</legend>
              <p className="text-xs leading-relaxed text-fg-3">
                Give a role to each member who takes part and leave the others blank. The point of contact needs a role.
              </p>
              {members.length === 0 ? (
                <p className="text-xs text-fg-3">Choose a team to see its members.</p>
              ) : (
                <div className="space-y-2">
                  {members.map((member) => (
                    <label
                      key={member.id}
                      className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[minmax(120px,1fr)_minmax(0,1.3fr)] sm:gap-3"
                    >
                      <span className="min-w-0 truncate text-sm text-foreground">{member.name}</span>
                      <input
                        type="text"
                        aria-label={`Role for ${member.name}`}
                        value={roleInputs[member.id] ?? ''}
                        maxLength={60}
                        disabled={pending || !canManage}
                        placeholder="Not participating"
                        onChange={(event) => toggleRole(member.id, event.target.value)}
                        className={inputClass}
                      />
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
            {pending && <StatusNote busy>{editing ? 'Saving participation…' : 'Linking team…'}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/35 px-5 py-3">
            {editing && existing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || !canManage}
                onClick={() => {
                  setError(null);
                  setConfirmRemove(true);
                }}
                className="text-destructive hover:text-destructive"
              >
                Remove team from context
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={pending || !canManage || (!editing && !selectedTeam)}>
                {editing ? 'Save changes' : 'Link team'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
