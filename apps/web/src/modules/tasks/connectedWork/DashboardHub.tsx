import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  BarChart3,
  Database,
  Lock,
  Plus,
  Trash2,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { useAchilles } from '../../../store/AchillesContext';
import type { WorkHubProps } from './WorkHub';
import { buildDashboard } from './dashboardModel';
import { contextId, contextKind } from './itemRules';
import { useConnectedWork } from './useConnectedWork';
import type { DashboardGroupBy, DashboardScope } from './types';

function contextLabel(props: WorkHubProps): string {
  const kind = contextKind(props.context);
  const id = contextId(props.context);
  if (kind === 'project') {
    return (
      props.projects.find((project) => project.id === id)?.name ??
      props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ??
      'Project'
    );
  }
  return props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ?? 'Product';
}

export const DashboardHub: React.FC<WorkHubProps> = (props) => {
  const app = useAchilles();
  const { state, actions } = useConnectedWork();
  const [scope, setScope] = useState<DashboardScope>('all');
  const [groupBy, setGroupBy] = useState<DashboardGroupBy>('status');
  const [savedName, setSavedName] = useState('');
  const [drillGroup, setDrillGroup] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [viewName, setViewName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);

  const name = contextLabel(props);
  const teamById = useMemo(() => new Map(app.teams.map((team) => [team.id, team])), [app.teams]);

  const result = useMemo(
    () =>
      buildDashboard({
        items: props.items,
        projects: props.projects,
        context: props.context,
        inContext: props.inContext,
        scope,
        groupBy,
        teamName: (teamId) => (teamId ? teamById.get(teamId)?.name ?? 'Unknown team' : 'No team'),
        projectName: (projectId) =>
          projectId
            ? props.projects.find((project) => project.id === projectId)?.name ?? 'Unknown project'
            : 'No project',
      }),
    [props.items, props.projects, props.context, props.inContext, scope, groupBy, teamById]
  );

  const savedViews = useMemo(
    () => state.dashboardViews.filter((view) => view.context === props.context),
    [state.dashboardViews, props.context]
  );

  const drill = drillGroup ? result.groups.find((group) => group.key === drillGroup) : undefined;
  const maxCount = result.groups[0]?.count ?? 0;

  const openSave = () => {
    setViewName(savedName || '');
    setSaveError(null);
    setSaveOpen(true);
  };

  const submitSave = (event: React.FormEvent) => {
    event.preventDefault();
    const error = actions.saveDashboardView({
      context: props.context,
      name: viewName,
      scope,
      groupBy,
    });
    if (error) {
      setSaveError(error);
      return;
    }
    setSavedName(viewName.trim());
    setSaveOpen(false);
  };

  const applySaved = (viewId: string) => {
    const view = savedViews.find((row) => row.id === viewId);
    if (!view) return;
    setScope(view.scope);
    setGroupBy(view.groupBy);
    setSavedName(view.name);
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-5xl px-4 pb-24 pt-5 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-[-0.01em] text-foreground">
              <BarChart3 className="h-4.5 w-4.5 text-primary" />
              Dashboard
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {savedName || 'Work overview'} · {name} · {scope === 'open' ? 'Open only' : 'All work'}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 max-sm:h-11"
            onClick={() => props.open({ kind: 'all' })}
          >
            Open Work
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
          <Database className="h-4 w-4 shrink-0 text-primary" />
          <span className="font-medium text-foreground">Achilles Work · Work items</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-teal-500/10 px-2 py-0.5 text-[11px] font-medium text-teal-700 dark:text-teal-300">
            <Lock className="h-3 w-3" />
            Read only
          </span>
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">
            Counts recalculate with your current access. Open a work item to change it in Work.
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-3">
          <label className="flex min-w-[9rem] flex-col gap-1 text-xs font-medium text-muted-foreground">
            Scope
            <select
              value={scope}
              onChange={(event) => {
                setScope(event.target.value as DashboardScope);
                setSavedName('');
              }}
              aria-label="Scope"
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <option value="all">All work</option>
              <option value="open">Open only</option>
            </select>
          </label>
          <label className="flex min-w-[9rem] flex-col gap-1 text-xs font-medium text-muted-foreground">
            Group by
            <select
              value={groupBy}
              onChange={(event) => {
                setGroupBy(event.target.value as DashboardGroupBy);
                setSavedName('');
              }}
              aria-label="Group by"
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <option value="status">Status</option>
              <option value="team">Team</option>
              <option value="project">Project</option>
            </select>
          </label>
          <Button variant="outline" size="md" className="ml-auto max-sm:h-11" onClick={openSave}>
            <Plus className="h-4 w-4" />
            Save view
          </Button>
        </div>

        {savedViews.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Saved views">
            <span className="text-xs font-medium text-muted-foreground">Saved views</span>
            {savedViews.map((view) => {
              const active = savedName === view.name;
              return (
                <span
                  key={view.id}
                  className={`inline-flex items-center rounded-full border text-xs ${
                    active
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border bg-card text-foreground'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => applySaved(view.id)}
                    className="h-8 rounded-l-full pl-3 pr-2 font-medium hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:h-11"
                  >
                    {view.name}
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete saved view ${view.name}`}
                    title="Delete saved view"
                    onClick={() => actions.deleteDashboardView(view.id)}
                    className="grid h-8 w-8 place-items-center rounded-r-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:h-11 max-sm:w-10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {(
            [
              ['total', 'Work items', result.stats.total],
              ['active', 'Open', result.stats.open],
              ['blocked', 'Blocked', result.stats.blocked],
              ['done', 'Done', result.stats.done],
            ] as const
          ).map(([id, label, value]) => (
            <div key={id} className="rounded-lg border border-border bg-card px-3 py-2.5">
              <div className="text-xs text-muted-foreground">{label}</div>
              <strong
                data-measure={id}
                className="mt-0.5 block text-2xl font-semibold tabular-nums tracking-[-0.02em] text-foreground"
              >
                {value}
              </strong>
            </div>
          ))}
        </div>

        <section className="mt-5 overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <h3 className="text-sm font-semibold text-foreground">
              Work by {groupBy}
            </h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              {result.rows.length} {result.rows.length === 1 ? 'row' : 'rows'}
            </span>
          </div>
          {result.groups.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">
              No work for this selection.
            </p>
          ) : (
            <div className="space-y-1 p-2">
              {result.groups.map((group) => {
                const width = maxCount > 0 ? Math.round((group.count / maxCount) * 100) : 0;
                return (
                  <button
                    key={group.key}
                    type="button"
                    onClick={() => setDrillGroup(group.key)}
                    aria-label={`Open ${group.key} · ${group.count} work items`}
                    className="flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="w-28 shrink-0 truncate text-xs font-medium text-foreground sm:w-36">
                      {group.key}
                    </span>
                    <span className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                      <span
                        className="block h-full rounded-full bg-primary"
                        style={{ width: `${width}%` }}
                      />
                    </span>
                    <strong className="w-8 shrink-0 text-right text-sm font-semibold tabular-nums text-foreground">
                      {group.count}
                    </strong>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          Each non-epic item counts once. Archived projects are excluded. Open includes blocked.
          Choose a bar to see its work items; opening one moves to Work with fresh permission checks.
          Base can read, filter and group this data, but cannot change Work.
        </p>
      </div>

      <Dialog
        open={Boolean(drillGroup)}
        onOpenChange={(open) => {
          if (!open) setDrillGroup(null);
        }}
      >
        <DialogContent
          title={drillGroup ? `${drillGroup} · ${drill?.count ?? 0} work items` : 'Work items'}
          description="Read only. Open an item in Work to edit it."
        >
          <div className="max-h-80 overflow-y-auto p-2">
            {drill?.items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setDrillGroup(null);
                  props.open({ kind: 'item', id: item.id });
                }}
                className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <span className="w-20 shrink-0 truncate text-xs tabular-nums text-muted-foreground">
                  {item.key ?? 'Item'}
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={saveOpen}
        onOpenChange={(open) => {
          if (!open) setSaveOpen(false);
        }}
      >
        <DialogContent
          title="Save dashboard view"
          description="Saves only this Base dashboard definition for you. Work items are not changed."
        >
          <form className="space-y-3 p-4" onSubmit={submitSave}>
            <label className="block text-xs font-medium text-muted-foreground">
              View name
              <input
                value={viewName}
                onChange={(event) => setViewName(event.target.value)}
                placeholder="e.g. Open per team"
                aria-label="View name"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                autoFocus
              />
            </label>
            <p className="text-xs text-muted-foreground">
              {name} · {scope === 'open' ? 'Open only' : 'All work'} · Group by {groupBy}
            </p>
            {saveError && (
              <p role="alert" className="text-xs text-destructive">
                {saveError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="md" onClick={() => setSaveOpen(false)}>
                Cancel
              </Button>
              <Button variant="default" size="md" type="submit">
                Save dashboard
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
