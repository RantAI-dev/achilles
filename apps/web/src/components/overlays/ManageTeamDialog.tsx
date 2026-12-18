import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Lock, Search, Trash2, Users } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import type { PatchTeamRequest } from '../../api/clients/teams';
import { useDirectory } from '../../api/queries/useContacts';
import {
  useAddTeamMember,
  useDeleteTeam,
  useRemoveTeamMember,
  useTeamMembers,
  useUpdateTeam,
} from '../../api/queries/useTeams';
import { useWorkspaceSpaces } from '../../api/queries/useWorkspaceSpaces';
import { formatMutationError } from '../../api/errors';
import { buildTeamPickerCandidates, defaultSpaceSelectOptions, leadSelectOptions, normalizeHandleInput } from '../../modules/admin/teamPickers';
import { useAchilles } from '../../store/AchillesContext';
import type { Team } from '../../types/achilles';
import { canDeleteOrCreateTeam, canManageTeam } from '../../lib/permissions';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { Select, type SelectOption } from '../ui/select';
import { UserAvatar } from '../ui/UserAvatar';
import { RemainingDirectGrantsDialog, type RemainingGrantsTarget } from './RemainingDirectGrantsDialog';
import { checkRemainingGrantsAfterTeamSave, removeMembersStoppingAtFailure } from './teamRemainingGrants';

interface ManageTeamDialogProps {
  team: Team | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ManageTeamDialog: React.FC<ManageTeamDialogProps> = ({
  team,
  open,
  onOpenChange,
}) => {
  const { currentUser, users, setTeamDefaultSpace, getUserById } = useAchilles();
  const { canAccess, route } = useAccess();
  const canWorkspace = canAccess('workspace');
  const canPresence = canAccess('presence');
  const canContacts = canAccess('contacts');
  const isOrgAdminUser = canDeleteOrCreateTeam(currentUser);
  // Only organization owners and admins may change the default Space (the server
  // refuses everyone else with 403); every other viewer sees it read-only.
  const spaceEditable = canWorkspace && isOrgAdminUser;
  const spaceLocked = !isOrgAdminUser;
  const canManage = team ? canManageTeam(currentUser, team) : false;
  const dialogOpen = open && Boolean(team) && canManage;

  const directoryQuery = useDirectory({ enabled: dialogOpen && canContacts });
  const teamMembersQuery = useTeamMembers(team?.id, { enabled: dialogOpen });
  const spacesQuery = useWorkspaceSpaces({ enabled: dialogOpen && canWorkspace });
  const updateTeamMutation = useUpdateTeam();
  const deleteTeamMutation = useDeleteTeam();
  const addMemberMutation = useAddTeamMember();
  const removeMemberMutation = useRemoveTeamMember();

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [description, setDescription] = useState('');
  const [leadId, setLeadId] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  /** The Space picked in this dialog; null while nobody picked, so a save never writes back an old one. */
  const [pickedSpaceId, setPickedSpaceId] = useState<string | null>(null);
  const [memberSearch, setMemberSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [grantsTargets, setGrantsTargets] = useState<RemainingGrantsTarget[] | null>(null);
  const [checkingGrants, setCheckingGrants] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const syncedApiRef = useRef<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (!open || !team) {
      syncedApiRef.current = null;
      // A grants load still running must not open its dialog over the closed team dialog.
      setGrantsTargets(null);
      setCheckingGrants(false);
      return;
    }
    setName(team.name);
    setHandle(team.handle);
    setDescription(team.description);
    setLeadId(team.leadId);
    setMemberIds(Array.from(new Set([team.leadId, ...team.memberIds])));
    setPickedSpaceId(null);
    setMemberSearch('');
    setConfirmDelete(false);
    setGrantsTargets(null);
    setCheckingGrants(false);
    setError(null);
    syncedApiRef.current = null;
  }, [open, team?.id]);

  useEffect(() => {
    if (!open || !team || !teamMembersQuery.data) return;
    if (syncedApiRef.current === team.id) return;
    syncedApiRef.current = team.id;
    setMemberIds(Array.from(new Set([team.leadId, ...teamMembersQuery.data.map((m) => m.userId)])));
  }, [open, team, teamMembersQuery.data]);

  const { leadCandidates, memberCandidates } = useMemo(
    () =>
      buildTeamPickerCandidates(
        directoryQuery.data,
        users,
        teamMembersQuery.data,
        leadId || team?.leadId
      ),
    [directoryQuery.data, users, teamMembersQuery.data, leadId, team?.leadId]
  );

  const userOptions = useMemo(() => leadSelectOptions(leadCandidates), [leadCandidates]);

  const spaceOptions = useMemo<SelectOption<string>[]>(
    () => defaultSpaceSelectOptions(spacesQuery.data, spacesQuery.isError, team?.id, team?.defaultSpaceId),
    [spacesQuery.data, spacesQuery.isError, team?.id, team?.defaultSpaceId]
  );

  const filteredUsers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return memberCandidates;
    return memberCandidates.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [memberCandidates, memberSearch]);

  const membersPending = canContacts && Boolean(team) && teamMembersQuery.isPending;
  const membersError =
    canContacts && teamMembersQuery.isError ? formatMutationError(teamMembersQuery.error) : null;
  // Held during the invisible grants check too: a second Save would repeat the removals.
  const submitting =
    checkingGrants ||
    updateTeamMutation.isPending ||
    deleteTeamMutation.isPending ||
    addMemberMutation.isPending ||
    removeMemberMutation.isPending;

  const handleLeadChange = (nextLeadId: string) => {
    setLeadId(nextLeadId);
    setMemberIds((prev) => Array.from(new Set([nextLeadId, ...prev])));
  };

  const toggleMember = (userId: string) => {
    if (userId === leadId || membersPending) return;
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!team || !name.trim() || !canManage || membersPending || membersError || submitting) return;
    setError(null);

    const effectiveLeadId = isOrgAdminUser ? leadId : team.leadId;
    const nextName = name.trim();
    const cleanedHandle = normalizeHandleInput(handle).replace(/-+$/, '') || team.handle;
    const nextDescription = description.trim();

    try {
      if (isOrgAdminUser) {
        const patch: PatchTeamRequest = {};
        if (nextName !== team.name) patch.name = nextName;
        if (cleanedHandle !== team.handle) patch.handle = cleanedHandle;
        if (nextDescription !== team.description) patch.description = nextDescription;
        if (effectiveLeadId !== team.leadId) patch.leadId = effectiveLeadId;
        if (pickedSpaceId !== null) {
          const nextSpaceId = pickedSpaceId === '__none__' ? null : pickedSpaceId;
          if (nextSpaceId !== (team.defaultSpaceId ?? null)) {
            patch.defaultSpaceId = nextSpaceId;
            if (nextSpaceId === null) patch.autoSpace = false; // server refuses null alone while autoSpace is on
          }
        }
        if (Object.keys(patch).length > 0) {
          await updateTeamMutation.mutateAsync({ teamId: team.id, patch });
        }
      }

      const existingIds = new Set(
        teamMembersQuery.data ? teamMembersQuery.data.map((m) => m.userId) : team.memberIds
      );
      const desiredIds = new Set([effectiveLeadId, ...memberIds]);
      const leadChanged = effectiveLeadId !== team.leadId;

      const toAdd = Array.from(desiredIds).filter(
        (id) => !existingIds.has(id) && !(leadChanged && id === effectiveLeadId)
      );
      const toRemove = Array.from(existingIds).filter((id) => !desiredIds.has(id));

      for (const userId of toAdd) {
        await addMemberMutation.mutateAsync({ teamId: team.id, userId });
      }
      // Stop at the first failed removal, but remember who is already gone: they still
      // get the grants list, shown next to this dialog's error for the one that failed.
      const { removedIds, failureText } = await removeMembersStoppingAtFailure(toRemove, (userId) =>
        removeMemberMutation.mutateAsync({ teamId: team.id, userId }),
      );

      // On the local (demo) door the context is the record; on the API door the PATCH
      // above already saved it and the refreshed team reads follow.
      if (spaceEditable && route('contacts') !== 'api' && pickedSpaceId !== null) {
        setTeamDefaultSpace(team.id, pickedSpaceId === '__none__' ? null : pickedSpaceId);
      }

      // The cleanup dialog checks the team Spaces this caller manages, read again after the
      // removals, so a team Space gained since Save was pressed is included.
      if (removedIds.length > 0) {
        setCheckingGrants(true);
        const check = await checkRemainingGrantsAfterTeamSave({
          teamId: team.id,
          removedUserIds: removedIds,
          readSpaces: async () => {
            const read = await spacesQuery.refetch();
            return read.isError ? undefined : read.data; // a failed read still carries old data
          },
          nameOf: (id) => getUserById(id)?.name,
          failureText,
        });
        if (!openRef.current) return;
        if (check.kind === 'targets') {
          if (failureText) setError(failureText);
          setGrantsTargets(check.targets);
          return;
        }
        setCheckingGrants(false);
        if (check.kind === 'unchecked') return setError(check.message);
      }
      if (failureText) return setError(failureText);

      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  const handleConfirmDelete = async () => {
    if (!team || !isOrgAdminUser || submitting) return;
    setError(null);
    try {
      await deleteTeamMutation.mutateAsync(team.id);
      setConfirmDelete(false);
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  const resolvedLead = leadId
    ? leadCandidates.find((u) => u.id === leadId) ?? getUserById(leadId)
    : undefined;
  const alertMessage = error ?? membersError;

  return (
    <>
    <Dialog open={dialogOpen} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
        showCloseButton={false}
      >
        {team && (
          <form onSubmit={handleSave} className="flex flex-col min-h-0 max-h-[88vh]">
            {/* Header */}
            <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                  <Users className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <DialogTitle className="truncate">Manage Team</DialogTitle>
                  <DialogDescription className="mt-0.5 truncate">
                    {isOrgAdminUser
                      ? spaceEditable
                        ? `Edit members, lead assignment, and default Space for @${team.handle}.`
                        : `Edit members and lead assignment for @${team.handle}.`
                      : spaceEditable
                        ? `Team Lead self-service · Manage members & Space for @${team.handle}.`
                        : `Team Lead self-service · Manage members for @${team.handle}.`}
                  </DialogDescription>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                  {memberIds.length} {memberIds.length === 1 ? 'member' : 'members'}
                </span>
                <DialogClose />
              </div>
            </div>

            {/* Body */}
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-1">
                    <label htmlFor="manage-team-name" className="text-xs font-medium text-foreground block">
                      Team Name
                    </label>
                    {!isOrgAdminUser && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                        <Lock className="h-2.5 w-2.5" />
                        Org Admin
                      </span>
                    )}
                  </div>
                  <input
                    id="manage-team-name"
                    type="text"
                    required
                    value={name}
                    disabled={!isOrgAdminUser}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g., Product & Design"
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 disabled:bg-muted/50 disabled:opacity-75 disabled:cursor-not-allowed"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-1">
                    <label htmlFor="manage-team-handle" className="text-xs font-medium text-foreground block">
                      Team Handle
                    </label>
                    {!isOrgAdminUser && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                        <Lock className="h-2.5 w-2.5" />
                        Org Admin
                      </span>
                    )}
                  </div>
                  <div
                    className={`flex items-center rounded-md border border-input px-3 h-9 ${
                      isOrgAdminUser
                        ? 'bg-background focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10'
                        : 'bg-muted/50 opacity-75'
                    }`}
                  >
                    <span className="text-xs font-mono text-muted-foreground mr-1">@</span>
                    <input
                      id="manage-team-handle"
                      type="text"
                      value={handle}
                      disabled={!isOrgAdminUser}
                      onChange={(e) => setHandle(normalizeHandleInput(e.target.value))}
                      placeholder="product"
                      className="w-full bg-transparent text-sm font-mono text-foreground placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed"
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-1">
                  <label htmlFor="manage-team-desc" className="text-xs font-medium text-foreground block">
                    Description
                  </label>
                  {!isOrgAdminUser && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                      <Lock className="h-2.5 w-2.5" />
                      Org Admin
                    </span>
                  )}
                </div>
                <input
                  id="manage-team-desc"
                  type="text"
                  value={description}
                  disabled={!isOrgAdminUser}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Scope of ownership and responsibilities"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 disabled:bg-muted/50 disabled:opacity-75 disabled:cursor-not-allowed"
                />
              </div>

              <div className={`grid grid-cols-1 ${canWorkspace ? 'sm:grid-cols-2' : ''} gap-3`}>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-medium text-foreground block">Team Lead</span>
                    {!isOrgAdminUser && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                        <Lock className="h-2.5 w-2.5" />
                        Org Admin
                      </span>
                    )}
                  </div>
                  <Select
                    value={leadId}
                    onValueChange={handleLeadChange}
                    options={userOptions}
                    disabled={!isOrgAdminUser}
                    aria-label="Team Lead"
                    className="w-full"
                    renderValue={() =>
                      resolvedLead ? (
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <UserAvatar user={resolvedLead} size="xs" />
                          <span className="truncate">{resolvedLead.name}</span>
                        </span>
                      ) : (
                        'Select lead'
                      )
                    }
                  />
                </div>

                {canWorkspace && (
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-foreground block">
                      Linked Default Space
                    </span>
                    <Select
                      value={pickedSpaceId ?? team.defaultSpaceId ?? '__none__'}
                      onValueChange={setPickedSpaceId}
                      options={spaceOptions}
                      disabled={spaceLocked || !spacesQuery.data}
                      aria-label="Linked Default Space"
                      aria-describedby={spaceLocked ? 'team-space-locked' : undefined}
                      className="w-full"
                    />
                    {spaceLocked && (
                      <p id="team-space-locked" className="text-[11px] text-muted-foreground">
                        Only organization owners and admins can change the default Space.
                      </p>
                    )}
                    {pickedSpaceId === '__none__' && (
                      <p className="text-[11px] text-muted-foreground">Choosing None also turns the automatic Space off.</p>
                    )}
                  </div>
                )}
              </div>

              {/* Members Multi-Select Checklist */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    Team Members
                  </span>
                  <span className="text-xs font-mono text-muted-foreground tabular-nums">
                    {membersPending
                      ? 'Loading members...'
                      : `${memberIds.length} / ${memberCandidates.length} selected`}
                  </span>
                </div>

                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={memberSearch}
                    onChange={(e) => setMemberSearch(e.target.value)}
                    placeholder="Filter organization members..."
                    className="w-full h-8 rounded-md border border-input bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                </div>

                <div className="max-h-44 overflow-y-auto rounded-md border border-border divide-y divide-border">
                  {filteredUsers.length === 0 ? (
                    <p className="py-5 text-center text-xs text-muted-foreground">
                      No members match &ldquo;{memberSearch}&rdquo;.
                    </p>
                  ) : (
                    filteredUsers.map((u) => {
                      const isLead = u.id === leadId;
                      const selected = isLead || memberIds.includes(u.id);
                      const subtitle = [u.role, u.departmentName].filter(Boolean).join(' · ') || u.email;
                      return (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => toggleMember(u.id)}
                          disabled={isLead || membersPending}
                          className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                            isLead
                              ? 'bg-primary/[0.06] cursor-default'
                              : selected
                                ? 'bg-primary/[0.05] hover:bg-primary/[0.09] active:scale-[0.99] cursor-pointer'
                                : 'hover:bg-muted/50 active:scale-[0.99] cursor-pointer'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <UserAvatar user={u} size="sm" showPresence={canPresence} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-sm font-medium text-foreground truncate">
                                  {u.name}
                                </span>
                                {isLead && (
                                  <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary shrink-0">
                                    Lead
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground truncate">
                                {subtitle}
                              </p>
                            </div>
                          </div>

                          <span
                            aria-hidden="true"
                            className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                              selected
                                ? 'bg-primary border-primary text-primary-foreground'
                                : 'border-input bg-background'
                            } ${isLead ? 'opacity-80' : ''}`}
                          >
                            {selected && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {alertMessage && (
                <p role="alert" className="text-xs text-destructive font-medium">
                  {alertMessage}
                </p>
              )}

              {/* Danger Zone inline confirmation */}
              {isOrgAdminUser && confirmDelete && (
                <div className="rounded-lg border border-destructive/35 bg-destructive/[0.06] p-3 space-y-2.5">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-destructive">
                      Delete &ldquo;{team.name}&rdquo;?
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Projects and Spaces remain intact. This team's Spaces become private Spaces: their files stay, and the team lead and existing direct Space managers keep access — you may lose access to them at once. Other team members who only had access through this team lose access. Company Spaces are unchanged. The team's calendar events are deleted and their meetings end. A call in progress continues until it closes.
                    </p>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Keep Team
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={submitting}
                      onClick={handleConfirmDelete}
                    >
                      Confirm Delete
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-between gap-2 shrink-0">
              {isOrgAdminUser ? (
                !confirmDelete ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={submitting}
                    onClick={() => setConfirmDelete(true)}
                    className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Team
                  </Button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    2-step confirmation active
                  </span>
                )
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {spaceEditable
                    ? 'Team Lead self-service · Members & Space editable'
                    : 'Team Lead self-service · Members editable'}
                </span>
              )}

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting}
                  onClick={() => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="default"
                  size="sm"
                  disabled={!name.trim() || membersPending || Boolean(membersError) || submitting}
                >
                  Save Changes
                </Button>
              </div>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
    <RemainingDirectGrantsDialog
      open={grantsTargets !== null}
      targets={grantsTargets ?? []}
      onLoadingChange={setCheckingGrants}
      onOpenChange={(next) => {
        if (!next) {
          setGrantsTargets(null);
          setCheckingGrants(false);
          // A showing error (a removal that failed after others succeeded) keeps this
          // dialog open for the retry; a clean save closes with the grants dialog.
          if (!error) onOpenChange(false);
        }
      }}
    />
    </>
  );
};
