import React, { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { Select, type SelectOption } from '../../../../components/ui/select';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import type { Team, UserProfile } from '../../../../types/achilles';
import type { ContextKey, Participation, WorkContext, WorkTeams } from '../contract';
import { contextName, eligibleTeamMembers, InlineAlert } from './WorkTeamBits';

interface LinkTeamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workTeams: WorkTeams;
  directoryTeams: Team[];
  users: UserProfile[];
  mode: 'create' | 'edit';
  /** Fixed or initial context. */
  contextKey?: ContextKey;
  /** Fixed or initial team. */
  teamId?: string;
  /** When present, the team is fixed and the context is picked from these manageable contexts. */
  contextOptions?: WorkContext[];
  /** Existing participation for edit. */
  existing?: Participation;
  /** Offered in create mode to builders who may create teams in People. */
  onCreateNewTeam?: () => void;
}

const SELECT_TEAM = '__choose__';

/**
 * Add or edit a team's local participation in one product/project: responsibility, contact,
 * roles for an eligible subset of the team's members, and confirmed removal of the link.
 */
export const LinkTeamDialog: React.FC<LinkTeamDialogProps> = ({
  open,
  onOpenChange,
  workTeams,
  directoryTeams,
  users,
  mode,
  contextKey,
  teamId,
  contextOptions,
  existing,
  onCreateNewTeam,
}) => {
  const [contextValue, setContextValue] = useState<ContextKey>(existing?.context ?? contextKey ?? contextOptions?.[0]?.key ?? 'project:');
  const [teamValue, setTeamValue] = useState(existing?.teamId ?? teamId ?? SELECT_TEAM);
  const [responsibility, setResponsibility] = useState('');
  const [contactId, setContactId] = useState('');
  const [roleInputs, setRoleInputs] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  usePhoneBack(open, () => onOpenChange(false));
  const teamFixed = mode === 'edit' || Boolean(teamId && contextOptions);
  const contextFixed = mode === 'edit' || Boolean(contextKey);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmRemove(false);
    if (mode === 'edit' && existing) {
      const team = directoryTeams.find((t) => t.id === existing.teamId);
      const members = team ? eligibleTeamMembers(team, users) : [];
      setContextValue(existing.context);
      setTeamValue(existing.teamId);
      setResponsibility(existing.responsibility);
      setContactId(existing.contactId);
      setRoleInputs(
        Object.fromEntries(members.map((member) => [member.id, existing.roles[member.id] ?? '']))
      );
      return;
    }
    const initialContext = contextOptions?.[0]?.key ?? contextKey ?? 'project:';
    setContextValue(initialContext);
    const linked = new Set(
      workTeams.links.filter((link) => link.context === initialContext).map((link) => link.teamId)
    );
    const initialTeamId = teamId ?? directoryTeams.find((t) => !linked.has(t.id))?.id ?? SELECT_TEAM;
    const team = directoryTeams.find((t) => t.id === initialTeamId);
    setTeamValue(initialTeamId);
    setResponsibility('');
    if (team) {
      const members = eligibleTeamMembers(team, users);
      const leadId = members.some((m) => m.id === team.leadId) ? team.leadId : (members[0]?.id ?? '');
      setContactId(leadId);
      setRoleInputs(
        Object.fromEntries(members.map((member) => [member.id, member.id === leadId ? 'Team lead' : '']))
      );
    } else {
      setContactId('');
      setRoleInputs({});
    }
  }, [open, mode, existing?.context, existing?.teamId, teamId, contextKey, contextOptions?.[0]?.key]);

  const linkedTeams = useMemo(
    () => new Set(workTeams.links.filter((link) => link.context === contextValue).map((link) => link.teamId)),
    [workTeams.links, contextValue]
  );
  const availableTeams = useMemo(
    () => directoryTeams.filter((t) => t.id === teamValue || (mode === 'create' && !linkedTeams.has(t.id))),
    [directoryTeams, teamValue, mode, linkedTeams]
  );
  const selectedTeam = directoryTeams.find((t) => t.id === teamValue);
  const members = selectedTeam ? eligibleTeamMembers(selectedTeam, users) : [];
  const context = workTeams.contexts.find((c) => c.key === contextValue);
  const contextNameValue = contextName(workTeams.contexts, contextValue);

  const chooseTeam = (nextId: string) => {
    setTeamValue(nextId);
    setError(null);
    const team = directoryTeams.find((t) => t.id === nextId);
    if (!team) {
      setContactId('');
      setRoleInputs({});
      return;
    }
    const nextMembers = eligibleTeamMembers(team, users);
    const leadId = nextMembers.some((m) => m.id === team.leadId) ? team.leadId : (nextMembers[0]?.id ?? '');
    setContactId(leadId);
    setRoleInputs(Object.fromEntries(nextMembers.map((member) => [member.id, member.id === leadId ? 'Team lead' : ''])));
  };

  const readValue = ():
    | { ok: true; value: { responsibility: string; roles: Record<string, string> } }
    | { ok: false; error: string } => {
    const trimmedResponsibility = responsibility.trim();
    if (trimmedResponsibility.length < 1 || trimmedResponsibility.length > 96) {
      return { ok: false, error: 'Enter a responsibility of 1 to 96 characters.' };
    }
    const roles: Record<string, string> = {};
    for (const member of members) {
      const role = (roleInputs[member.id] ?? '').trim();
      if (!role) continue;
      if (role.length > 60) {
        return { ok: false, error: `Enter a role of 1 to 60 characters for ${member.name}.` };
      }
      roles[member.id] = role;
    }
    if (!contactId || !roles[contactId]) {
      return { ok: false, error: 'Enter a role for the point of contact.' };
    }
    return { ok: true, value: { responsibility: trimmedResponsibility, roles } };
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTeam) {
      setError('Choose an existing team.');
      return;
    }
    if (mode === 'edit' && existing) {
      const checked = readValue();
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      const value: Participation = {
        context: existing.context,
        teamId: existing.teamId,
        responsibility: checked.value.responsibility,
        contactId,
        roles: checked.value.roles,
      };
      const problem = workTeams.saveLink(value, 'edit');
      if (problem) {
        setError(problem);
        return;
      }
      onOpenChange(false);
      return;
    }
    if (!context || !context.canManage || context.archived) {
      setError('Choose an active context you can manage.');
      return;
    }
    if (linkedTeams.has(selectedTeam.id)) {
      setError('This team is already linked to this context.');
      return;
    }
    const checked = readValue();
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    const problem = workTeams.saveLink(
      {
        context: contextValue,
        teamId: selectedTeam.id,
        responsibility: checked.value.responsibility,
        contactId,
        roles: checked.value.roles,
      },
      'create'
    );
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  const remove = () => {
    if (!existing) return;
    const problem = workTeams.removeLink(existing.context, existing.teamId);
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  const contextSelectOptions: SelectOption[] = (contextOptions ?? []).map((c) => ({
    value: c.key,
    label: `${c.key.startsWith('product:') ? 'Product' : 'Project'} · ${c.name}`,
  }));
  const teamOptions: SelectOption[] = [
    ...(teamValue === SELECT_TEAM ? [{ value: SELECT_TEAM, label: 'Choose an existing team' }] : []),
    ...availableTeams.map((t) => ({ value: t.id, label: `${t.name} (@${t.handle})` })),
  ];
  const contactOptions: SelectOption[] = members.map((m) => ({ value: m.id, label: m.name }));
  const title = mode === 'edit' ? 'Edit participation' : contextOptions ? 'Link context' : 'Add team';

  if (open && confirmRemove && existing) {
    const team = directoryTeams.find((t) => t.id === existing.teamId);
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>Remove {team?.name ?? 'team'} from {contextName(workTeams.contexts, existing.context)}?</DialogTitle>
              <DialogDescription className="mt-1">
                This removes the team&apos;s local roles and contact from this context only. The team, its People members, access and
                ACL, assigned work, other links and history stay unchanged.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="space-y-3 px-5 py-4">
            {error && <InlineAlert>{error}</InlineAlert>}
            <p className="text-xs leading-relaxed text-fg-3">
              Work owned by {team?.name ?? 'this team'} in {contextName(workTeams.contexts, existing.context)} remains and will appear
              under Other teams with work here.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
              Keep team
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={remove}>
              Remove team
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col" showCloseButton={false}>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription className="mt-1">
                {selectedTeam ? (
                  <>
                    <span className="font-medium text-foreground">{selectedTeam.name}</span> · {contextNameValue}
                  </>
                ) : (
                  'Choose a People team and give its participants a local role in this context.'
                )}
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {!contextFixed ? (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Product or project</span>
                <Select
                  value={contextValue}
                  onValueChange={(value) => {
                    setContextValue(value as ContextKey);
                    setError(null);
                  }}
                  options={contextSelectOptions}
                  aria-label="Context"
                  className="w-full"
                />
              </div>
            ) : null}
            {!teamFixed ? (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Existing team</span>
                <Select
                  value={teamValue}
                  onValueChange={chooseTeam}
                  options={teamOptions}
                  aria-label="Existing team"
                  className="w-full"
                />
                {availableTeams.length === 0 && (
                  <p className="text-[11px] text-fg-3">All available teams are already linked to this context.</p>
                )}
                {onCreateNewTeam && (
                  <button
                    type="button"
                    onClick={onCreateNewTeam}
                    className="inline-flex h-8 items-center gap-1 rounded-md px-1 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Create new team
                  </button>
                )}
              </div>
            ) : null}
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-foreground">Responsibility</span>
              <input
                type="text"
                value={responsibility}
                onChange={(e) => {
                  setResponsibility(e.target.value);
                  setError(null);
                }}
                placeholder="e.g. Campaign delivery"
                maxLength={96}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </label>
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">Point of contact</span>
              <Select
                value={contactId}
                onValueChange={(next) => {
                  setContactId(next);
                  setError(null);
                }}
                options={contactOptions}
                placeholder="Select a team member"
                aria-label="Point of contact"
                className="w-full"
                renderValue={() => {
                  const person = members.find((m) => m.id === contactId);
                  return person ? (
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <PersonAvatar userId={person.id} name={person.name} size="xs" />
                      <span className="truncate">{person.name}</span>
                    </span>
                  ) : (
                    'Select a team member'
                  );
                }}
              />
            </div>
            <div className="space-y-2">
              <div>
                <p className="text-sm font-semibold text-foreground">Roles in {contextNameValue}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-fg-3">
                  Enter a role to include a member. Leave it blank to exclude them. This does not grant access.
                </p>
              </div>
              {members.length === 0 ? (
                <p className="text-xs text-fg-3">Choose a team with active directory members.</p>
              ) : (
                <div className="space-y-2">
                  {members.map((member) => (
                    <label key={member.id} className="grid grid-cols-[minmax(110px,1fr)_minmax(0,1.3fr)] items-center gap-3">
                      <span className="flex min-w-0 items-center gap-2">
                        <PersonAvatar userId={member.id} name={member.name} size="xs" />
                        <span className="truncate text-sm text-foreground">{member.name}</span>
                      </span>
                      <input
                        type="text"
                        aria-label={`Role for ${member.name}`}
                        value={roleInputs[member.id] ?? ''}
                        maxLength={60}
                        placeholder="Not participating"
                        onChange={(e) => {
                          const value = e.target.value;
                          setRoleInputs((prev) => ({ ...prev, [member.id]: value }));
                          setError(null);
                        }}
                        className="h-9 min-w-0 rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
            {error && <InlineAlert>{error}</InlineAlert>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/35 px-5 py-3">
            {mode === 'edit' && existing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setError(null);
                  setConfirmRemove(true);
                }}
                className="text-destructive hover:text-destructive"
              >
                Remove team from context
              </Button>
            ) : (
              <span className="text-[11px] text-fg-3">Directory membership and access stay in People.</span>
            )}
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!selectedTeam || !context}>
                {mode === 'edit' ? 'Save changes' : 'Link team'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
