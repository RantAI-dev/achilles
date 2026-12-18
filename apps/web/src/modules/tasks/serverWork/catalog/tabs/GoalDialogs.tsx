import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { GoalDetail, InitiativeDetail } from '../client';
import { useCatalogApi, useIdempotencyKey } from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  CheckboxRow,
  Field,
  InlineAlert,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export function CreateGoalDialog({
  product,
  projects,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  projects: ReadonlyArray<{ id: string; name: string }>;
  onClose: () => void;
  onSaved: (goal: GoalDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [periodLabel, setPeriodLabel] = useState('');
  const [startsOn, setStartsOn] = useState('');
  const [endsOn, setEndsOn] = useState('');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [status, setStatus] = useState('draft');
  const [keyResults, setKeyResults] = useState<string[]>(['']);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const ownerOptions = useMemo(() => {
    if (activeUsers.some((user) => user.id === ownerId)) return activeUsers;
    const current = users.find((user) => user.id === ownerId);
    return current ? [current, ...activeUsers.filter((user) => user.id !== current.id)] : activeUsers;
  }, [users, activeUsers, ownerId]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!title.trim() || !periodLabel.trim()) {
      setError('Enter a goal title and period.');
      return;
    }
    if (!startsOn || !endsOn) {
      setError('Choose a start and end date.');
      return;
    }
    const results = keyResults.map((value) => value.trim()).filter(Boolean);
    if (status === 'active' && results.length === 0) {
      setError('Active goals need at least one key result.');
      return;
    }
    const body = {
      title: title.trim(),
      description: description.trim(),
      periodLabel: periodLabel.trim(),
      startsOn,
      endsOn,
      ownerId,
      status,
      keyResults: results.map((resultTitle) => ({ title: resultTitle })),
      productIds: [product.id],
      projectIds,
    };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.createGoal(body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onSaved(created);
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'An active goal needs at least one key result.'
          : formatUserFacingError(err, 'The goal could not be created. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="New goal"
        description="Set a period, owner and measurable key results for this product."
        className={dialogContentClass}
      >
        <form aria-label="New goal" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Goal title" htmlFor="goal-title">
              <input id="goal-title" value={title} disabled={pending} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Description" htmlFor="goal-description">
              <textarea id="goal-description" value={description} disabled={pending} onChange={(e) => setDescription(e.target.value)} className={textareaClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Period" htmlFor="goal-period">
                <input id="goal-period" value={periodLabel} disabled={pending} placeholder="e.g. 2026-Q4" onChange={(e) => setPeriodLabel(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Status" htmlFor="goal-status">
                <select id="goal-status" value={status} disabled={pending} onChange={(e) => setStatus(e.target.value)} className={selectClass}>
                  <option value="draft">Draft</option>
                  <option value="active">Active</option>
                </select>
              </Field>
              <Field label="Starts on" htmlFor="goal-starts">
                <input id="goal-starts" type="date" value={startsOn} disabled={pending} onChange={(e) => setStartsOn(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Ends on" htmlFor="goal-ends">
                <input id="goal-ends" type="date" value={endsOn} disabled={pending} onChange={(e) => setEndsOn(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Owner" htmlFor="goal-owner">
                <select id="goal-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
            </div>
            <fieldset className="space-y-2 rounded-md border border-border p-2">
              <legend className="px-1 text-xs font-medium text-fg-2">Key results</legend>
              {keyResults.map((value, index) => (
                <div key={index} className="flex items-end gap-2 px-1">
                  <Field label={`Key result ${index + 1}`} htmlFor={`goal-kr-${index}`} className="flex-1">
                    <input
                      id={`goal-kr-${index}`}
                      value={value}
                      disabled={pending}
                      onChange={(e) =>
                        setKeyResults((prev) => prev.map((entry, idx) => (idx === index ? e.target.value : entry)))
                      }
                      className={inputClass}
                    />
                  </Field>
                  {keyResults.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove key result ${index + 1}`}
                      disabled={pending}
                      onClick={() => setKeyResults((prev) => prev.filter((_, idx) => idx !== index))}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              ))}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => setKeyResults((prev) => [...prev, ''])}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add key result
              </Button>
            </fieldset>
            {projects.length > 0 && (
              <fieldset className="space-y-1 rounded-md border border-border p-2">
                <legend className="px-1 text-xs font-medium text-fg-2">Linked projects</legend>
                <div className="max-h-28 overflow-y-auto">
                  {projects.map((project) => (
                    <CheckboxRow
                      key={project.id}
                      id={`goal-project-${project.id}`}
                      checked={projectIds.includes(project.id)}
                      disabled={pending}
                      onChange={(checked) => setProjectIds((prev) => (checked ? [...new Set([...prev, project.id])] : prev.filter((id) => id !== project.id)))}
                    >
                      {project.name}
                    </CheckboxRow>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save goal'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CreateInitiativeDialog({
  product,
  projects,
  goals,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  projects: ReadonlyArray<{ id: string; name: string }>;
  goals: readonly GoalDetail[];
  onClose: () => void;
  onSaved: (initiative: InitiativeDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [status, setStatus] = useState('planned');
  const [goalIds, setGoalIds] = useState<string[]>([]);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const ownerOptions = activeUsers.some((user) => user.id === ownerId)
    ? activeUsers
    : [users.find((user) => user.id === ownerId) ?? currentUser, ...activeUsers];

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!title.trim()) {
      setError('Enter an initiative title.');
      return;
    }
    const body = {
      title: title.trim(),
      description: description.trim(),
      ownerId,
      status,
      goalIds,
      productIds: [product.id],
      projectIds,
    };
    setError(null);
    setPending(true);
    try {
      const created = await catalog.createInitiative(body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onSaved(created);
    } catch (err) {
      setError(formatUserFacingError(err, 'The initiative could not be created. Try again.'));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="New initiative"
        description="Connect goals, products and projects under one owner."
        className={dialogContentClass}
      >
        <form aria-label="New initiative" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Initiative title" htmlFor="initiative-title">
              <input id="initiative-title" value={title} disabled={pending} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Description" htmlFor="initiative-description">
              <textarea id="initiative-description" value={description} disabled={pending} onChange={(e) => setDescription(e.target.value)} className={textareaClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Owner" htmlFor="initiative-owner">
                <select id="initiative-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field label="Status" htmlFor="initiative-status">
                <select id="initiative-status" value={status} disabled={pending} onChange={(e) => setStatus(e.target.value)} className={selectClass}>
                  <option value="planned">Planned</option>
                  <option value="active">Active</option>
                  <option value="completed">Completed</option>
                  <option value="archived">Archived</option>
                </select>
              </Field>
            </div>
            {goals.length > 0 && (
              <fieldset className="space-y-1 rounded-md border border-border p-2">
                <legend className="px-1 text-xs font-medium text-fg-2">Goals</legend>
                <div className="max-h-28 overflow-y-auto">
                  {goals.map((goal) => (
                    <CheckboxRow
                      key={goal.id}
                      id={`initiative-goal-${goal.id}`}
                      checked={goalIds.includes(goal.id)}
                      disabled={pending}
                      onChange={(checked) => setGoalIds((prev) => (checked ? [...new Set([...prev, goal.id])] : prev.filter((id) => id !== goal.id)))}
                    >
                      {goal.title}
                    </CheckboxRow>
                  ))}
                </div>
              </fieldset>
            )}
            {projects.length > 0 && (
              <fieldset className="space-y-1 rounded-md border border-border p-2">
                <legend className="px-1 text-xs font-medium text-fg-2">Projects</legend>
                <div className="max-h-28 overflow-y-auto">
                  {projects.map((project) => (
                    <CheckboxRow
                      key={project.id}
                      id={`initiative-project-${project.id}`}
                      checked={projectIds.includes(project.id)}
                      disabled={pending}
                      onChange={(checked) => setProjectIds((prev) => (checked ? [...new Set([...prev, project.id])] : prev.filter((id) => id !== project.id)))}
                    >
                      {project.name}
                    </CheckboxRow>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save initiative'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
