import { useMemo, useState } from 'react';
import { ChevronRight, FolderPlus, Pencil, Plus, Trash2 } from 'lucide-react';
import type { DepartmentResponse } from '../../api/clients/departments';
import { useAdminUsers } from '../../api/queries/useAdminUsers';
import { useDepartments } from '../../api/queries/useDepartments';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { DepartmentFormDialog } from './DepartmentFormDialog';
import { DeleteDepartmentDialog } from './DeleteDepartmentDialog';
import { buildDepartmentRows, type DepartmentRow } from './departmentTree';
import { eligibleMembers } from './memberChoices';

type FormState =
  | { kind: 'create'; parentId: string | null }
  | { kind: 'edit'; department: DepartmentResponse };

export function DepartmentsTab() {
  const departmentsQuery = useDepartments();
  const usersQuery = useAdminUsers();
  const [form, setForm] = useState<FormState | null>(null);
  const [deleting, setDeleting] = useState<DepartmentRow | null>(null);

  const departments = departmentsQuery.data ?? [];
  const rows = useMemo(() => buildDepartmentRows(departments), [departments]);
  const members = useMemo(() => eligibleMembers(usersQuery.data ?? []), [usersQuery.data]);
  const headNames = useMemo(
    () => new Map((usersQuery.data ?? []).map((u) => [u.id, u.displayName])),
    [usersQuery.data]
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Build the department tree, name each department&apos;s head, and move departments under others.
        </p>
        <Button type="button" variant="default" size="sm" onClick={() => setForm({ kind: 'create', parentId: null })}>
          <FolderPlus className="h-4 w-4" />
          <span>New department</span>
        </Button>
      </div>

      {(departmentsQuery.isError || usersQuery.isError) && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/[0.06] px-4 py-3 flex items-center justify-between gap-3"
        >
          <span className="text-xs text-destructive font-medium">
            {formatMutationError(departmentsQuery.error ?? usersQuery.error)}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void departmentsQuery.refetch();
              void usersQuery.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Department tree</h2>
            <p className="text-xs text-muted-foreground">Members count direct members; the tree column adds every sub-department.</p>
          </div>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
            {departments.length} {departments.length === 1 ? 'department' : 'departments'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm min-w-[640px]">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                <th className="py-2.5 px-4">Department</th>
                <th className="py-2.5 px-3">Head</th>
                <th className="py-2.5 px-3 text-right">Members</th>
                <th className="py-2.5 px-3 text-right">In tree</th>
                <th className="py-2.5 px-4 text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {departmentsQuery.isPending ? (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    Loading departments...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    No departments yet. Start with a top-level one.
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const { department } = row;
                  const headName = department.headId ? headNames.get(department.headId) : undefined;
                  return (
                    <tr key={department.id} className="hover:bg-muted/30 transition-colors duration-150">
                      <td className="py-3 px-4">
                        <div
                          className="flex items-center gap-1.5 min-w-0"
                          style={{ paddingLeft: `${(row.depth - 1) * 20}px` }}
                        >
                          {row.childCount > 0 ? (
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" aria-hidden />
                          ) : (
                            <span className="inline-block w-3.5 shrink-0" aria-hidden />
                          )}
                          <span className="font-semibold text-foreground truncate">{department.name}</span>
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs text-muted-foreground">
                        {headName ?? 'No head'}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs">{department.memberCount}</td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-muted-foreground">
                        {row.subtreeMembers}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Add sub-department under ${department.name}`}
                            onClick={() => setForm({ kind: 'create', parentId: department.id })}
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Edit ${department.name}`}
                            onClick={() => setForm({ kind: 'edit', department })}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete ${department.name}`}
                            onClick={() => setDeleting(row)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {form && (
        <DepartmentFormDialog
          key={form.kind === 'edit' ? `edit-${form.department.id}` : `create-${form.parentId ?? 'root'}`}
          onOpenChange={(open) => !open && setForm(null)}
          departments={departments}
          members={members}
          editing={form.kind === 'edit' ? form.department : null}
          initialParentId={form.kind === 'create' ? form.parentId : null}
        />
      )}

      {deleting && <DeleteDepartmentDialog row={deleting} onOpenChange={(open) => !open && setDeleting(null)} />}
    </div>
  );
}
