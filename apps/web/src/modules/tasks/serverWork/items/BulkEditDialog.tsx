import React, { useEffect, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import { personById, type PersonOption } from './people';
import { projectName, teamName } from './grouping';
import type { WorkItemChanges } from './types';
import { useNameLabel } from '../unknownName';

const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;

interface DraftState {
  priority: '' | (typeof PRIORITIES)[number];
  assigneeId: string;
  teamId: string;
  dueOn: string;
  clearDue: boolean;
  labels: string;
}

const EMPTY_DRAFT: DraftState = {
  priority: '',
  assigneeId: '__keep__',
  teamId: '__keep__',
  dueOn: '',
  clearDue: false,
  labels: '',
};

function parseLabels(raw: string): string[] {
  return raw
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean);
}

function buildChanges(draft: DraftState): WorkItemChanges {
  const changes: WorkItemChanges = {};
  if (draft.priority) changes.priority = draft.priority;
  if (draft.assigneeId === '__none__') changes.assigneeId = null;
  else if (draft.assigneeId !== '__keep__') changes.assigneeId = draft.assigneeId;
  if (draft.teamId === '__none__') changes.teamId = null;
  else if (draft.teamId !== '__keep__') changes.teamId = draft.teamId;
  if (draft.clearDue) changes.dueOn = null;
  else if (draft.dueOn) changes.dueOn = draft.dueOn;
  if (draft.labels.trim()) changes.labels = parseLabels(draft.labels);
  return changes;
}

export interface BulkEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  selectedIds: ReadonlySet<string>;
  onToggle: (id: string, checked: boolean) => void;
  /** Returns a user-facing error and keeps the draft open, or null after a successful save. */
  onApply: (changes: WorkItemChanges) => Promise<string | null>;
}

export const BulkEditDialog: React.FC<BulkEditDialogProps> = ({
  open,
  onOpenChange,
  candidates,
  projects,
  teams,
  people,
  selectedIds,
  onToggle,
  onApply,
}) => {
  const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);
  const nameLabel = useNameLabel();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft(EMPTY_DRAFT);
    setError('');
    setPending(false);
  }, [open]);

  const update = <K extends keyof DraftState>(key: K, value: DraftState[K]) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setError('');
  };

  const selectedCandidates = candidates.filter((item) => selectedIds.has(item.id));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (selectedCandidates.length === 0) {
      setError('Select at least one work item in this view.');
      return;
    }
    if (selectedCandidates.length > 100) {
      setError('Bulk edit accepts up to 100 items at a time. Deselect items to continue.');
      return;
    }
    const changes = buildChanges(draft);
    if (Object.keys(changes).length === 0) {
      setError('Choose at least one change to apply.');
      return;
    }
    setError('');
    setPending(true);
    try {
      const failure = await onApply(changes);
      if (failure) {
        setError(failure);
        return;
      }
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Bulk edit"
        description="Change several work items at once. Either all of them change, or none do."
        className="max-w-xl overflow-hidden p-0"
      >
        <form onSubmit={submit} className="flex max-h-[80vh] flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
            <p className="text-xs font-medium text-fg-2" aria-live="polite">
              {selectedCandidates.length} selected
              {selectedCandidates.length > 100 ? ' · limit 100' : ''}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                <span>Priority</span>
                <select
                  value={draft.priority}
                  onChange={(event) => update('priority', event.target.value as DraftState['priority'])}
                  className={inputClass}
                >
                  <option value="">Keep existing</option>
                  {PRIORITIES.map((value) => (
                    <option key={value} value={value}>
                      {value[0]!.toUpperCase() + value.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Assignee</span>
                <select
                  value={draft.assigneeId}
                  onChange={(event) => update('assigneeId', event.target.value)}
                  className={inputClass}
                >
                  <option value="__keep__">Keep existing</option>
                  <option value="__none__">Unassigned</option>
                  {people.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Team</span>
                <select
                  value={draft.teamId}
                  onChange={(event) => update('teamId', event.target.value)}
                  className={inputClass}
                >
                  <option value="__keep__">Keep existing</option>
                  <option value="__none__">No team</option>
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Due date</span>
                <input
                  type="date"
                  value={draft.dueOn}
                  disabled={draft.clearDue}
                  onChange={(event) => update('dueOn', event.target.value)}
                  className={inputClass}
                />
              </label>
            </div>
            <label className="flex min-h-9 items-center gap-2 text-sm text-foreground max-md:min-h-11">
              <Checkbox
                checked={draft.clearDue}
                onCheckedChange={(checked) => {
                  update('clearDue', checked);
                  if (checked) update('dueOn', '');
                }}
                aria-label="Clear due date"
              />
              <span>Clear due date</span>
            </label>
            <label className={labelClass}>
              <span>Labels</span>
              <input
                type="text"
                value={draft.labels}
                onChange={(event) => update('labels', event.target.value)}
                placeholder="Comma-separated; leave empty to keep existing"
                className={inputClass}
              />
            </label>
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-muted-foreground">
                Select work in this view
              </legend>
              <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-md border border-border p-1">
                {candidates.length === 0 ? (
                  <p className="px-1.5 py-2 text-xs text-fg-3">No editable work in this view.</p>
                ) : (
                  candidates.map((item) => {
                    const checked = selectedIds.has(item.id);
                    const person = personById(people, item.assigneeId);
                    return (
                      <div
                        key={item.id}
                        className="flex min-h-9 items-center gap-2 rounded-md px-1.5 text-sm text-foreground hover:bg-hover max-md:min-h-11"
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(next) => onToggle(item.id, next)}
                          aria-label={`Bulk select ${item.key}`}
                        />
                        <button
                          type="button"
                          onClick={() => onToggle(item.id, !checked)}
                          className="min-w-0 flex-1 truncate py-1 text-left text-sm text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          {item.key} · {item.title}
                        </button>
                        <span className="hidden shrink-0 text-xs text-fg-3 sm:inline">
                          {projectName({ projects }, item.projectId)} · {teamName({ teams }, item.teamId)} ·{' '}
                          {nameLabel(item.assigneeId, person?.name)}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </fieldset>
            {error && (
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={pending}
              className="max-md:h-11"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending} className="max-md:h-11">
              {pending ? 'Applying…' : 'Apply changes'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
