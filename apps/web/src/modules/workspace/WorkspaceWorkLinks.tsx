import React, { useMemo } from 'react';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { canChangeWorkItem, canViewWorkItem } from '../tasks/connectedWork/itemRules';
import { useConnectedWork } from '../tasks/connectedWork/useConnectedWork';

/** Backlinks from an open Workspace file to the Work items that reference or originate from it. */
export const WorkspaceWorkLinks: React.FC<{ assetId: string }> = ({ assetId }) => {
  const app = useAchilles();
  const { state, actions } = useConnectedWork();

  const rows = useMemo(() => {
    const byItem = new Map<
      string,
      { task: (typeof app.tasks)[number]; relation: 'origin' | 'reference'; linkId?: string }
    >();
    for (const task of app.tasks) {
      if (task.sourceModule === 'workspace' && task.sourceEntityId === assetId) {
        if (!canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
        byItem.set(task.id, { task, relation: 'origin' });
      }
    }
    for (const link of state.itemLinks) {
      if (link.source.sourceModule !== 'workspace' && link.source.sourceModule !== 'base') continue;
      if (link.source.resourceId !== assetId) continue;
      const task = app.tasks.find((row) => row.id === link.itemId);
      if (!task || !canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
      const existing = byItem.get(task.id);
      if (existing) continue;
      byItem.set(task.id, { task, relation: link.relation, linkId: link.id });
    }
    return [...byItem.values()].sort(
      (a, b) =>
        (a.task.key ?? a.task.title).localeCompare(b.task.key ?? b.task.title) ||
        a.task.id.localeCompare(b.task.id)
    );
  }, [app.tasks, app.currentUser, app.projects, app.teams, state.itemLinks, assetId]);

  if (rows.length === 0) return null;

  return (
    <section
      aria-label="Linked work"
      className="shrink-0 border-b border-border bg-card px-4 py-2 sm:px-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Link2 className="h-3.5 w-3.5 text-primary" />
          Linked work
          <span className="tabular-nums text-muted-foreground">{rows.length}</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {rows.map(({ task, relation, linkId }) => {
            const label = task.key ?? task.title;
            const canDetach =
              Boolean(linkId) &&
              relation === 'reference' &&
              canChangeWorkItem(app.currentUser, task, app.projects, app.teams);
            return (
              <span
                key={task.id}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background py-0.5 pl-1 pr-1 text-[11px]"
              >
                <button
                  type="button"
                  onClick={() => app.navigateToEntity('tasks', task.id)}
                  aria-label={`Open ${label} in Work`}
                  className="inline-flex min-h-7 max-w-[16rem] items-center gap-1.5 rounded-full px-2 text-left font-medium text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11"
                >
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {relation === 'origin' ? 'Source' : 'Linked'}
                  </span>
                  <span className="truncate">{label}</span>
                  <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
                {canDetach && linkId && (
                  <button
                    type="button"
                    onClick={() => actions.removeItemLink(linkId)}
                    aria-label={`Unlink ${label}`}
                    title="Unlink reference (keeps the item and the file)"
                    className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:h-11 max-sm:w-11"
                  >
                    <Unlink className="h-3 w-3" />
                  </button>
                )}
              </span>
            );
          })}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-8 max-sm:h-11"
          onClick={() => app.navigateToEntity('tasks')}
        >
          Work
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </section>
  );
};
