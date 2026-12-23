import React, { useId } from 'react';
import { ArrowUpRight, Check, CheckCircle2, ShieldAlert, X } from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import { personName, personOptions, projectName } from './data';
import type {
  AssignTaskDraft,
  CopilotActor,
  CopilotPreview,
  CopilotRefs,
  CreateTaskDraft,
  MoveTaskDraft,
} from './types';

export type PreviewEditPatch =
  | Partial<CreateTaskDraft>
  | Partial<AssignTaskDraft>
  | Partial<MoveTaskDraft>;

export interface CopilotPreviewCardProps {
  preview: CopilotPreview;
  directory: readonly DirectoryEntryResponse[];
  actor: CopilotActor;
  refs: CopilotRefs;
  onConfirm: (previewId: string) => void;
  onCancel: (previewId: string) => void;
  onEdit: (previewId: string, patch: PreviewEditPatch) => void;
  onOpenResult: (itemId: string) => void;
}

const PRIORITY_ORDER = ['low', 'medium', 'high', 'urgent'] as const;

function priorityLabel(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : 'Medium';
}

function statusBadge(status: CopilotPreview['status']) {
  if (status === 'confirmed') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Done</span>
      </span>
    );
  }
  if (status === 'cancelled') {
    return <span className="shrink-0 text-xs font-medium text-muted-foreground">Canceled</span>;
  }
  if (status === 'stale') {
    return <span className="shrink-0 text-xs font-medium text-amber-700 dark:text-amber-300">Draft stale</span>;
  }
  if (status === 'refused') {
    return <span className="shrink-0 text-xs font-medium text-destructive">Refused</span>;
  }
  return null;
}

function previewTitle(preview: CopilotPreview): { title: string; description: string } {
  if (preview.actionId === 'work.createTask') {
    const title = preview.draft.title.trim() || 'Untitled task';
    return {
      title: 'Create task',
      description: `Create “${title}” as Task.`,
    };
  }
  if (preview.actionId === 'work.assignTask') {
    return {
      title: `Assign ${preview.target.key}`,
      description: `Reassign “${preview.target.title}”.`,
    };
  }
  if (preview.actionId === 'work.moveTask') {
    return {
      title: `Move ${preview.target.key}`,
      description: `Move “${preview.target.title}” to ${preview.destination.projectName}.`,
    };
  }
  return {
    title: `Complete ${preview.target.key}`,
    description: `Mark “${preview.target.title}” as Done.`,
  };
}

function previewFieldList(
  preview: CopilotPreview,
  refs: CopilotRefs,
  actor: CopilotActor,
  directory: readonly DirectoryEntryResponse[],
): Array<{ label: string; value: string }> {
  if (preview.actionId === 'work.createTask') {
    return [
      { label: 'Project', value: preview.destination.projectName },
      { label: 'Assignee', value: preview.destination.assigneeName },
      { label: 'Due', value: preview.draft.dueOn || 'No due date' },
      { label: 'Priority', value: priorityLabel(preview.draft.priority) },
    ];
  }
  if (preview.actionId === 'work.assignTask') {
    return [
      { label: 'Work item', value: `${preview.target.key} · ${preview.target.title}` },
      { label: 'Project', value: preview.target.projectName },
      {
        label: 'Assignee',
        value: `${preview.target.currentAssigneeName} → ${personName(directory, actor, preview.draft.assigneeId)}`,
      },
      { label: 'Version', value: String(preview.target.version) },
    ];
  }
  if (preview.actionId === 'work.moveTask') {
    return [
      { label: 'Work item', value: `${preview.target.key} · ${preview.target.title}` },
      { label: 'Project', value: `${preview.target.projectName} → ${projectName(refs.projects, preview.draft.projectId)}` },
      { label: 'Version', value: String(preview.target.version) },
    ];
  }
  return [
    { label: 'Work item', value: `${preview.target.key} · ${preview.target.title}` },
    { label: 'Status', value: 'Done' },
    { label: 'Version', value: String(preview.target.version) },
  ];
}

function scopeNote(preview: CopilotPreview): string {
  if (preview.actionId === 'work.createTask') return preview.destination.scopeNote;
  if (preview.actionId === 'work.assignTask') {
    return 'Assignment changes who owns and can see this work. The project audience still applies.';
  }
  if (preview.actionId === 'work.moveTask') {
    return preview.draft.projectId
      ? 'This changes the project scope and audience.'
      : 'This makes the item personal work and removes project visibility.';
  }
  return 'Completing work updates project progress, rollups and dependent items.';
}

function fieldSelectClass(): string {
  return `${inputClass} bg-background text-foreground`;
}

export const CopilotPreviewCard: React.FC<CopilotPreviewCardProps> = ({
  preview,
  directory,
  actor,
  refs,
  onConfirm,
  onCancel,
  onEdit,
  onOpenResult,
}) => {
  const uid = useId();
  const open = preview.status === 'open' || preview.status === 'confirming';
  const confirming = preview.status === 'confirming';
  const { title, description } = previewTitle(preview);
  const error = preview.error ?? preview.validationError;
  const activeProjects = refs.projects
    .filter((project) => project.state !== 'archived')
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const people = personOptions(directory, actor);
  const fields = previewFieldList(preview, refs, actor, directory);
  const selectedAssigneeMissing =
    preview.actionId === 'work.createTask'
      ? !people.some((person) => person.id === preview.draft.assigneeId)
      : false;
  const selectedProjectMissing =
    (preview.actionId === 'work.createTask' || preview.actionId === 'work.moveTask') &&
    preview.draft.projectId !== null &&
    !activeProjects.some((project) => project.id === preview.draft.projectId);
  const scopeChanging =
    preview.actionId === 'work.assignTask' ||
    preview.actionId === 'work.moveTask' ||
    (preview.actionId === 'work.createTask' &&
      (preview.draft.projectId !== null || preview.draft.assigneeId !== actor.id));

  return (
    <div className="mt-2.5 space-y-2.5 rounded-xl border border-border bg-background p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">{title}</p>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">{description}</p>
        </div>
        {statusBadge(preview.status)}
      </div>

      {open && preview.actionId === 'work.createTask' && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className={`${labelClass} sm:col-span-2`} htmlFor={`${uid}-title`}>
            <span>Draft title</span>
            <input
              id={`${uid}-title`}
              name="draft-title"
              type="text"
              autoComplete="off"
              aria-label="Draft title"
              value={preview.draft.title}
              maxLength={160}
              disabled={confirming}
              onChange={(event) => onEdit(preview.previewId, { title: event.target.value })}
              className={fieldSelectClass()}
            />
          </label>
          <label className={labelClass} htmlFor={`${uid}-project`}>
            <span>Draft project</span>
            <select
              id={`${uid}-project`}
              aria-label="Draft project"
              value={preview.draft.projectId ?? ''}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { projectId: event.target.value || null })
              }
              className={fieldSelectClass()}
            >
              <option value="">No project</option>
              {selectedProjectMissing && (
                <option value={preview.draft.projectId ?? ''}>Selected project</option>
              )}
              {activeProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name} ({project.key})
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass} htmlFor={`${uid}-assignee`}>
            <span>Draft assignee</span>
            <select
              id={`${uid}-assignee`}
              aria-label="Draft assignee"
              value={preview.draft.assigneeId}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { assigneeId: event.target.value })
              }
              className={fieldSelectClass()}
            >
              {selectedAssigneeMissing && (
                <option value={preview.draft.assigneeId}>Selected person</option>
              )}
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass} htmlFor={`${uid}-due`}>
            <span>Draft due date</span>
            <input
              id={`${uid}-due`}
              name="draft-due"
              type="date"
              autoComplete="off"
              aria-label="Draft due date"
              value={preview.draft.dueOn ?? ''}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { dueOn: event.target.value || null })
              }
              className={fieldSelectClass()}
            />
          </label>
          <label className={labelClass} htmlFor={`${uid}-priority`}>
            <span>Draft priority</span>
            <select
              id={`${uid}-priority`}
              aria-label="Draft priority"
              value={preview.draft.priority}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { priority: event.target.value })
              }
              className={fieldSelectClass()}
            >
              {PRIORITY_ORDER.map((priority) => (
                <option key={priority} value={priority}>
                  {priorityLabel(priority)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {open && preview.actionId === 'work.assignTask' && (
        <div className="space-y-2">
          <label className={labelClass} htmlFor={`${uid}-assignee`}>
            <span>Draft assignee</span>
            <select
              id={`${uid}-assignee`}
              aria-label="Draft assignee"
              value={preview.draft.assigneeId}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { assigneeId: event.target.value })
              }
              className={fieldSelectClass()}
            >
              {!people.some((person) => person.id === preview.draft.assigneeId) && (
                <option value={preview.draft.assigneeId}>Selected person</option>
              )}
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </label>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
            {fields.slice(0, 4).map((field) => (
              <div key={field.label} className="flex min-w-0 gap-1.5">
                <dt className="shrink-0 text-muted-foreground">{field.label}:</dt>
                <dd className="min-w-0 truncate font-medium text-foreground">{field.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {open && preview.actionId === 'work.moveTask' && (
        <div className="space-y-2">
          <label className={labelClass} htmlFor={`${uid}-destination`}>
            <span>Destination project</span>
            <select
              id={`${uid}-destination`}
              aria-label="Destination project"
              value={preview.draft.projectId ?? ''}
              disabled={confirming}
              onChange={(event) =>
                onEdit(preview.previewId, { projectId: event.target.value || null })
              }
              className={fieldSelectClass()}
            >
              <option value="">No project</option>
              {selectedProjectMissing && (
                <option value={preview.draft.projectId ?? ''}>Selected project</option>
              )}
              {activeProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name} ({project.key})
                </option>
              ))}
            </select>
          </label>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
            {fields.map((field) => (
              <div key={field.label} className="flex min-w-0 gap-1.5">
                <dt className="shrink-0 text-muted-foreground">{field.label}:</dt>
                <dd className="min-w-0 truncate font-medium text-foreground">{field.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {open && preview.actionId === 'work.completeTask' && (
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
          {fields.map((field) => (
            <div key={field.label} className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-muted-foreground">{field.label}:</dt>
              <dd className="min-w-0 truncate font-medium text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {open && preview.actionId === 'work.createTask' && (
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
          {fields.slice(2).map((field) => (
            <div key={field.label} className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-muted-foreground">{field.label}:</dt>
              <dd className="min-w-0 truncate font-medium text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {preview.result && preview.status === 'confirmed' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs">
          <span
            role="status"
            className="min-w-0 break-words font-medium text-emerald-800 dark:text-emerald-200"
          >
            <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
            {preview.result.summary}
          </span>
          <a
            href={`/tasks?item=${encodeURIComponent(preview.result.itemId)}`}
            onClick={(event) => {
              event.preventDefault();
              onOpenResult(preview.result!.itemId);
            }}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-emerald-500/30 bg-background px-2.5 font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span>Open work</span>
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
      )}

      {open && (
        <div
          className={cn(
            'rounded-md border px-2.5 py-2 text-xs',
            scopeChanging
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
              : 'border-border bg-muted/30 text-muted-foreground',
          )}
        >
          <span className="font-medium">{scopeChanging ? 'Scope change: ' : 'Scope: '}</span>
          {scopeNote(preview)}
        </div>
      )}

      {error && (
        <p role="alert" className="flex items-start gap-1.5 break-words text-xs text-destructive">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={confirming || Boolean(preview.validationError)}
            onClick={() => onConfirm(preview.previewId)}
            className="h-8 px-3 text-xs max-md:h-11"
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{confirming ? 'Applying…' : confirmLabel(preview.actionId)}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={confirming}
            onClick={() => onCancel(preview.previewId)}
            className="h-8 px-3 text-xs text-muted-foreground max-md:h-11"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Cancel</span>
          </Button>
        </div>
      )}
    </div>
  );
};

function confirmLabel(actionId: CopilotPreview['actionId']): string {
  switch (actionId) {
    case 'work.createTask':
      return 'Confirm & create';
    case 'work.assignTask':
      return 'Confirm assign';
    case 'work.moveTask':
      return 'Confirm move';
    case 'work.completeTask':
      return 'Confirm complete';
  }
}
