import React, { useEffect, useMemo, useState } from 'react';
import { Check, Globe, Layers, Lock, Users } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { SpaceAccessLevel, SpaceVisibility, WorkspaceSpace } from '../../types/achilles';
import { isOrgAdmin, isTeamLead } from '../../lib/permissions';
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

interface CreateSpaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (space: WorkspaceSpace) => void;
  defaultVisibility?: SpaceVisibility;
  defaultTeamId?: string;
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

export const CreateSpaceDialog: React.FC<CreateSpaceDialogProps> = ({
  open,
  onOpenChange,
  onCreated,
  defaultVisibility = 'team',
  defaultTeamId,
}) => {
  const { currentUser, users, teams, createSpace } = useAchilles();
  const isAdmin = isOrgAdmin(currentUser);

  const eligibleTeams = useMemo(
    () => (isAdmin ? teams : teams.filter((t) => isTeamLead(currentUser.id, t))),
    [isAdmin, teams, currentUser.id]
  );

  const visibilityOptions = useMemo(
    () =>
      eligibleTeams.length > 0
        ? VISIBILITY_OPTIONS
        : VISIBILITY_OPTIONS.filter((opt) => opt.value !== 'team'),
    [eligibleTeams.length]
  );

  const resolvedDefaultVisibility: SpaceVisibility =
    defaultVisibility === 'team' && eligibleTeams.length === 0
      ? 'private'
      : defaultVisibility;

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<SpaceVisibility>(resolvedDefaultVisibility);
  const [defaultAccess, setDefaultAccess] = useState<SpaceAccessLevel>('edit');
  const [teamId, setTeamId] = useState<string>(defaultTeamId ?? eligibleTeams[0]?.id ?? '');
  const [memberIds, setMemberIds] = useState<string[]>([currentUser.id]);

  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setVisibility(resolvedDefaultVisibility);
      setDefaultAccess(resolvedDefaultVisibility === 'company' ? 'view' : 'edit');
      setTeamId(defaultTeamId ?? eligibleTeams[0]?.id ?? '');
      setMemberIds([currentUser.id]);
    }
  }, [open, resolvedDefaultVisibility, defaultTeamId, eligibleTeams, currentUser.id]);

  const teamOptions = useMemo<SelectOption<string>[]>(
    () =>
      eligibleTeams.map((t) => ({
        value: t.id,
        label: `${t.name} (@${t.handle})`,
      })),
    [eligibleTeams]
  );

  const toggleMember = (userId: string) => {
    if (userId === currentUser.id) return;
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const HeaderIcon =
    visibility === 'company' ? Globe : visibility === 'private' ? Lock : Users;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const icon: WorkspaceSpace['icon'] =
      visibility === 'company' ? 'book' : visibility === 'private' ? 'lock' : 'layers';
    const created = createSpace({
      name: name.trim(),
      description: description.trim(),
      visibility,
      defaultAccess,
      managerIds: [currentUser.id],
      memberIds:
        visibility === 'private'
          ? Array.from(new Set([currentUser.id, ...memberIds]))
          : undefined,
      teamId: visibility === 'team' ? teamId || undefined : undefined,
      icon,
    });
    onOpenChange(false);
    onCreated?.(created);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden max-h-[88vh] flex flex-col" showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 max-h-[88vh]">
          <div className="px-5 py-4 border-b border-border flex items-start gap-3 shrink-0">
            <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
              <Layers className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle>Create Space</DialogTitle>
              <DialogDescription className="mt-0.5">
                Organize Docs, Bases, Sheets, and Slides in a flat Workspace container.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="space-y-1.5">
              <label htmlFor="create-space-name" className="text-xs font-medium text-foreground block">
                Space Name
              </label>
              <input
                id="create-space-name"
                type="text"
                autoFocus
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., Design Systems, Client Portal"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="create-space-desc" className="text-xs font-medium text-foreground block">
                Description
              </label>
              <input
                id="create-space-desc"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What lives in this Space?"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Visibility</span>
              <Select
                value={visibility}
                onValueChange={(nextVis) => {
                  setVisibility(nextVis);
                  if (nextVis === 'company') {
                    setDefaultAccess('view');
                  } else if (nextVis === 'private' || nextVis === 'team') {
                    setDefaultAccess('edit');
                  }
                }}
                options={visibilityOptions}
                aria-label="Space visibility"
                className="w-full"
                renderValue={(opt) => (
                  <span className="inline-flex items-center gap-2 truncate">
                    <HeaderIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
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

            {visibility === 'team' && teamOptions.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Owner Team</span>
                <Select
                  value={teamId}
                  onValueChange={setTeamId}
                  options={teamOptions}
                  aria-label="Owner team"
                  className="w-full"
                />
              </div>
            )}

            {visibility === 'private' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    Invited Members ({memberIds.length})
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    Creator is Space Manager
                  </span>
                </div>
                <div className="rounded-lg border border-border divide-y divide-border max-h-36 overflow-y-auto">
                  {users.map((u) => {
                    const isCreator = u.id === currentUser.id;
                    const selected = isCreator || memberIds.includes(u.id);
                    return (
                      <button
                        key={u.id}
                        type="button"
                        disabled={isCreator}
                        onClick={() => toggleMember(u.id)}
                        className={`w-full px-3 py-2 flex items-center justify-between gap-2.5 text-left transition-colors duration-150 ${
                          isCreator
                            ? 'bg-primary/[0.04] cursor-default'
                            : selected
                              ? 'bg-primary/[0.03] hover:bg-muted/50 cursor-pointer'
                              : 'hover:bg-muted/40 cursor-pointer'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <UserAvatar user={u} size="xs" showPresence />
                          <div className="min-w-0">
                            <span className="text-xs font-medium text-foreground truncate block">
                              {u.name} {isCreator ? '(You)' : ''}
                            </span>
                            <span className="text-[11px] text-muted-foreground truncate block">
                              {u.role}
                            </span>
                          </div>
                        </div>
                        <span
                          aria-hidden="true"
                          className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                            selected
                              ? 'bg-primary border-primary text-primary-foreground'
                              : 'border-input bg-background'
                          } ${isCreator ? 'opacity-80' : ''}`}
                        >
                          {selected && <Check className="h-3 w-3" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={!name.trim()}>
              Create Space
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
