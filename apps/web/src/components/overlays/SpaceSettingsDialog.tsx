import React, { useEffect, useId, useMemo, useState } from 'react';
import { Globe, Lock, Users } from 'lucide-react';
import type { PatchSpaceRequest, SpaceResponse } from '../../api/clients/workspace';
import { formatMutationError, isApiError } from '../../api/errors';
import {
  useUpdateSpace,
  useWorkspaceSpace,
} from '../../api/queries/useWorkspaceSpaces';
import { useAchilles } from '../../store/AchillesContext';
import type { SpaceAccessLevel, SpaceVisibility, WorkspaceSpace } from '../../types/achilles';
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
import { SpaceDeleteSection } from './SpaceDeleteSection';
import { SpaceMembersList } from './SpaceMembersList';

interface SpaceSettingsDialogProps {
  spaceId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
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

/** Where a refused save shows: the field its pointer names, or the dialog's top line. */
type SettingsField = 'name' | 'description' | 'icon' | 'visibility' | 'defaultAccess' | 'team';

function fieldForPointer(pointer: string): SettingsField | null {
  const head = pointer.split('/')[1];
  if (
    head === 'name' ||
    head === 'description' ||
    head === 'icon' ||
    head === 'visibility' ||
    head === 'defaultAccess'
  ) {
    return head;
  }
  if (head === 'teamId') return 'team';
  return null;
}

/** Who gains or loses access when this choice is saved, as the server applies it; null when nobody does. */
function accessChangeText(base: SpaceResponse, visibility: SpaceVisibility, teamId: string): string | null {
  if (visibility === base.visibility) {
    return visibility === 'team' && base.teamId && teamId && teamId !== base.teamId
      ? 'Members of the new team get access, and its lead can manage this Space. People who are only in the old team lose access, its lead too.'
      : null;
  }
  if (visibility === 'private') {
    return 'Only people with a member row below will see this Space. Everyone else loses access.';
  }
  const viewers =
    visibility === 'company'
      ? 'Everyone in the organization will see this Space.'
      : 'Only the team, its lead, and organization owners and admins will see this Space.';
  if (base.visibility === 'private') {
    const managers = visibility === 'team' ? 'the team lead, organization owners and admins' : 'organization owners and admins';
    return `${viewers} Saving removes every member listed below, managers too: only ${managers} can manage it then.`;
  }
  return visibility === 'team'
    ? `${viewers} Everyone else loses access, except the managers listed below.`
    : `${viewers} The team lead can no longer manage it: only organization owners and admins and the managers listed below can.`;
}

export const SpaceSettingsDialog: React.FC<SpaceSettingsDialogProps> = ({
  spaceId,
  open,
  onOpenChange,
}) => {
  const { currentUser, teams } = useAchilles();
  const updateSpace = useUpdateSpace();
  // The delete runs in the section below; while it is in flight the dialog must neither
  // close (its refusal would be lost) nor save over it.
  const [deleting, setDeleting] = useState(false);
  const pending = updateSpace.isPending || deleting;

  const spaceQuery = useWorkspaceSpace(spaceId, { enabled: open && Boolean(spaceId) });
  const space = spaceQuery.data ?? null;

  const formId = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<WorkspaceSpace['icon']>('layers');
  const [visibility, setVisibility] = useState<SpaceVisibility>('company');
  const [defaultAccess, setDefaultAccess] = useState<SpaceAccessLevel>('edit');
  const [teamId, setTeamId] = useState<string>('');
  const [topError, setTopError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SettingsField, string>>>({});

  // `base` is the Space the form was filled from. Save sends what differs from it, so a change
  // somebody else made meanwhile is not sent back to its old value.
  const [base, setBase] = useState<SpaceResponse | null>(null);
  const patch = useMemo<PatchSpaceRequest>(() => {
    if (!base) return {};
    const changed: PatchSpaceRequest = {};
    if (name.trim() !== base.name) changed.name = name.trim();
    if (description.trim() !== base.description) changed.description = description.trim();
    if (icon !== base.icon) changed.icon = icon;
    if (defaultAccess !== base.defaultAccess) changed.defaultAccess = defaultAccess;
    if (visibility !== base.visibility) changed.visibility = visibility;
    const nextTeamId = visibility === 'team' ? teamId || null : null;
    if (nextTeamId !== (base.teamId ?? null)) changed.teamId = nextTeamId;
    return changed;
  }, [base, name, description, icon, defaultAccess, visibility, teamId]);
  const edited = Object.keys(patch).length > 0;

  // Fill the form when the dialog opens on a Space; a newer read fills it again only while
  // nothing was edited.
  useEffect(() => {
    if (!open) {
      setBase(null);
      return;
    }
    if (!space || space === base) return;
    if (base?.id === space.id && (edited || base.updatedAt === space.updatedAt)) return;
    setBase(space);
    setName(space.name);
    setDescription(space.description);
    setIcon(space.icon as WorkspaceSpace['icon']);
    setVisibility(space.visibility as SpaceVisibility);
    setDefaultAccess(space.defaultAccess as SpaceAccessLevel);
    setTeamId(space.teamId ?? '');
    setTopError(null);
    setFieldErrors({});
  }, [open, space, base, edited]);

  // A change that ends the viewer's own management closes the dialog; the Drive then shows
  // what the server still allows. A 404 read means the Space itself is gone from view.
  const canManage = space?.access.canManage ?? false;
  useEffect(() => {
    if (!open) return;
    if (space && !space.access.canManage) onOpenChange(false);
    else if (spaceQuery.isError && isApiError(spaceQuery.error) && spaceQuery.error.status === 404) {
      onOpenChange(false);
    }
  }, [open, space, canManage, spaceQuery.isError, spaceQuery.error, onOpenChange]);

  // The team choice the server allows: owners and admins any team, a team lead only their own;
  // the Space's current team always stays offered. The server still refuses the rest.
  const isAdmin = currentUser.orgRole === 'owner' || currentUser.orgRole === 'admin';
  const teamOptions = useMemo<SelectOption<string>[]>(() => {
    const eligible = teams.filter((t) => isAdmin || t.leadId === currentUser.id);
    const current = space?.teamId ? teams.find((t) => t.id === space.teamId) : undefined;
    const offered = current && !eligible.some((t) => t.id === current.id) ? [...eligible, current] : eligible;
    return offered.map((t) => ({ value: t.id, label: `${t.name} (@${t.handle})` }));
  }, [teams, isAdmin, currentUser.id, space?.teamId]);

  const VisibilityIcon =
    visibility === 'company' ? Globe : visibility === 'private' ? Lock : Users;

  const accessChange = base && accessChangeText(base, visibility, teamId);
  // Team is no choice for someone who has no team to name: the server would refuse it.
  const visibilityOptions = VISIBILITY_OPTIONS.filter(
    (opt) => opt.value !== 'team' || teamOptions.length > 0 || base?.visibility === 'team'
  );

  const clearField = (field: SettingsField) =>
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));

  const fieldErrorText = (field: SettingsField) =>
    fieldErrors[field] ? (
      <p role="alert" className="text-xs text-destructive font-medium">
        {fieldErrors[field]}
      </p>
    ) : null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!space || !name.trim() || pending) return;
    if (!edited) {
      onOpenChange(false);
      return;
    }
    setTopError(null);
    setFieldErrors({});
    try {
      await updateSpace.mutateAsync({ spaceId: space.id, patch });
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err) && err.fieldErrors.length > 0) {
        const next: Partial<Record<SettingsField, string>> = {};
        const unfielded: string[] = [];
        for (const fieldError of err.fieldErrors) {
          const field = fieldForPointer(fieldError.field);
          if (field) next[field] = fieldError.message;
          else unfielded.push(fieldError.message);
        }
        setFieldErrors(next);
        setTopError(unfielded.length > 0 ? unfielded.join(' ') : null);
      } else {
        setTopError(formatMutationError(err));
      }
    }
  };

  const loadFailed =
    spaceQuery.isError &&
    !(isApiError(spaceQuery.error) && spaceQuery.error.status === 404);

  const inputClass =
    'w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 disabled:opacity-50';

  return (
    <Dialog
      open={open && Boolean(spaceId)}
      onOpenChange={(next) => {
        // While a save or the delete runs, closing would lose its refusal; the dialog stays until it answers.
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-md p-0 overflow-hidden max-h-[88vh] flex flex-col"
        showCloseButton={false}
      >
        <div className="flex flex-col min-h-0 max-h-[88vh]">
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
            <DialogClose disabled={pending} />
          </div>

          {spaceQuery.isPending && !space ? (
            <p role="status" className="p-5 text-sm text-muted-foreground">
              Loading Space settings…
            </p>
          ) : loadFailed || !space ? (
            <div className="p-5 space-y-2">
              <p role="alert" className="text-sm text-destructive font-medium">
                {formatMutationError(spaceQuery.error)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void spaceQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : (
            <>
              <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
                <form id={formId} onSubmit={handleSave} className="space-y-4">
                {topError && (
                  <p role="alert" className="text-xs text-destructive font-medium">
                    {topError}
                  </p>
                )}
                <div className="space-y-1.5">
                  <label htmlFor="space-settings-name" className="text-xs font-medium text-foreground block">
                    Space Name
                  </label>
                  <input
                    id="space-settings-name"
                    type="text"
                    required
                    disabled={pending}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      clearField('name');
                    }}
                    placeholder="e.g., Product & Engineering"
                    className={inputClass}
                  />
                  {fieldErrorText('name')}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="space-settings-desc" className="text-xs font-medium text-foreground block">
                    Description
                  </label>
                  <input
                    id="space-settings-desc"
                    type="text"
                    disabled={pending}
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      clearField('description');
                    }}
                    placeholder="What lives in this Space?"
                    className={inputClass}
                  />
                  {fieldErrorText('description')}
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Icon</span>
                  <div className="grid grid-cols-6 gap-2">
                    {SPACE_ICON_OPTIONS.map(({ value, label, Icon }) => {
                      const selected = icon === value;
                      return (
                        <Tooltip key={value} content={label}>
                          <button
                            type="button"
                            disabled={pending}
                            onClick={() => {
                              setIcon(value);
                              clearField('icon');
                            }}
                            aria-label={`Select ${label} icon`}
                            aria-pressed={selected}
                            className={`h-9 rounded-md border flex items-center justify-center transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer disabled:opacity-50 disabled:cursor-default ${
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
                  {fieldErrorText('icon')}
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Visibility</span>
                  <Select
                    value={visibility}
                    disabled={pending}
                    onValueChange={(nextVis) => {
                      setVisibility(nextVis);
                      clearField('visibility');
                      if (nextVis === 'team' && !teamId && teamOptions[0]) {
                        setTeamId(teamOptions[0].value);
                      }
                    }}
                    options={visibilityOptions}
                    aria-label="Space visibility"
                    className="w-full"
                    renderValue={(opt) => (
                      <span className="inline-flex items-center gap-2 truncate">
                        <VisibilityIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="truncate">{opt?.label ?? visibility}</span>
                      </span>
                    )}
                  />
                  {fieldErrorText('visibility')}
                  {accessChange && (
                    <p role="status" className="text-xs text-muted-foreground leading-relaxed">
                      {accessChange}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Default Member Access</span>
                  <Select
                    value={defaultAccess}
                    disabled={pending}
                    onValueChange={(nextAccess) => {
                      setDefaultAccess(nextAccess);
                      clearField('defaultAccess');
                    }}
                    options={DEFAULT_ACCESS_OPTIONS}
                    aria-label="Default member access"
                    className="w-full"
                  />
                  {fieldErrorText('defaultAccess')}
                </div>

                {visibility === 'team' && (
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-foreground block">Owner Team</span>
                    {teamOptions.length > 0 ? (
                      <>
                        <Select
                          value={teamId}
                          disabled={pending}
                          onValueChange={(nextTeam) => {
                            setTeamId(nextTeam);
                            clearField('team');
                          }}
                          options={teamOptions}
                          aria-label="Owner Team"
                          className="w-full"
                        />
                      </>
                    ) : (
                      <p className="rounded-md border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                        The team of this Space is not in your list.
                      </p>
                    )}
                    {fieldErrorText('team')}
                  </div>
                )}

                </form>

                {/* Outside the form: Enter in the people filter must not save the settings. */}
                <SpaceMembersList spaceId={space.id} spaceName={space.name} />
                {space.access.canManage && (
                  <SpaceDeleteSection
                    key={space.id}
                    space={space}
                    onDeleted={() => onOpenChange(false)}
                    onPendingChange={setDeleting}
                    saving={updateSpace.isPending}
                  />
                )}
              </div>

              <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form={formId}
                  variant="default"
                  size="sm"
                  disabled={!name.trim() || pending}
                >
                  Save Changes
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
