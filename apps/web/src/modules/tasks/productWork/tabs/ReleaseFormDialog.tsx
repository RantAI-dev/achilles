import React, { useMemo, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { Release } from '../model/types';
import { productWorkRows, reasonsForTask, hasMembershipReasons } from '../model/membership';
import type { ReleaseVisibility } from '../model/release';
import { useProductWorkStore } from '../store';
import {
  Badge,
  DialogFooter,
  ErrorText,
  SelectField,
  TextField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const ReleaseFormDialog: React.FC<
  TabBase & {
    dialogOpen: boolean;
    onClose: () => void;
    editing?: Release;
    onSaved?: (id: string) => void;
  }
> = ({
  dialogOpen,
  onClose,
  editing,
  onSaved,
  productKey,
  workspace,
  canManage,
  archived,
  viewerId,
  teams,
  items,
  projects,
  users,
  currentUser,
  clock,
  today,
}) => {
  const [name, setName] = useState(editing?.name ?? '');
  const [ownerId, setOwnerId] = useState(editing?.ownerId ?? workspace.meta.ownerId ?? currentUser.id);
  const [plannedDate, setPlannedDate] = useState(editing?.plannedDate ?? today);
  const [notes, setNotes] = useState(editing?.notes ?? '');
  const [itemIds, setItemIds] = useState<string[]>(editing?.itemIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const visibility: ReleaseVisibility = useMemo(() => {
    const visible = new Map(items.map((item) => [item.id, item]));
    return {
      items,
      projects,
      isMember: (itemId) => {
        const task = visible.get(itemId);
        if (!task) return false;
        return hasMembershipReasons(reasonsForTask(workspace, teams, productKey, task));
      },
    };
  }, [items, projects, workspace, teams, productKey]);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const rows = productWorkRows(workspace, teams, productKey, items, projects);
  const eligibleIds = new Set(
    rows
      .filter((row) => {
        if (row.task.issueType === 'epic') return false;
        if (row.archived) return false;
        if (row.task.projectId) {
          const project = projectMap.get(row.task.projectId);
          if (!project || project.status === 'archived') return false;
        }
        return true;
      })
      .map((row) => row.task.id)
  );
  for (const id of editing?.itemIds ?? []) {
    if (items.some((item) => item.id === id)) eligibleIds.add(id);
  }
  const candidates = items.filter((item) => eligibleIds.has(item.id));
  const ownerOptions = users
    .filter((user) => user.orgRole !== 'guest')
    .map((user) => ({ value: user.id, label: user.name }));

  const save = () => {
    setError(null);
    if (!canManage || archived) {
      setError('View only. Ask a product manager to edit releases.');
      return;
    }
    const result = useProductWorkStore.getState().saveRelease(
      viewerId,
      productKey,
      {
        name,
        ownerId,
        plannedDate,
        notes,
        itemIds,
      },
      editing?.id,
      currentUser.id,
      clock,
      visibility
    );
    if (result.error) {
      setError(result.error);
      return;
    }
    onClose();
    if (result.id && onSaved) onSaved(result.id);
  };

  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={editing ? 'Edit release' : 'Plan release'} className="max-w-2xl">
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          <TextField
            label="Version or release name"
            value={name}
            onChange={setName}
            placeholder="Version or release name"
            required
          />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <SelectField label="Release lead" value={ownerId} onChange={setOwnerId} options={ownerOptions} />
            <TextField
              label="Planned date"
              type="date"
              value={plannedDate}
              onChange={setPlannedDate}
              required
            />
          </div>
          <TextField label="Release notes" value={notes} onChange={setNotes} textarea />
          <div className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">Work included</h3>
            <p className="text-[11px] text-muted-foreground">
              Epics are counted from their children and cannot be release items. Linked features follow the selected work.
            </p>
            {candidates.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
                Link work to this product first.
              </p>
            ) : (
              <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border border-border p-1.5">
                {candidates.map((item) => {
                  const project = item.projectId ? projectMap.get(item.projectId) : undefined;
                  const inProduct = hasMembershipReasons(
                    reasonsForTask(workspace, teams, productKey, item)
                  );
                  const done = item.completed || item.status === 'done';
                  return (
                    <label
                      key={item.id}
                      htmlFor={`release-item-${item.id}`}
                      className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-hover/60"
                    >
                      <Checkbox
                        id={`release-item-${item.id}`}
                        checked={itemIds.includes(item.id)}
                        onCheckedChange={() =>
                          setItemIds((current) =>
                            current.includes(item.id)
                              ? current.filter((id) => id !== item.id)
                              : [...current, item.id]
                          )
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {item.key ? `${item.key} · ` : ''}
                          {item.title}
                        </span>
                        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          {project?.name ?? 'No project'} · {done ? 'Done' : item.status}
                          {!inProduct && <Badge tone="orange">Outside product</Badge>}
                          {project?.status === 'archived' && <Badge tone="gray">Archived project</Badge>}
                          <span>{formatDate(item.dueDate)}</span>
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Review checks scope, completion, child work and dependencies before confirming. Confirmed versions lock their snapshot.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={!canManage || archived} onClick={save}>
            {editing ? 'Save release' : 'Create release'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
