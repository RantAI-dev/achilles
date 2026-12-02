import React, { useEffect, useMemo, useState } from 'react';
import { Check, Lock, Search, Trash2, Users } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { Team } from '../../types/achilles';
import { canDeleteOrCreateTeam, canManageTeam, canViewSpace } from '../../lib/permissions';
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

interface ManageTeamDialogProps {
  team: Team | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function normalizeHandleInput(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 24);
}

export const ManageTeamDialog: React.FC<ManageTeamDialogProps> = ({
  team,
  open,
  onOpenChange,
}) => {
  const { currentUser, users, spaces, teams, updateTeam, deleteTeam, getUserById } = useAchilles();
  const isOrgAdminUser = canDeleteOrCreateTeam(currentUser);
  const canManage = team ? canManageTeam(currentUser, team) : false;

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [description, setDescription] = useState('');
  const [leadId, setLeadId] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [defaultSpaceId, setDefaultSpaceId] = useState<string>('__none__');
  const [memberSearch, setMemberSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (open && team) {
      setName(team.name);
      setHandle(team.handle);
      setDescription(team.description);
      setLeadId(team.leadId);
      setMemberIds(Array.from(new Set([team.leadId, ...team.memberIds])));
      setDefaultSpaceId(team.defaultSpaceId ?? '__none__');
      setMemberSearch('');
      setConfirmDelete(false);
    }
  }, [open, team]);

  const internalUsers = useMemo(
    () => users.filter((u) => u.orgRole !== 'guest'),
    [users]
  );

  const userOptions = useMemo<SelectOption<string>[]>(
    () =>
      internalUsers.map((u) => ({
        value: u.id,
        label: `${u.name} · ${u.role}`,
      })),
    [internalUsers]
  );

  const spaceOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: '__none__', label: 'None (No default Space)' },
      ...spaces
        .filter((s) => canViewSpace(currentUser, s, teams))
        .map((s) => ({
          value: s.id,
          label: `${s.name} (${s.visibility})`,
        })),
    ],
    [spaces, currentUser, teams]
  );

  const filteredUsers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return internalUsers;
    return internalUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [internalUsers, memberSearch]);

  const handleLeadChange = (nextLeadId: string) => {
    setLeadId(nextLeadId);
    setMemberIds((prev) => Array.from(new Set([nextLeadId, ...prev])));
  };

  const toggleMember = (userId: string) => {
    if (userId === leadId) return;
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!team || !name.trim() || !canManage) return;
    const cleanedHandle = normalizeHandleInput(handle).replace(/-+$/, '') || team.handle;
    updateTeam(team.id, {
      name: name.trim(),
      handle: isOrgAdminUser ? cleanedHandle : team.handle,
      description: description.trim(),
      leadId: isOrgAdminUser ? leadId : team.leadId,
      memberIds: Array.from(new Set([isOrgAdminUser ? leadId : team.leadId, ...memberIds])),
      defaultSpaceId: defaultSpaceId === '__none__' ? null : defaultSpaceId,
    });
    onOpenChange(false);
  };

  const handleConfirmDelete = () => {
    if (!team || !isOrgAdminUser) return;
    deleteTeam(team.id);
    setConfirmDelete(false);
    onOpenChange(false);
  };

  const resolvedLead = leadId ? getUserById(leadId) : undefined;

  return (
    <Dialog open={open && Boolean(team) && canManage} onOpenChange={onOpenChange}>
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
                      ? `Edit members, lead assignment, and default Space for @${team.handle}.`
                      : `Team Lead self-service · Manage members & Space for @${team.handle}.`}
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
                  <label htmlFor="manage-team-name" className="text-xs font-medium text-foreground block">
                    Team Name
                  </label>
                  <input
                    id="manage-team-name"
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g., Product & Design"
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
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
                <label htmlFor="manage-team-desc" className="text-xs font-medium text-foreground block">
                  Description
                </label>
                <input
                  id="manage-team-desc"
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Scope of ownership and responsibilities"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">
                    Linked Default Space
                  </span>
                  <Select
                    value={defaultSpaceId}
                    onValueChange={setDefaultSpaceId}
                    options={spaceOptions}
                    aria-label="Linked Default Space"
                    className="w-full"
                  />
                </div>
              </div>

              {/* Members Multi-Select Checklist */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    Team Members
                  </span>
                  <span className="text-xs font-mono text-muted-foreground tabular-nums">
                    {memberIds.length} / {users.length} selected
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
                      return (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => toggleMember(u.id)}
                          disabled={isLead}
                          className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                            isLead
                              ? 'bg-primary/[0.06] cursor-default'
                              : selected
                                ? 'bg-primary/[0.05] hover:bg-primary/[0.09] active:scale-[0.99] cursor-pointer'
                                : 'hover:bg-muted/50 active:scale-[0.99] cursor-pointer'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <UserAvatar user={u} size="sm" showPresence />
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
                                {u.role} · {u.departmentName}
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

              {/* Danger Zone inline confirmation */}
              {isOrgAdminUser && confirmDelete && (
                <div className="rounded-lg border border-destructive/35 bg-destructive/[0.06] p-3 space-y-2.5">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-destructive">
                      Delete &ldquo;{team.name}&rdquo;?
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Projects and Spaces will remain intact. Team Spaces will become Company-visible.
                    </p>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      Keep Team
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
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
                  Team Lead self-service · Members &amp; Space editable
                </span>
              )}

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="default" size="sm" disabled={!name.trim()}>
                  Save Changes
                </Button>
              </div>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
};
