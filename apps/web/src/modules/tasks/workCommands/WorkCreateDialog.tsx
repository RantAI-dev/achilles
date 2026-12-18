import React, { useMemo, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import { WORK_PRIORITIES, audienceNote, availableProjects, eligibleAssignees, TITLE_MAX, validateTaskDraft } from './workRules';
import type { WorkTaskDraft } from './types';

interface WorkCreateDialogProps {
  open: boolean;
  onClose: () => void;
  /** Returns an error message, or null after a successful write. */
  onSubmit: (draft: WorkTaskDraft) => string | null;
  sourceLabel: string;
  sourceHint?: string;
  initial: WorkTaskDraft;
  disabledReason?: string | null;
}

export const WorkCreateDialog: React.FC<WorkCreateDialogProps> = ({
  open,
  onClose,
  onSubmit,
  sourceLabel,
  sourceHint = 'Only a link is kept. Message text and meeting notes are not copied into the work item.',
  initial,
  disabledReason,
}) => {
  const app = useAchilles();
  const { currentUser, projects, teams, users } = app;
  const viewableProjects = useMemo(
    () => availableProjects(currentUser, projects, teams),
    [currentUser, projects, teams]
  );
  const env = useMemo(
    () => ({ actor: currentUser, projects, teams, users }),
    [currentUser, projects, teams, users]
  );
  const normalizedInitial = (): WorkTaskDraft => {
    const projectId =
      initial.projectId && viewableProjects.some((project) => project.id === initial.projectId)
        ? initial.projectId
        : null;
    const assignees = eligibleAssignees(env, projectId);
    const assigneeId = assignees.some((user) => user.id === initial.assigneeId)
      ? initial.assigneeId
      : assignees.some((user) => user.id === currentUser.id)
        ? currentUser.id
        : assignees[0]?.id ?? currentUser.id;
    return {
      title: initial.title.slice(0, TITLE_MAX),
      projectId,
      assigneeId,
      dueDate: initial.dueDate ?? null,
      priority: WORK_PRIORITIES.includes(initial.priority) ? initial.priority : 'medium',
    };
  };
  const [draft, setDraft] = useState<WorkTaskDraft>(normalizedInitial);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const busyRef = useRef(false);
  const assignees = useMemo(
    () => eligibleAssignees(env, draft.projectId),
    [env, draft.projectId]
  );
  const scope = audienceNote(env, draft.projectId, draft.assigneeId);

  const changeProject = (value: string) => {
    const projectId = value === '' ? null : value;
    setDraft((current) => {
      const nextAssignees = eligibleAssignees(env, projectId);
      const assigneeId = nextAssignees.some((user) => user.id === current.assigneeId)
        ? current.assigneeId
        : nextAssignees.some((user) => user.id === currentUser.id)
          ? currentUser.id
          : nextAssignees[0]?.id ?? currentUser.id;
      return { ...current, projectId, assigneeId };
    });
    setError(null);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current || disabledReason) return;
    const validation = validateTaskDraft(env, draft);
    if (validation) {
      setError(validation);
      return;
    }
    busyRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const message = onSubmit({ ...draft, title: draft.title.trim() });
      if (message) {
        setError(message);
        return;
      }
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !submitting && onClose()}>
      <DialogContent
        title="Create work"
        description="The source keeps its own permissions; linking does not grant access to either side."
      >
        <form className="space-y-3 p-4 max-h-[72vh] overflow-y-auto" onSubmit={submit}>
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">{sourceLabel}</p>
              <p className="text-muted-foreground">{sourceHint}</p>
            </div>
          </div>
          {disabledReason && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
              {disabledReason}
            </p>
          )}
          <label className="block text-xs font-medium text-muted-foreground">
            Title
            <input
              type="text"
              value={draft.title}
              maxLength={TITLE_MAX}
              autoFocus
              placeholder="What needs to happen?"
              onChange={(event) => {
                setDraft((current) => ({ ...current, title: event.target.value }));
                setError(null);
              }}
              className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
            />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-muted-foreground">
              Project
              <select
                value={draft.projectId ?? ''}
                onChange={(event) => changeProject(event.target.value)}
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              >
                <option value="">No project</option>
                {viewableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name} ({project.key})
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Assignee
              <select
                value={draft.assigneeId}
                onChange={(event) => {
                  setDraft((current) => ({ ...current, assigneeId: event.target.value }));
                  setError(null);
                }}
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              >
                {assignees.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Due date
              <input
                type="date"
                value={draft.dueDate ?? ''}
                onChange={(event) => {
                  setDraft((current) => ({
                    ...current,
                    dueDate: event.target.value || null,
                  }));
                  setError(null);
                }}
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              />
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Priority
              <select
                value={draft.priority}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    priority: event.target.value as WorkTaskDraft['priority'],
                  }))
                }
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
              >
                {WORK_PRIORITIES.map((priority) => (
                  <option key={priority} value={priority}>
                    {priority}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Preview scope:</span> {scope}
          </p>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="md" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button
              variant="default"
              size="md"
              type="submit"
              disabled={!draft.title.trim() || submitting || Boolean(disabledReason)}
            >
              {submitting ? 'Creating…' : 'Create work'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
