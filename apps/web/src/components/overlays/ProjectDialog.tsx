import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Check, FolderKanban, Globe, Lock, RotateCcw, Users } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useWorkFocusSetter } from '../../modules/tasks/useWorkFocus';
import type { ProjectVisibility } from '../../types/achilles';
import { canManageProject, isOrgAdmin, isTeamLead } from '../../lib/permissions';
import { useWorkspaceSpaces } from '../../api/queries/useWorkspaceSpaces';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Select, type SelectOption } from '../ui/select';
import { UserAvatar } from '../ui/UserAvatar';

const COLOR_SWATCHES = [
  { hex: '#4C8DFF', label: 'Blue' },
  { hex: '#4FC46A', label: 'Green' },
  { hex: '#FF8A4C', label: 'Orange' },
  { hex: '#2FBF9E', label: 'Mint' },
  { hex: '#F2589B', label: 'Pink' },
  { hex: '#8B6CFF', label: 'Violet' },
  { hex: '#F4B93A', label: 'Yellow' },
  { hex: '#36B3E6', label: 'Sky' },
] as const;

function suggestKeyFromName(name: string): string {
  const words = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'PRJ';
  if (words.length === 1) return words[0].slice(0, 3);
  return words
    .map((w) => w[0])
    .join('')
    .slice(0, 4);
}

export const ProjectDialog: React.FC = () => {
  const {
    projectDialogState,
    closeProjectDialog,
    projects,
    teams,
    users,
    currentUser,
    createProject,
    updateProject,
    activeProjectScope,
  } = useAchilles();
  const { setProjectScope } = useWorkFocusSetter();
  const { canAccess } = useAccess();

  const { open, mode, projectId } = projectDialogState;
  const editingProject = useMemo(
    () => (mode === 'edit' && projectId ? projects.find((p) => p.id === projectId) : undefined),
    [mode, projectId, projects]
  );

  const isAdmin = isOrgAdmin(currentUser);
  const eligibleTeams = useMemo(
    () => (isAdmin ? teams : teams.filter((t) => isTeamLead(currentUser.id, t) || t.memberIds.includes(currentUser.id))),
    [isAdmin, teams, currentUser.id]
  );

  // Default-Space choices come from the server list (only Spaces this person may see),
  // read only while the dialog is open.
  const spacesQuery = useWorkspaceSpaces({ enabled: open });
  const viewableSpaces = useMemo(() => spacesQuery.data ?? [], [spacesQuery.data]);

  const [name, setName] = useState('');
  const [keyCode, setKeyCode] = useState('');
  const [keyEditedManually, setKeyEditedManually] = useState(false);
  const [color, setColor] = useState<string>(COLOR_SWATCHES[0].hex);
  const [visibility, setVisibility] = useState<ProjectVisibility>('company');
  const [ownerTeamId, setOwnerTeamId] = useState<string>('');
  const [memberIds, setMemberIds] = useState<string[]>([currentUser.id]);
  const [defaultSpaceId, setDefaultSpaceId] = useState<string>('__none__');
  const [description, setDescription] = useState('');

  // Reset only on the closed→open transition: a Spaces load or refetch landing while
  // the form is being edited must not wipe the name or the chosen default Space.
  const wasOpenRef = useRef(false);
  const defaultSpaceTouchedRef = useRef(false);
  useEffect(() => {
    const openedNow = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!openedNow) return;
    defaultSpaceTouchedRef.current = false;
    if (mode === 'edit' && editingProject) {
      setName(editingProject.name);
      setKeyCode(editingProject.key);
      setKeyEditedManually(true);
      setColor(editingProject.color || COLOR_SWATCHES[0].hex);
      setVisibility(editingProject.visibility);
      setOwnerTeamId(editingProject.ownerTeamId ?? eligibleTeams[0]?.id ?? '');
      setMemberIds(
        Array.from(new Set([editingProject.leadId, ...editingProject.memberIds]))
      );
      setDefaultSpaceId(editingProject.defaultSpaceId ?? '__none__');
      setDescription(editingProject.description ?? '');
    } else {
      setName('');
      setKeyCode('');
      setKeyEditedManually(false);
      setColor(COLOR_SWATCHES[0].hex);
      setVisibility('company');
      setOwnerTeamId(eligibleTeams[0]?.id ?? '');
      setMemberIds([currentUser.id]);
      setDefaultSpaceId(viewableSpaces[0]?.id ?? '__none__');
      setDescription('');
    }
  }, [open, mode, editingProject, eligibleTeams, viewableSpaces, currentUser.id]);

  // Cold open: the first Space lands after the reset already ran. While the choice is
  // untouched, fill the default from the list when it arrives (never reset fields).
  useEffect(() => {
    if (!open || mode !== 'create' || defaultSpaceTouchedRef.current) return;
    if (defaultSpaceId !== '__none__') return;
    const first = viewableSpaces[0];
    if (first) setDefaultSpaceId(first.id);
  }, [open, mode, viewableSpaces, defaultSpaceId]);

  const canManageEditing = editingProject
    ? canManageProject(currentUser, editingProject, teams)
    : currentUser.orgRole !== 'guest';

  const teamOptions = useMemo<SelectOption<string>[]>(
    () =>
      eligibleTeams.map((t) => ({
        value: t.id,
        label: `${t.name} (@${t.handle})`,
      })),
    [eligibleTeams]
  );

  const spaceOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: '__none__', label: 'None (My Drive)' },
      ...viewableSpaces.map((s) => ({
        value: s.id,
        label: s.name,
      })),
    ],
    [viewableSpaces]
  );

  if (!canAccess('tasks')) return null;

  const toggleMember = (userId: string) => {
    const lockedId = editingProject ? editingProject.leadId : currentUser.id;
    if (userId === lockedId) return;
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const handleNameChange = (val: string) => {
    setName(val);
    if (mode === 'create' && !keyEditedManually) {
      setKeyCode(val.trim() ? suggestKeyFromName(val) : '');
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !canManageEditing) return;
    const cleanKey = (keyCode.trim() || suggestKeyFromName(name)).toUpperCase().slice(0, 5);
    const resolvedSpaceId = defaultSpaceId === '__none__' ? undefined : defaultSpaceId;
    const resolvedTeamId = visibility === 'team' ? ownerTeamId || undefined : undefined;
    const resolvedMembers =
      visibility === 'private'
        ? Array.from(new Set([editingProject?.leadId ?? currentUser.id, ...memberIds]))
        : memberIds;

    if (mode === 'edit' && editingProject) {
      updateProject(editingProject.id, {
        name: name.trim(),
        key: cleanKey,
        color,
        visibility,
        ownerTeamId: resolvedTeamId,
        memberIds: resolvedMembers,
        defaultSpaceId: resolvedSpaceId,
        description: description.trim(),
      });
    } else {
      const created = createProject({
        name: name.trim(),
        key: cleanKey,
        color,
        visibility,
        ownerTeamId: resolvedTeamId,
        memberIds: resolvedMembers,
        defaultSpaceId: resolvedSpaceId,
        description: description.trim(),
      });
      if (created && activeProjectScope === null) {
        setProjectScope(created.id);
      }
    }
    closeProjectDialog();
  };

  const handleToggleArchive = () => {
    if (!editingProject) return;
    const nextStatus = editingProject.status === 'archived' ? 'active' : 'archived';
    updateProject(editingProject.id, { status: nextStatus });
    closeProjectDialog();
  };

  const visibilityHint =
    visibility === 'company'
      ? 'Visible to everyone in the organization.'
      : visibility === 'team'
        ? 'Visible to the selected team, project members, and workspace admins.'
        : 'Only visible to the project lead and selected members.';

  return (
    <Dialog
      open={open && canManageEditing}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeProjectDialog();
      }}
    >
      <DialogContent className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col" showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 max-h-[88vh]">
          <div className="px-5 py-4 border-b border-border flex items-start gap-3 shrink-0">
            <div
              className="h-9 w-9 rounded-lg border border-border bg-muted/60 flex items-center justify-center shrink-0"
              style={{ borderColor: `${color}40`, backgroundColor: `${color}14` }}
            >
              <FolderKanban className="h-4 w-4" style={{ color }} />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle>{mode === 'edit' ? 'Edit Project' : 'New Project'}</DialogTitle>
              <DialogDescription className="mt-0.5">
                Group related files, tasks, and Copilot conversations under a shared focus.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="grid grid-cols-[1fr_112px] gap-3">
              <div className="space-y-1.5">
                <label htmlFor="project-dialog-name" className="text-xs font-medium text-foreground block">
                  Name
                </label>
                <input
                  id="project-dialog-name"
                  type="text"
                  autoFocus
                  required
                  value={name}
                  onChange={(e) => handleNameChange(e.target.value)}
                  placeholder="e.g., Q4 Launch"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="project-dialog-key" className="text-xs font-medium text-foreground block">
                  Key
                </label>
                <input
                  id="project-dialog-key"
                  type="text"
                  maxLength={5}
                  value={keyCode}
                  onChange={(e) => {
                    setKeyEditedManually(true);
                    setKeyCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
                  }}
                  placeholder="Q4L"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm font-mono uppercase text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Color</span>
              <div className="flex items-center gap-2">
                {COLOR_SWATCHES.map((swatch) => {
                  const selected = color.toLowerCase() === swatch.hex.toLowerCase();
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      onClick={() => setColor(swatch.hex)}
                      aria-label={swatch.label}
                      className={`h-7 w-7 rounded-full flex items-center justify-center transition-[transform,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer ${
                        selected
                          ? 'ring-2 ring-offset-2 ring-offset-background ring-foreground/60 scale-105'
                          : 'hover:scale-105'
                      }`}
                      style={{ backgroundColor: swatch.hex }}
                    >
                      {selected && <Check className="h-3.5 w-3.5 text-white" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Visibility</span>
              <SegmentedControl<ProjectVisibility>
                size="sm"
                value={visibility}
                onValueChange={(nextVis) => {
                  setVisibility(nextVis);
                  if (nextVis === 'team' && !ownerTeamId && eligibleTeams.length > 0) {
                    setOwnerTeamId(eligibleTeams[0].id);
                  }
                }}
                ariaLabel="Project visibility"
                className="w-full"
                options={[
                  { value: 'company', label: 'Company', icon: <Globe className="h-3.5 w-3.5" /> },
                  { value: 'team', label: 'Team', icon: <Users className="h-3.5 w-3.5" /> },
                  { value: 'private', label: 'Private', icon: <Lock className="h-3.5 w-3.5" /> },
                ]}
              />
              <p className="text-[11px] text-muted-foreground">{visibilityHint}</p>
            </div>

            {visibility === 'team' && teamOptions.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Team</span>
                <Select
                  value={ownerTeamId}
                  onValueChange={setOwnerTeamId}
                  options={teamOptions}
                  aria-label="Project team"
                  className="w-full"
                />
              </div>
            )}

            {visibility === 'private' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    Members ({memberIds.length})
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    Lead always retains access
                  </span>
                </div>
                <div className="rounded-lg border border-border divide-y divide-border max-h-36 overflow-y-auto">
                  {users.map((u) => {
                    const lockedId = editingProject ? editingProject.leadId : currentUser.id;
                    const isLead = u.id === lockedId;
                    const selected = isLead || memberIds.includes(u.id);
                    return (
                      <button
                        key={u.id}
                        type="button"
                        disabled={isLead}
                        onClick={() => toggleMember(u.id)}
                        className={`w-full px-3 py-2 flex items-center justify-between gap-2.5 text-left transition-colors duration-150 ${
                          isLead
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
                              {u.name} {isLead ? '(Lead)' : ''}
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
                          } ${isLead ? 'opacity-80' : ''}`}
                        >
                          {selected && <Check className="h-3 w-3" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Default Space</span>
              <Select
                value={defaultSpaceId}
                onValueChange={(value) => {
                  defaultSpaceTouchedRef.current = true;
                  setDefaultSpaceId(value);
                }}
                options={spaceOptions}
                aria-label="Default Space"
                className="w-full"
              />
              <p className="text-[11px] text-muted-foreground">
                New files created while scoped to this project default to this Space.
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="project-dialog-desc" className="text-xs font-medium text-foreground block">
                Description
              </label>
              <textarea
                id="project-dialog-desc"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Brief overview of goals, deliverables, and context..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 resize-y min-h-[76px]"
              />
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-between gap-2 shrink-0">
            <div>
              {mode === 'edit' && editingProject && canManageEditing && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleToggleArchive}
                  className={
                    editingProject.status === 'archived'
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:text-destructive hover:bg-destructive/10'
                  }
                >
                  {editingProject.status === 'archived' ? (
                    <>
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Restore</span>
                    </>
                  ) : (
                    <>
                      <Archive className="h-3.5 w-3.5" />
                      <span>Archive</span>
                    </>
                  )}
                </Button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={closeProjectDialog}
              >
                Cancel
              </Button>
              <Button type="submit" variant="default" size="sm" disabled={!name.trim()}>
                {mode === 'edit' ? 'Save Changes' : 'Create Project'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
