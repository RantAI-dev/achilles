import React, { useEffect, useMemo, useState } from 'react';
import { Check, Globe, Lock, Search, Trash2, Users } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { SpaceAccessLevel, SpaceVisibility, WorkspaceSpace } from '../../types/achilles';
import { canEditInSpace, canManageSpace, canViewSpace, isOrgAdmin } from '../../lib/permissions';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { Select, type SelectOption } from '../ui/select';
import { SPACE_ICON_OPTIONS, SpaceIcon } from '../ui/SpaceIcon';
import { Tooltip } from '../ui/tooltip';
import { UserAvatar } from '../ui/UserAvatar';

interface SpaceSettingsDialogProps {
  space: WorkspaceSpace | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: (spaceId: string, fallbackSpaceId?: string) => void;
}

const VISIBILITY_OPTIONS: SelectOption<SpaceVisibility>[] = [
  { value: 'company', label: 'Company — Visible to all organization members' },
  { value: 'team', label: 'Team — Linked to a specific Team' },
  { value: 'private', label: 'Private — Restricted / executive or client Space' },
];

const DEFAULT_ACCESS_OPTIONS: SelectOption<SpaceAccessLevel>[] = [
  { value: 'edit', label: 'Edit — Members can create & modify files' },
  { value: 'view', label: 'View Only — Read-only for non-managers' },
];

export const SpaceSettingsDialog: React.FC<SpaceSettingsDialogProps> = ({
  space,
  open,
  onOpenChange,
  onDeleted,
}) => {
  const { currentUser, users, spaces, teams, assets, updateSpace, deleteSpace } = useAchilles();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<WorkspaceSpace['icon']>('layers');
  const [visibility, setVisibility] = useState<SpaceVisibility>('company');
  const [defaultAccess, setDefaultAccess] = useState<SpaceAccessLevel>('edit');
  const [teamId, setTeamId] = useState<string>('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fallbackSpaceId, setFallbackSpaceId] = useState<string>('__my_drive__');

  const isAdmin = isOrgAdmin(currentUser);
  const canManage = space ? canManageSpace(currentUser, space, teams) : false;

  useEffect(() => {
    if (open && space) {
      setName(space.name);
      setDescription(space.description);
      setIcon(space.icon);
      setVisibility(space.visibility);
      setDefaultAccess(space.defaultAccess);
      const firstEligibleTeam = teams.find(
        (t) => isAdmin || t.leadId === currentUser.id || t.id === space.teamId
      );
      setTeamId(space.teamId ?? firstEligibleTeam?.id ?? '');
      setMemberIds(
        Array.from(
          new Set([
            ...space.managerIds,
            ...(space.memberIds ?? []),
          ])
        )
      );
      setMemberSearch('');
      setConfirmDelete(false);
      setFallbackSpaceId('__my_drive__');
    }
  }, [open, space, teams, isAdmin, currentUser.id]);

  const teamOptions = useMemo<SelectOption<string>[]>(() => {
    const eligibleTeams = isAdmin
      ? teams
      : teams.filter((t) => t.leadId === currentUser.id || t.id === space?.teamId);
    return eligibleTeams.map((t) => ({
      value: t.id,
      label: `${t.name} (@${t.handle})`,
    }));
  }, [teams, isAdmin, currentUser.id, space?.teamId]);

  const fallbackOptions = useMemo<SelectOption<string>[]>(() => {
    const others = space
      ? spaces.filter(
          (s) =>
            s.id !== space.id &&
            canViewSpace(currentUser, s, teams) &&
            canEditInSpace(currentUser, s, teams)
        )
      : [];
    return [
      { value: '__my_drive__', label: 'Keep files in My Drive' },
      ...others.map((s) => ({
        value: s.id,
        label: `Move files to ${s.name}`,
      })),
    ];
  }, [spaces, space, currentUser, teams]);

  const filteredUsers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [users, memberSearch]);

  const assetCount = useMemo(
    () => (space ? assets.filter((a) => a.spaceId === space.id).length : 0),
    [assets, space]
  );

  const toggleMember = (userId: string) => {
    if (space?.managerIds.includes(userId)) return;
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const VisibilityIcon =
    visibility === 'company' ? Globe : visibility === 'private' ? Lock : Users;

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!space || !name.trim() || !canManage) return;
    updateSpace(space.id, {
      name: name.trim(),
      description: description.trim(),
      icon,
      visibility,
      defaultAccess,
      teamId: visibility === 'team' ? teamId || null : null,
      memberIds:
        visibility === 'private'
          ? Array.from(new Set([...space.managerIds, ...memberIds]))
          : undefined,
    });
    onOpenChange(false);
  };

  const handleConfirmDelete = () => {
    if (!space || !canManage) return;
    const resolvedFallback =
      fallbackSpaceId === '__my_drive__' ? undefined : fallbackSpaceId;
    deleteSpace(space.id, resolvedFallback);
    setConfirmDelete(false);
    onOpenChange(false);
    onDeleted?.(space.id, resolvedFallback);
  };

  return (
    <Dialog open={open && Boolean(space)} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-md p-0 overflow-hidden max-h-[88vh] flex flex-col"
        showCloseButton={false}
      >
        {space && (
          <form onSubmit={handleSave} className="flex flex-col min-h-0 max-h-[88vh]">
            {/* Header */}
            <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                  <SpaceIcon icon={icon} className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <DialogTitle className="truncate">Space Settings</DialogTitle>
                  <DialogDescription className="mt-0.5 truncate">
                    Configure name, visibility, default member access, and ownership.
                  </DialogDescription>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                  {assetCount} {assetCount === 1 ? 'file' : 'files'}
                </span>
                <DialogClose />
              </div>
            </div>

            {/* Body */}
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
              <div className="space-y-1.5">
                <label htmlFor="space-settings-name" className="text-xs font-medium text-foreground block">
                  Space Name
                </label>
                <input
                  id="space-settings-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Product & Engineering"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="space-settings-desc" className="text-xs font-medium text-foreground block">
                  Description
                </label>
                <input
                  id="space-settings-desc"
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What lives in this Space?"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              {/* Icon Picker */}
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Icon</span>
                <div className="grid grid-cols-6 gap-2">
                  {SPACE_ICON_OPTIONS.map(({ value, label, Icon }) => {
                    const selected = icon === value;
                    return (
                      <Tooltip key={value} content={label}>
                        <button
                          type="button"
                          onClick={() => setIcon(value)}
                          aria-label={`Select ${label} icon`}
                          aria-pressed={selected}
                          className={`h-9 rounded-md border flex items-center justify-center transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                            selected
                              ? 'border-primary bg-primary/10 text-primary'
                              : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                          }`}
                        >
                          <Icon className="h-4 w-4" />
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Visibility</span>
                <Select
                  value={visibility}
                  onValueChange={(nextVis) => {
                    setVisibility(nextVis);
                    if (nextVis === 'team' && !teamId && teamOptions[0]) {
                      setTeamId(teamOptions[0].value);
                    }
                    if (nextVis === 'private' && memberIds.length === 0) {
                      setMemberIds(Array.from(new Set([...space.managerIds, currentUser.id])));
                    }
                  }}
                  options={VISIBILITY_OPTIONS}
                  aria-label="Space visibility"
                  className="w-full"
                  renderValue={(opt) => (
                    <span className="inline-flex items-center gap-2 truncate">
                      <VisibilityIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span className="truncate">{opt?.label ?? visibility}</span>
                    </span>
                  )}
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Default Member Access</span>
                <Select
                  value={defaultAccess}
                  onValueChange={setDefaultAccess}
                  options={DEFAULT_ACCESS_OPTIONS}
                  aria-label="Default member access"
                  className="w-full"
                />
              </div>

              {visibility === 'team' && (
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Owner Team</span>
                  {teamOptions.length > 0 ? (
                    <Select
                      value={teamId}
                      onValueChange={setTeamId}
                      options={teamOptions}
                      aria-label="Owner Team"
                      className="w-full"
                    />
                  ) : (
                    <p className="rounded-md border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                      No Teams available yet. Create a Team in Admin → Teams &amp; Spaces.
                    </p>
                  )}
                </div>
              )}

              {visibility === 'private' && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      Private Space Members ({memberIds.length})
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      Managers locked in
                    </span>
                  </div>

                  <div className="relative">
                    <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={memberSearch}
                      onChange={(e) => setMemberSearch(e.target.value)}
                      placeholder="Filter members..."
                      className="w-full h-8 rounded-md border border-input bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                    />
                  </div>

                  <div className="rounded-lg border border-border divide-y divide-border max-h-40 overflow-y-auto">
                    {filteredUsers.map((u) => {
                      const isManager = space.managerIds.includes(u.id);
                      const selected = isManager || memberIds.includes(u.id);
                      return (
                        <button
                          key={u.id}
                          type="button"
                          disabled={isManager}
                          onClick={() => toggleMember(u.id)}
                          className={`w-full px-3 py-2 flex items-center justify-between gap-2.5 text-left transition-colors duration-150 ${
                            isManager
                              ? 'bg-primary/[0.04] cursor-default'
                              : selected
                                ? 'bg-primary/[0.03] hover:bg-muted/50 cursor-pointer'
                                : 'hover:bg-muted/40 cursor-pointer'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <UserAvatar user={u} size="xs" showPresence />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-medium text-foreground truncate">
                                  {u.name}
                                </span>
                                {isManager && (
                                  <span className="rounded border border-primary/30 bg-primary/10 px-1 py-0.5 text-[10px] font-semibold text-primary shrink-0">
                                    Manager
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-muted-foreground truncate">
                                {u.role}
                              </p>
                            </div>
                          </div>
                          <span
                            aria-hidden="true"
                            className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                              selected
                                ? 'bg-primary border-primary text-primary-foreground'
                                : 'border-input bg-background'
                            } ${isManager ? 'opacity-80' : ''}`}
                          >
                            {selected && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Safe Delete Space inline confirmation */}
              {canManage && confirmDelete && (
                <div className="rounded-lg border border-destructive/35 bg-destructive/[0.06] p-3.5 space-y-3">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-destructive">
                      Delete &ldquo;{space.name}&rdquo;?
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      Your {assetCount} {assetCount === 1 ? 'file' : 'files'} will never be deleted. Choose where to place them:
                    </p>
                  </div>

                  <Select
                    value={fallbackSpaceId}
                    onValueChange={setFallbackSpaceId}
                    options={fallbackOptions}
                    aria-label="Destination for existing files"
                    className="w-full"
                  />

                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      Keep Space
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
              {canManage ? (
                !confirmDelete ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmDelete(true)}
                    className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Space
                  </Button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    Files preserved safely
                  </span>
                )
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  Read-only permissions view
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
                <Button type="submit" variant="default" size="sm" disabled={!name.trim() || !canManage}>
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
