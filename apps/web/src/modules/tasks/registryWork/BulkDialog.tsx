import React, { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskPriority, TaskProject, Team } from '../../../types/achilles';
import { inputClass, labelClass } from './formStyles';
import type { BulkPatch } from './workRules';

export interface BulkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  selectedIds: Set<string>;
  onToggle: (id: string, checked: boolean) => void;
  onApply: (patch: BulkPatch) => string | null;
}

const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high', 'urgent'];

export const BulkDialog: React.FC<BulkDialogProps> = ({
  open,
  onOpenChange,
  candidates,
  projects,
  teams,
  selectedIds,
  onToggle,
  onApply,
}) => {
  const { users } = useAchilles();
  const [assigneeId, setAssigneeId] = useState('__keep__');
  const [priority, setPriority] = useState<TaskPriority | ''>('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setAssigneeId('__keep__');
    setPriority('');
    setError('');
  }, [open]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const patch: BulkPatch = {};
    if (assigneeId === '__none__') patch.assigneeId = null;
    else if (assigneeId !== '__keep__') patch.assigneeId = assigneeId;
    if (priority) patch.priority = priority;
    const problem = onApply(patch);
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Bulk edit"
        description="Select explicit work items and a change; up to 100 items per request."
        className="max-w-xl p-0 overflow-hidden"
      >
        <form onSubmit={submit} className="flex max-h-[80vh] flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
            <p className="text-xs font-medium text-fg-2" aria-live="polite">
              {selectedIds.size} selected
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                <span>Assignee</span>
                <select value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)} className={inputClass}>
                  <option value="__keep__">Keep existing</option>
                  <option value="__none__">Unassigned</option>
                  {users.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Priority</span>
                <select value={priority} onChange={(event) => setPriority(event.target.value as TaskPriority | '')} className={inputClass}>
                  <option value="">Keep existing</option>
                  {PRIORITIES.map((value) => (
                    <option key={value} value={value}>
                      {value[0].toUpperCase() + value.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-muted-foreground">Select work in this view</legend>
              <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-md border border-border p-1">
                {candidates.length === 0 ? (
                  <p className="px-1.5 py-2 text-xs text-fg-3">No editable work in this view.</p>
                ) : (
                  candidates.map((item) => {
                    const project = item.projectId ? projects.find((p) => p.id === item.projectId) : undefined;
                    const team = item.teamId ? teams.find((t) => t.id === item.teamId) : undefined;
                    const checked = selectedIds.has(item.id);
                    return (
                      <div key={item.id} className="flex min-h-9 items-center gap-1 rounded-md px-1.5 text-sm text-foreground hover:bg-hover max-md:min-h-11">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(next) => onToggle(item.id, next)}
                          aria-label={`Bulk select ${item.key ?? item.title}`}
                        />
                        <button
                          type="button"
                          onClick={() => onToggle(item.id, !checked)}
                          className="min-w-0 flex-1 truncate py-1 text-left text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                        >
                          {item.key ? `${item.key} · ` : ''}{item.title}
                        </button>
                        <span className="shrink-0 text-xs text-fg-3">{project?.name ?? 'No project'} · {team?.name ?? 'No team'}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </fieldset>
            {error && (
              <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} className="max-md:h-11">
              Cancel
            </Button>
            <Button type="submit" className="max-md:h-11">
              Apply changes
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
