import React, { useState } from 'react';
import { toast } from 'sonner';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import type { UserGroupResponse, PatchUserGroupRequest } from '../../api/clients/userGroups';
import { formatMutationError, isApiError, type ApiError } from '../../api/errors';
import { useCreateUserGroup, useUpdateUserGroup } from '../../api/queries/useUserGroups';
import { mapFieldErrors } from '../../auth/authErrors';
import { AppearancePicker } from '../../components/appearance/AppearancePicker';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { type Appearance, appearanceChanges } from '../../lib/appearance';
import { GROUP_VISUAL } from '../contacts/scopeVisuals';
import { DIALOG_CLASS, FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';
import { slugifyHandle } from './CreateTeamDialog';

type GroupField = '/handle' | '/name' | '/description';
const FIELDS: readonly GroupField[] = ['/handle', '/name', '/description'];

/** The first server message on a `/memberIds/{i}` path, shown under the member list. */
function memberIdsError(err: ApiError): string | undefined {
  return err.fieldErrors.find((f) => f.field.startsWith('/memberIds'))?.message;
}

interface UserGroupFormDialogProps {
  onOpenChange: (open: boolean) => void;
  /** null creates a group; otherwise edits this one (handle, name, description and icon). */
  editing: UserGroupResponse | null;
  members: readonly AdminUserResponse[];
}

export const UserGroupFormDialog: React.FC<UserGroupFormDialogProps> = ({ onOpenChange, editing, members }) => {
  const createMutation = useCreateUserGroup();
  const updateMutation = useUpdateUserGroup();
  const [name, setName] = useState(editing?.name ?? '');
  const [handle, setHandle] = useState(editing?.handle ?? '');
  const [handleEdited, setHandleEdited] = useState(Boolean(editing));
  const [description, setDescription] = useState(editing?.description ?? '');
  const [look, setLook] = useState<Required<Appearance>>({ icon: editing?.icon ?? null, color: editing?.color ?? null });
  const [pickedIds, setPickedIds] = useState<Set<string>>(new Set());
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<GroupField | 'memberIds', string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = createMutation.isPending || updateMutation.isPending;

  const togglePicked = (id: string) => {
    setPickedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    const resolvedHandle = slugifyHandle(handle) || slugifyHandle(trimmedName);
    setFieldErrors({});
    setFormError(null);
    if (!trimmedName) {
      setFieldErrors({ '/name': 'Enter a name for the group.' });
      return;
    }
    if (!resolvedHandle) {
      setFieldErrors({ '/handle': 'Enter a handle, letters and digits, for @mentions.' });
      return;
    }
    try {
      if (editing) {
        const body: PatchUserGroupRequest = {};
        if (resolvedHandle !== editing.handle) body.handle = resolvedHandle;
        if (trimmedName !== editing.name) body.name = trimmedName;
        if (description.trim() !== editing.description) body.description = description.trim();
        Object.assign(body, appearanceChanges(look, editing));
        if (Object.keys(body).length > 0) {
          await updateMutation.mutateAsync({ id: editing.id, body });
        }
        toast.success('User group updated');
      } else {
        await createMutation.mutateAsync({
          handle: resolvedHandle,
          name: trimmedName,
          description: description.trim(),
          memberIds: [...pickedIds],
          ...appearanceChanges(look),
        });
        toast.success('User group created');
      }
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err)) {
        const mapped = mapFieldErrors(err, FIELDS);
        const memberError = memberIdsError(err);
        if (Object.keys(mapped).length > 0 || memberError) {
          setFieldErrors({ ...mapped, ...(memberError ? { memberIds: memberError } : {}) });
          return;
        }
        if (err.code === 'conflict') {
          setFieldErrors({ '/handle': 'Another group already uses this handle.' });
          return;
        }
      }
      setFormError(formatMutationError(err));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <DialogTitle>{editing ? `Edit @${editing.handle}` : 'New user group'}</DialogTitle>
              <DialogDescription className="mt-0.5">
                A group is a named set of members for @mentions and bulk access. Its handle is separate from team handles.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            <div className="space-y-1.5">
              <label htmlFor="group-name" className={LABEL_CLASS}>
                Name
              </label>
              <div className="flex items-center gap-2">
                <AppearancePicker label="Group icon" auto={GROUP_VISUAL} value={look} onChange={setLook} tileClassName="h-9 w-9" />
                <input
                  id="group-name"
                  type="text"
                  autoFocus
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (!handleEdited) setHandle(slugifyHandle(e.target.value));
                  }}
                  placeholder="e.g., Design Reviewers"
                  aria-invalid={Boolean(fieldErrors['/name'])}
                  className={INPUT_CLASS}
                />
              </div>
              {fieldErrors['/name'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/name']}</p>}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="group-handle" className={LABEL_CLASS}>
                Handle
              </label>
              <div className="flex items-center rounded-md border border-input bg-background px-3 h-9 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
                <span className="text-xs font-mono text-muted-foreground mr-1">@</span>
                <input
                  id="group-handle"
                  type="text"
                  value={handle}
                  onChange={(e) => {
                    setHandleEdited(true);
                    setHandle(slugifyHandle(e.target.value));
                  }}
                  placeholder="design-reviewers"
                  aria-invalid={Boolean(fieldErrors['/handle'])}
                  className="w-full bg-transparent text-sm font-mono text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
              {fieldErrors['/handle'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/handle']}</p>}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="group-description" className={LABEL_CLASS}>
                Description
              </label>
              <input
                id="group-description"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What this group is for"
                aria-invalid={Boolean(fieldErrors['/description'])}
                className={INPUT_CLASS}
              />
              {fieldErrors['/description'] && (
                <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/description']}</p>
              )}
            </div>

            {!editing && (
              <fieldset className="space-y-1.5">
                <legend className={LABEL_CLASS}>Initial members</legend>
                <div className="rounded-md border border-input bg-background max-h-48 overflow-y-auto divide-y divide-border">
                  {members.length === 0 && (
                    <p className="px-3 py-2 text-xs text-muted-foreground">No eligible members to add yet.</p>
                  )}
                  {members.map((m) => (
                    <label key={m.id} className="flex items-center gap-2.5 px-3 py-2 text-sm cursor-pointer hover:bg-muted/40">
                      <Checkbox
                        checked={pickedIds.has(m.id)}
                        onCheckedChange={() => togglePicked(m.id)}
                        aria-label={m.displayName}
                      />
                      <span className="truncate text-foreground">{m.displayName}</span>
                      <span className="ml-auto text-[11px] text-muted-foreground truncate">{m.email}</span>
                    </label>
                  ))}
                </div>
                {fieldErrors.memberIds && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors.memberIds}</p>}
              </fieldset>
            )}

            {formError && (
              <p role="alert" className={FIELD_ERROR_CLASS}>
                {formError}
              </p>
            )}
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={busy || !name.trim()}>
              {editing ? 'Save' : 'Create group'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
