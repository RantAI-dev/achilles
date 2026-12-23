import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import type { DepartmentResponse, PatchDepartmentRequest } from '../../api/clients/departments';
import { formatMutationError, isApiError } from '../../api/errors';
import { useCreateDepartment, useUpdateDepartment } from '../../api/queries/useDepartments';
import { mapFieldErrors } from '../../auth/authErrors';
import { AppearancePicker } from '../../components/appearance/AppearancePicker';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { type Appearance, appearanceChanges } from '../../lib/appearance';
import { DEPARTMENT_VISUAL } from '../contacts/scopeVisuals';
import { DIALOG_CLASS, FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';
import { parentChoices } from './departmentTree';

type DepartmentField = '/name' | '/parentId' | '/headId';
const FIELDS: readonly DepartmentField[] = ['/name', '/parentId', '/headId'];
const DUPLICATE_NAME =
  'Another department under this parent already has this name, or the organization has reached its department limit.';

interface DepartmentFormDialogProps {
  onOpenChange: (open: boolean) => void;
  departments: readonly DepartmentResponse[];
  members: readonly AdminUserResponse[];
  /** null creates a department; otherwise renames, moves or changes the head of this one. */
  editing: DepartmentResponse | null;
  /** The parent a new department starts under; null for a top-level department. */
  initialParentId: string | null;
}

/** Create, rename, move and set-head in one form. Sends only the keys that changed when editing. */
export const DepartmentFormDialog: React.FC<DepartmentFormDialogProps> = ({
  onOpenChange,
  departments,
  members,
  editing,
  initialParentId,
}) => {
  const createMutation = useCreateDepartment();
  const updateMutation = useUpdateDepartment();
  const [name, setName] = useState(editing?.name ?? '');
  const [parentId, setParentId] = useState(editing ? (editing.parentId ?? '') : (initialParentId ?? ''));
  const [headId, setHeadId] = useState(editing?.headId ?? '');
  const [look, setLook] = useState<Required<Appearance>>({ icon: editing?.icon ?? null, color: editing?.color ?? null });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<DepartmentField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = createMutation.isPending || updateMutation.isPending;

  const parentOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: 'No parent (top level)' },
      ...parentChoices(departments, editing?.id).map((row) => ({
        value: row.department.id,
        label: `${'  '.repeat(row.depth - 1)}${row.department.name}`,
      })),
    ],
    [departments, editing?.id]
  );

  const headOptions = useMemo<SelectOption[]>(
    () => [{ value: '', label: 'No head' }, ...members.map((m) => ({ value: m.id, label: m.displayName }))],
    [members]
  );

  const handleError = (err: unknown) => {
    const mapped = isApiError(err) ? mapFieldErrors(err, FIELDS) : {};
    if (Object.keys(mapped).length > 0) {
      setFieldErrors(mapped);
    } else if (isApiError(err, 'conflict')) {
      setFieldErrors({ '/name': DUPLICATE_NAME });
    } else {
      setFormError(formatMutationError(err));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setFieldErrors({ '/name': 'Enter a name for the department.' });
      return;
    }
    setFieldErrors({});
    setFormError(null);
    const nextParent = parentId || null;
    const nextHead = headId || null;
    try {
      if (editing) {
        const body: PatchDepartmentRequest = {};
        if (trimmed !== editing.name) body.name = trimmed;
        if (nextParent !== (editing.parentId ?? null)) body.parentId = nextParent;
        if (nextHead !== (editing.headId ?? null)) body.headId = nextHead;
        Object.assign(body, appearanceChanges(look, editing));
        if (Object.keys(body).length > 0) {
          await updateMutation.mutateAsync({ id: editing.id, body });
        }
        toast.success('Department updated');
      } else {
        await createMutation.mutateAsync({ name: trimmed, parentId: nextParent, headId: nextHead, ...appearanceChanges(look) });
        toast.success('Department created');
      }
      onOpenChange(false);
    } catch (err) {
      handleError(err);
    }
  };

  const title = editing ? `Edit ${editing.name}` : initialParentId ? 'New sub-department' : 'New department';

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription className="mt-0.5">
                Rename, move under another department, or choose the head. The head must be an active or invited non-guest member.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            <div className="space-y-1.5">
              <label htmlFor="department-name" className={LABEL_CLASS}>
                Name
              </label>
              <div className="flex items-center gap-2">
                <AppearancePicker label="Department icon" auto={DEPARTMENT_VISUAL} value={look} onChange={setLook} tileClassName="h-9 w-9" />
                <input
                  id="department-name"
                  type="text"
                  autoFocus
                  value={name}
                  maxLength={200}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Engineering, Frontend"
                  aria-invalid={Boolean(fieldErrors['/name'])}
                  className={INPUT_CLASS}
                />
              </div>
              {fieldErrors['/name'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/name']}</p>}
            </div>

            <div className="space-y-1.5">
              <span className={LABEL_CLASS}>Parent department</span>
              <Select
                value={parentId}
                onValueChange={setParentId}
                options={parentOptions}
                aria-label="Parent department"
                className="w-full"
              />
              <p className="text-[11px] text-muted-foreground">
                A department cannot move under itself or under its own sub-departments. The tree is at most 10 levels deep.
              </p>
              {fieldErrors['/parentId'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/parentId']}</p>}
            </div>

            <div className="space-y-1.5">
              <span className={LABEL_CLASS}>Head</span>
              <Select value={headId} onValueChange={setHeadId} options={headOptions} aria-label="Head" className="w-full" />
              {fieldErrors['/headId'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/headId']}</p>}
            </div>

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
              {editing ? 'Save' : 'Create department'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
