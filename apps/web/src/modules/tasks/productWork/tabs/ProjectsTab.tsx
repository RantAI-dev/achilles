import React, { useMemo, useState } from 'react';
import { ArrowUpRight, FolderKanban, Link2, Pencil } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { Checkbox } from '../../../../components/ui/checkbox';
import { cn } from '../../../../lib/cn';
import type { TaskProject } from '../../../../types/achilles';
import { linkedProjectIds } from '../model/membership';
import { useProductWorkStore } from '../store';
import {
  Badge,
  DialogFooter,
  EmptyState,
  ErrorText,
  SelectField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { countOf } from '../../serverWork/items/labels';

export const ProjectsTab: React.FC<TabBase> = ({
  productKey,
  workspace,
  canManage,
  archived,
  teams,
  items,
  projects,
  getUser,
  viewerId,
  open,
}) => {
  const [linking, setLinking] = useState(false);
  const [scopeProject, setScopeProject] = useState<TaskProject | null>(null);
  const linkedIds = linkedProjectIds(teams, productKey);
  const visibleById = new Map(projects.map((project) => [project.id, project]));
  const linkedVisible = linkedIds
    .map((id) => visibleById.get(id))
    .filter((project): project is TaskProject => !!project);

  const scopeRows = useMemo(
    () =>
      linkedVisible.map((project) => {
        const scope = workspace.projectScopes[project.id] ?? { mode: 'all' as const, itemIds: [] };
        const projectItems = items.filter((item) => item.projectId === project.id);
        const selectedVisible = scope.itemIds.filter((id) => projectItems.some((item) => item.id === id));
        return {
          project,
          scope,
          total: projectItems.length,
          linkedCount: scope.mode === 'all' ? projectItems.length : selectedVisible.length,
        };
      }),
    [linkedVisible, workspace.projectScopes, items]
  );

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Linked projects{' '}
          <span className="text-sm font-normal tabular-nums text-muted-foreground">
            {scopeRows.length}
          </span>
        </h2>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canManage || archived}
          title={!canManage ? 'View only — ask a product manager to link projects.' : undefined}
          onClick={() => setLinking(true)}
        >
          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
          Link projects
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">
        New links include all current and future work in a project. Direct item links and feature links stay independent.
      </p>

      {scopeRows.length === 0 ? (
        <EmptyState
          title="No linked projects"
          description="Link an existing visible project or open Portfolio to start a new one."
          action={
            <>
              <Button
                type="button"
                size="sm"
                disabled={!canManage || archived}
                onClick={() => setLinking(true)}
              >
                Link projects
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => open({ kind: 'portfolio' })}
              >
                Open Portfolio
              </Button>
            </>
          }
        />
      ) : (
        <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
          {scopeRows.map(({ project, scope, total, linkedCount }) => {
            const lead = getUser(project.leadId);
            const isArchived = project.status === 'archived';
            return (
              <div key={project.id} className="min-w-0 p-3">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <FolderKanban className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                        className="inline-flex max-w-full items-center gap-1 rounded-sm text-left text-[13px] font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="truncate">{project.name}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </button>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {project.key} · Led by {lead.name}
                        {isArchived ? ' · Archived' : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={scope.mode === 'all' ? 'blue' : 'purple'}>
                      {scope.mode === 'all' ? 'All work' : `Selected items · ${linkedCount}`}
                    </Badge>
                    {isArchived && <Badge tone="gray">Archived</Badge>}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={!canManage || archived || isArchived}
                      title={
                        !canManage
                          ? 'View only — ask a product manager to edit project scope.'
                          : isArchived
                            ? 'Archived project scopes stay as readable history.'
                            : undefined
                      }
                      onClick={() => setScopeProject(project)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      Scope
                    </Button>
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-muted-foreground">
                  {scope.mode === 'all'
                    ? `${countOf(total, 'visible item')} in project · all current and future work`
                    : `${linkedCount} of ${countOf(total, 'visible item')} selected · new items do not join silently`}
                </p>
              </div>
            );
          })}
        </div>
      )}

      {linking && (
        <LinkProjectsDialog
          open={linking}
          onClose={() => setLinking(false)}
          projects={projects}
          linkedIds={linkedIds}
          onSave={(nextIds) => {
            const hidden = linkedIds.filter((id) => !visibleById.has(id));
            const merged = Array.from(new Set([...nextIds, ...hidden]));
            const error = teams.updateProductProjects(productKey, merged);
            if (error) return error;
            useProductWorkStore
              .getState()
              .syncProjectScopes(viewerId, productKey, merged);
            setLinking(false);
            return null;
          }}
        />
      )}

      {scopeProject && (
        <ScopeDialog
          open={!!scopeProject}
          onClose={() => setScopeProject(null)}
          project={scopeProject}
          workspace={workspace}
          items={items}
          initial={workspace.projectScopes[scopeProject.id] ?? { mode: 'all', itemIds: [] }}
          onSave={(mode, itemIds) => {
            const error = useProductWorkStore
              .getState()
              .setProjectScope(viewerId, productKey, scopeProject.id, { mode, itemIds });
            if (error) return error;
            setScopeProject(null);
            return null;
          }}
        />
      )}
    </div>
  );
};

const LinkProjectsDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  projects: TaskProject[];
  linkedIds: string[];
  onSave: (ids: string[]) => string | null;
}> = ({ open, onClose, projects, linkedIds, onSave }) => {
  const initiallyLinked = new Set(linkedIds);
  const [selected, setSelected] = useState<string[]>(
    projects.filter((project) => initiallyLinked.has(project.id)).map((project) => project.id)
  );
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Link projects" className="max-w-lg">
        <div className="max-h-[65vh] space-y-3 overflow-y-auto px-5 py-4">
          <p className="text-xs text-muted-foreground">
            New links include all work in a project. Choose individual items in Project scope. Existing scopes keep their selection.
          </p>
          {projects.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No visible projects to link.</p>
          ) : (
            <div className="space-y-1.5">
              {projects.map((project) => {
                const already = initiallyLinked.has(project.id);
                const isArchived = project.status === 'archived';
                const disabled = isArchived && !already;
                return (
                  <label
                    key={project.id}
                    htmlFor={`link-project-${project.id}`}
                    className={cn(
                      'flex items-center gap-2 rounded-md border border-border px-3 py-2 text-[13px]',
                      disabled ? 'opacity-55' : 'cursor-pointer hover:bg-hover/60'
                    )}
                  >
                    <Checkbox
                      id={`link-project-${project.id}`}
                      checked={selected.includes(project.id)}
                      onCheckedChange={() =>
                        !disabled &&
                        setSelected((current) =>
                          current.includes(project.id)
                            ? current.filter((id) => id !== project.id)
                            : [...current, project.id]
                        )
                      }
                      disabled={disabled}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {project.key} · {project.name}
                    </span>
                    {isArchived && <Badge tone="gray">Archived</Badge>}
                  </label>
                );
              })}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            Unlinking a project preserves direct item links, feature assignments and release history.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              const message = onSave(selected);
              if (message) setError(message);
            }}
          >
            Save links
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const ScopeDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  project: TaskProject;
  workspace: TabBase['workspace'];
  items: TabBase['items'];
  initial: { mode: 'all' | 'selected'; itemIds: string[] };
  onSave: (mode: 'all' | 'selected', itemIds: string[]) => string | null;
}> = ({ open, onClose, project, items, initial, onSave }) => {
  const [mode, setMode] = useState<'all' | 'selected'>(initial.mode);
  const [selected, setSelected] = useState<string[]>(initial.itemIds);
  const [error, setError] = useState<string | null>(null);
  const projectItems = items.filter((item) => item.projectId === project.id);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={`Project scope · ${project.name}`} className="max-w-xl">
        <div className="max-h-[65vh] space-y-4 overflow-y-auto px-5 py-4">
          <SelectField
            label="Contribution to product"
            value={mode}
            onChange={(value) => setMode(value as 'all' | 'selected')}
            options={[
              { value: 'all', label: 'All current and future items' },
              { value: 'selected', label: 'Selected items only' },
            ]}
          />
          {mode === 'selected' && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Select at least one visible item. Selecting an Epic does not select its children.
              </p>
              {projectItems.length === 0 ? (
                <p className="rounded-md border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
                  No visible items in this project yet.
                </p>
              ) : (
                <div className="max-h-56 space-y-1 overflow-y-auto">
                  {projectItems.map((item) => (
                    <label
                      key={item.id}
                      htmlFor={`scope-item-${item.id}`}
                      className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 text-[13px] hover:bg-hover/60"
                    >
                      <Checkbox
                        id={`scope-item-${item.id}`}
                        checked={selected.includes(item.id)}
                        onCheckedChange={() =>
                          setSelected((current) =>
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
                        <span className="block text-[11px] text-muted-foreground">
                          {formatDate(item.dueDate)} · {item.status}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            Changing project scope never erases direct item links or feature links.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              if (mode === 'selected' && selected.length === 0) {
                setError('Select at least one item for this project scope.');
                return;
              }
              const message = onSave(mode, selected);
              if (message) setError(message);
            }}
          >
            Save scope
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
