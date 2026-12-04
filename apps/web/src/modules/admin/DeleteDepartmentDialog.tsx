import React, { useState } from 'react';
import { toast } from 'sonner';
import type { DepartmentResponse } from '../../api/clients/departments';
import { formatMutationError, isApiError } from '../../api/errors';
import { useDeleteDepartment } from '../../api/queries/useDepartments';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { DIALOG_CLASS, FIELD_ERROR_CLASS } from './adminFormStyles';
import type { DepartmentRow } from './departmentTree';

interface DeleteDepartmentDialogProps {
  row: DepartmentRow;
  onOpenChange: (open: boolean) => void;
}

const BLOCKED_BY_CONTENTS =
  'This department still has sub-departments or members, so it cannot be deleted. Move or remove them first.';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Shows what is in the way before the call, and the server's 409 reason if the call still fails. */
export const DeleteDepartmentDialog: React.FC<DeleteDepartmentDialogProps> = ({ row, onOpenChange }) => {
  const deleteMutation = useDeleteDepartment();
  const [error, setError] = useState<string | null>(null);
  const department: DepartmentResponse = row.department;
  const contents = [
    row.childCount > 0 ? plural(row.childCount, 'sub-department', 'sub-departments') : null,
    department.memberCount > 0 ? plural(department.memberCount, 'member', 'members') : null,
  ].filter(Boolean);

  const handleDelete = async () => {
    setError(null);
    try {
      await deleteMutation.mutateAsync(department.id);
      toast.success('Department deleted');
      onOpenChange(false);
    } catch (err) {
      setError(isApiError(err, 'conflict') ? BLOCKED_BY_CONTENTS : formatMutationError(err));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <DialogTitle>Delete {department.name}?</DialogTitle>
            <DialogDescription className="mt-0.5">
              {contents.length > 0
                ? `It holds ${contents.join(' and ')}. Move them before deleting.`
                : 'This department has no sub-departments or members.'}
            </DialogDescription>
          </div>
          <DialogClose />
        </div>
        <div className="p-5 space-y-3">
          {error && (
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {error}
            </p>
          )}
        </div>
        <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={deleteMutation.isPending} onClick={handleDelete}>
            Delete department
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
