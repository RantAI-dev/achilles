import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Check, CheckCircle2, FileText, ShieldAlert, Sparkles, X } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { openWorkItem, workItemPath } from './sourceRefs';
import { useWorkCommands, type WorkCommandSurface } from './useWorkCommands';
import { availableProjects, eligibleAssignees } from './workRules';
import type { WorkCommandEntry, WorkCommandPreview } from './types';

interface WorkCommandListProps {
  surface: WorkCommandSurface;
  variant?: 'inline' | 'drawer';
  onNavigate?: (module: ModuleId, entityId?: string) => void;
  scrollEndRef?: React.RefObject<HTMLDivElement | null>;
}

function boldContent(content: string): React.ReactNode {
  return content.split('**').map((part, index) =>
    index % 2 === 1 ? (
      <strong key={index} className="font-semibold text-foreground">
        {part}
      </strong>
    ) : (
      <span key={index}>{part}</span>
    )
  );
}

const PreviewCard: React.FC<{
  entry: WorkCommandEntry;
  onConfirm: () => void;
  onDismiss: () => void;
  onEdit: (patch: Parameters<ReturnType<typeof useWorkCommands>['edit']>[1]) => void;
}> = ({ entry, onConfirm, onDismiss, onEdit }) => {
  const preview = entry.preview as WorkCommandPreview;
  const app = useAchilles();
  const draft = entry.editableDraft ?? preview.draft;
  const [localDraft, setLocalDraft] = useState(() => draft);
  const currentDraft = localDraft ?? draft;
  const viewableProjects = useMemo(
    () => availableProjects(app.currentUser, app.projects, app.teams),
    [app.currentUser, app.projects, app.teams]
  );
  const assignees = useMemo(() => {
    if (!currentDraft) return [];
    return eligibleAssignees(
      { actor: app.currentUser, projects: app.projects, teams: app.teams, users: app.users },
      currentDraft.projectId
    );
  }, [app.currentUser, app.projects, app.teams, app.users, currentDraft]);
  const status = entry.previewStatus ?? 'open';
  const open = status === 'open' || status === 'confirming';
  const confirming = status === 'confirming';
  return (
    <div className="mt-3 space-y-2.5 rounded-xl border border-border bg-background p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">{preview.title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{preview.description}</p>
        </div>
        {status === 'confirmed' && (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>Done</span>
          </span>
        )}
        {status === 'cancelled' && (
          <span className="text-xs font-medium text-muted-foreground shrink-0">Canceled</span>
        )}
        {status === 'stale' && (
          <span className="text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            Draft canceled
          </span>
        )}
      </div>

      {open && currentDraft && preview.actionId === 'work.createTask' && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="block text-xs font-medium text-muted-foreground sm:col-span-2">
            Draft title
            <input
              type="text"
              aria-label="Draft title"
              value={currentDraft.title}
              maxLength={160}
              onChange={(event) => {
                const next = { ...currentDraft, title: event.target.value };
                setLocalDraft(next);
                onEdit(next);
              }}
              className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
            />
          </label>
          <label className="block text-xs font-medium text-muted-foreground">
            Draft project
            <select
              aria-label="Draft project"
              value={currentDraft.projectId ?? ''}
              onChange={(event) => {
                const projectId = event.target.value || null;
                const nextAssignees = eligibleAssignees(
                  {
                    actor: app.currentUser,
                    projects: app.projects,
                    teams: app.teams,
                    users: app.users,
                  },
                  projectId
                );
                const assigneeId =
                  currentDraft.assigneeId === null
                    ? null
                    : nextAssignees.some((user) => user.id === currentDraft.assigneeId)
                      ? currentDraft.assigneeId
                      : nextAssignees.some((user) => user.id === app.currentUser.id)
                        ? app.currentUser.id
                        : nextAssignees[0]?.id ?? currentDraft.assigneeId;
                const next = { ...currentDraft, projectId, assigneeId };
                setLocalDraft(next);
                onEdit(next);
              }}
              className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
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
            Draft assignee
            <select
              aria-label="Draft assignee"
              value={currentDraft.assigneeId ?? ''}
              onChange={(event) => {
                const next = { ...currentDraft, assigneeId: event.target.value || null };
                setLocalDraft(next);
                onEdit(next);
              }}
              className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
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
            Draft due date
            <input
              type="date"
              aria-label="Draft due date"
              value={currentDraft.dueDate ?? ''}
              onChange={(event) => {
                const next = { ...currentDraft, dueDate: event.target.value || null };
                setLocalDraft(next);
                onEdit(next);
              }}
              className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
            />
          </label>
        </div>
      )}

      {(!currentDraft || preview.actionId !== 'work.createTask' || !open) && (
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
          {preview.fields.map((field) => (
            <div key={field.label} className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-muted-foreground">{field.label}:</dt>
              <dd className="min-w-0 truncate font-medium text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      <div
        className={cn(
          'rounded-md border px-2.5 py-2 text-xs',
          preview.scopeChanging || preview.destructive
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
            : 'border-border bg-muted/30 text-muted-foreground'
        )}
      >
        <span className="font-medium">
          {preview.destructive
            ? 'Destructive change: '
            : preview.scopeChanging
              ? 'Scope change: '
              : 'Scope: '}
        </span>
        {preview.scopeNote}
      </div>

      {entry.error && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{entry.error}</span>
        </p>
      )}

      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="default"
            size="sm"
            disabled={confirming}
            onClick={onConfirm}
            className="h-8 px-3 text-xs max-md:h-11"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{confirming ? 'Applying…' : preview.label}</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={confirming}
            onClick={onDismiss}
            className="h-8 px-3 text-xs text-muted-foreground max-md:h-11"
          >
            <X className="h-3.5 w-3.5" />
            <span>Cancel</span>
          </Button>
        </div>
      )}

      {status === 'confirmed' && entry.result && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs">
          <span className="min-w-0 truncate font-medium text-emerald-800 dark:text-emerald-200">
            <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" />
            {entry.result.title}
          </span>
          <a
            href={workItemPath(entry.result.itemId)}
            onClick={(event) => {
              event.preventDefault();
              openWorkItem(app, entry.result!.itemId);
            }}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-emerald-500/30 bg-background px-2.5 font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span>Open work</span>
            <ArrowUpRight className="h-3 w-3" />
          </a>
        </div>
      )}
    </div>
  );
};

export const WorkCommandList: React.FC<WorkCommandListProps> = ({
  surface,
  variant = 'drawer',
  onNavigate,
  scrollEndRef,
}) => {
  const { entries, confirm, dismiss, edit } = useWorkCommands(surface);
  const app = useAchilles();
  const isInline = variant === 'inline';
  if (entries.length === 0) {
    return scrollEndRef ? <div ref={scrollEndRef} /> : null;
  }
  const handleCitation = (module: ModuleId, entityId?: string) => {
    if (module === 'tasks' && entityId) {
      if (openWorkItem(app, entityId)) return;
      return;
    }
    if (onNavigate) onNavigate(module, entityId);
    else app.navigateToEntity(module, entityId);
  };
  return (
    <div className={cn(isInline ? 'space-y-5' : 'space-y-3.5')}>
      {entries.map((entry) => {
        const isUser = entry.role === 'user';
        return (
          <div key={entry.id} className={cn('flex flex-col', isUser ? 'items-end' : 'items-start')}>
            {isUser ? (
              <div
                className={cn(
                  'rounded-2xl bg-primary text-primary-foreground text-sm leading-relaxed',
                  isInline ? 'max-w-[82%] px-4 py-2.5' : 'max-w-[92%] rounded-xl px-3.5 py-2.5'
                )}
              >
                <div className="whitespace-pre-line">{entry.content}</div>
              </div>
            ) : (
              <div
                className={cn(
                  'w-full text-sm leading-relaxed text-foreground',
                  isInline
                    ? 'rounded-2xl border border-border/80 bg-card/60 px-4 py-3.5'
                    : 'max-w-[92%] rounded-xl border border-border bg-muted/40 px-3.5 py-2.5'
                )}
              >
                {isInline && (
                  <div className="mb-2 flex items-center gap-2">
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                      <Sparkles className="h-3 w-3" />
                    </span>
                    <span className="text-xs font-semibold text-foreground">Copilot</span>
                    <span className="text-xs tabular-nums text-muted-foreground">{entry.timestamp}</span>
                  </div>
                )}
                <div className="whitespace-pre-line">{boldContent(entry.content)}</div>
                {entry.citations && entry.citations.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border/70 pt-2.5">
                    {entry.citations.map((citation, index) => (
                      <button
                        key={`${citation.label}-${index}`}
                        type="button"
                        onClick={() => handleCitation(citation.module, citation.entityId)}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:border-primary/40 hover:bg-accent transition-[transform,background-color,border-color] duration-150 active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                      >
                        <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                        <span className="max-w-[180px] truncate">{citation.label}</span>
                        <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                      </button>
                    ))}
                  </div>
                )}
                {entry.preview && (
                  <PreviewCard
                    entry={entry}
                    onConfirm={() => confirm(entry.id)}
                    onDismiss={() => dismiss(entry.id)}
                    onEdit={(patch) => edit(entry.id, patch)}
                  />
                )}
              </div>
            )}
            {(isUser || !isInline) && (
              <span className="mt-1 px-1 text-xs tabular-nums text-muted-foreground">
                {entry.timestamp}
              </span>
            )}
          </div>
        );
      })}
      {scrollEndRef && <div ref={scrollEndRef} />}
    </div>
  );
};
