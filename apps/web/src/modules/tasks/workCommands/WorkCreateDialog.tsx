import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import { isIsoDate } from '../../../lib/taskDates';
import {
  WORK_PRIORITIES,
  audienceNote,
  creatableProjects,
  eligibleAssignees,
  TITLE_MAX,
  validateTaskDraft,
} from './workRules';
import type {
  WorkAssigneeOption,
  WorkProjectOption,
  WorkTaskDraft,
} from './types';

interface WorkCreateDialogProps {
  open: boolean;
  onClose: () => void;
  /** Returns an error message, or null after a successful write. */
  onSubmit: (draft: WorkTaskDraft) => string | null | Promise<string | null>;
  sourceLabel: string;
  sourceHint?: string;
  initial: WorkTaskDraft;
  disabledReason?: string | null;
  mode?: 'demo' | 'api';
  projects?: readonly WorkProjectOption[];
  people?: readonly WorkAssigneeOption[];
  optionsLoading?: boolean;
  optionsError?: string | null;
  onRetryOptions?: () => void;
}

function validateApiDraft(
  draft: WorkTaskDraft,
  projects: readonly WorkProjectOption[],
  people: readonly WorkAssigneeOption[]
): string | null {
  const title = draft.title.trim();
  if (!title) return 'Add a title for the task.';
  if (title.length > TITLE_MAX) return `Use a title of 1 to ${TITLE_MAX} characters.`;
  if (draft.projectId && !projects.some((project) => project.id === draft.projectId)) {
    return 'Choose an active project you can read, or No project.';
  }
  if (draft.assigneeId && !people.some((person) => person.id === draft.assigneeId)) {
    return 'Choose an active assignee.';
  }
  if (draft.dueDate && !isIsoDate(draft.dueDate)) return 'Choose a valid due date.';
  return null;
}

function apiAudienceNote(
  projects: readonly WorkProjectOption[],
  projectId: string | null,
  assignee: WorkAssigneeOption | undefined,
  actorId: string
): string {
  const assigneePart = !assignee
    ? ' Unassigned.'
    : assignee.id !== actorId
      ? ` Assigned to ${assignee.name}.`
      : '';
  if (!projectId) {
    return assignee
      ? `Personal work · visible to the assignee, reporter and admins.${assigneePart}`
      : `Personal work · visible to the reporter and admins.${assigneePart}`;
  }
  const project = projects.find((row) => row.id === projectId);
  if (!project) return `Project work · project members can see it.${assigneePart}`;
  const visibility =
    project.visibility === 'private'
      ? 'Private project · only the lead and explicit members can see it.'
      : project.visibility === 'team'
        ? 'Team project · lead, members and the owner team can see it.'
        : 'Company project · internal organization members can see it.';
  return `${project.name} · ${visibility}${assigneePart}`;
}

export const WorkCreateDialog: React.FC<WorkCreateDialogProps> = ({
  open,
  onClose,
  onSubmit,
  sourceLabel,
  sourceHint = 'Only a link is kept. Message text and meeting notes are not copied into the work item.',
  initial,
  disabledReason,
  mode = 'demo',
  projects,
  people,
  optionsLoading = false,
  optionsError = null,
  onRetryOptions,
}) => {
  const app = useAchilles();
  const { currentUser, teams, users } = app;
  const demoProjects = useMemo(
    () => creatableProjects(currentUser, app.projects, teams),
    [currentUser, app.projects, teams]
  );
  const projectList = useMemo<WorkProjectOption[]>(
    () =>
      mode === 'api'
        ? [...(projects ?? [])]
        : demoProjects.map((project) => ({
            id: project.id,
            name: project.name,
            key: project.key,
            visibility: project.visibility,
          })),
    [demoProjects, mode, projects]
  );
  const demoEnv = useMemo(
    () => ({ actor: currentUser, projects: app.projects, teams, users }),
    [app.projects, currentUser, teams, users]
  );
  const peopleFor = (projectId: string | null): WorkAssigneeOption[] => {
    if (mode === 'api') return [...(people ?? [])];
    return eligibleAssignees(demoEnv, projectId).map((user) => ({
      id: user.id,
      name: user.name,
    }));
  };
  const normalized = (raw: WorkTaskDraft): WorkTaskDraft => {
    const projectId =
      raw.projectId && projectList.some((project) => project.id === raw.projectId)
        ? raw.projectId
        : null;
    const options = peopleFor(projectId);
    const assigneeId =
      raw.assigneeId === null
        ? null
        : options.some((option) => option.id === raw.assigneeId)
          ? raw.assigneeId
          : options.some((option) => option.id === currentUser.id)
            ? currentUser.id
            : options[0]?.id ?? currentUser.id;
    return {
      title: raw.title.slice(0, TITLE_MAX),
      projectId,
      assigneeId,
      dueDate: raw.dueDate ?? null,
      priority: WORK_PRIORITIES.includes(raw.priority) ? raw.priority : 'medium',
    };
  };
  const [draft, setDraft] = useState<WorkTaskDraft>(() => normalized(initial));
  const hydratedKey = useRef<string | null>(null);
  const optionKey = `${projectList.map((row) => row.id).join(',')}|${(people ?? []).map((row) => row.id).join(',')}`;
  useEffect(() => {
    if (optionsLoading || optionsError) return;
    if (hydratedKey.current === optionKey) return;
    hydratedKey.current = optionKey;
    setDraft(normalized(initial));
  }, [optionKey, optionsLoading, optionsError]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const busyRef = useRef(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const assignees = useMemo(
    () => peopleFor(draft.projectId),
    [draft.projectId, mode, people, demoEnv]
  );
  const scope =
    mode === 'api'
      ? apiAudienceNote(
          projectList,
          draft.projectId,
          assignees.find((person) => person.id === draft.assigneeId),
          currentUser.id
        )
      : audienceNote(demoEnv, draft.projectId, draft.assigneeId);

  const changeProject = (value: string) => {
    const projectId = value === '' ? null : value;
    setDraft((current) => normalized({ ...current, projectId }));
    setError(null);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current || disabledReason || optionsLoading || optionsError) return;
    const trimmed = { ...draft, title: draft.title.trim() };
    const validation =
      mode === 'api'
        ? validateApiDraft(trimmed, projectList, assignees)
        : validateTaskDraft(demoEnv, trimmed);
    if (validation) {
      setError(validation);
      return;
    }
    busyRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const message = await onSubmit(trimmed);
      if (message) setError(message);
    } catch {
      setError('Could not create work. Try again.');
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
        initialFocus={titleInputRef}
      >
        {optionsLoading ? (
          <div className="space-y-3 p-4">
            <p role="status" className="text-xs text-muted-foreground">
              Loading projects and people…
            </p>
            <div className="flex justify-end">
              <Button variant="outline" size="md" onClick={onClose}>
                Cancel
              </Button>
            </div>
          </div>
        ) : optionsError ? (
          <div className="space-y-3 p-4">
            <p role="alert" className="text-xs text-destructive">
              {optionsError}
            </p>
            <div className="flex justify-end gap-2">
              {onRetryOptions && (
                <Button variant="outline" size="md" onClick={onRetryOptions}>
                  Retry
                </Button>
              )}
              <Button variant="outline" size="md" onClick={onClose}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <form className="space-y-3 p-4 max-h-[72vh] overflow-y-auto" onSubmit={(event) => void submit(event)}>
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
                ref={titleInputRef}
                type="text"
                value={draft.title}
                maxLength={TITLE_MAX}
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
                  {projectList.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.key ? `${project.name} (${project.key})` : project.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs font-medium text-muted-foreground">
                Assignee
                <select
                  value={draft.assigneeId ?? ''}
                  onChange={(event) => {
                    setDraft((current) => ({ ...current, assigneeId: event.target.value || null }));
                    setError(null);
                  }}
                  className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
                >
                  <option value="">Unassigned</option>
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
        )}
      </DialogContent>
    </Dialog>
  );
};
