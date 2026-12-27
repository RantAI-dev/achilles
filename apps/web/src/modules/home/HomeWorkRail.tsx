import React from 'react';
import { ArrowRight, CheckCircle2, Lock, Sparkles } from 'lucide-react';
import { Checkbox } from '../../components/ui/checkbox';
import { LoadMoreFooter } from '../../components/ui/LoadMoreFooter';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { formatTaskDueDate, isTaskDueToday, isTaskOverdue } from '../../lib/taskDates';
import { HOVER_SPARKLE_BTN } from './homeUi';
import type { HomeWorkItem, HomeWorkView } from './useHomeWork';

const hiddenCountText = (work: HomeWorkView): string =>
  work.scopedProject ? `${work.hiddenCount} more in other projects` : `${work.hiddenCount} more outside this focus`;

export const HomeWorkRail: React.FC<{
  work: HomeWorkView;
  onCopilotTask: (task: HomeWorkItem) => void;
  onViewAll: () => void;
}> = ({ work, onCopilotTask, onViewAll }) => (
  <div className="space-y-2">
    <div className="flex items-center justify-between">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        My Open Tasks
      </h2>
      <button
        type="button"
        onClick={onViewAll}
        className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
      >
        <span>View all</span>
        <ArrowRight className="h-3 w-3" />
      </button>
    </div>

    <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
      {work.status === 'loading' ? (
        <div role="status" aria-busy="true" aria-label="Loading work" className="space-y-2 px-3.5 py-3">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex items-center gap-2.5">
              <span className="h-4 w-4 shrink-0 animate-pulse rounded bg-muted" aria-hidden="true" />
              <span className="h-3.5 w-2/3 animate-pulse rounded bg-muted" aria-hidden="true" />
            </div>
          ))}
        </div>
      ) : work.status === 'denied' || work.status === 'hidden' ? (
        <div role="alert" className="px-3.5 py-4 text-sm text-muted-foreground flex items-center gap-2">
          <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {work.status === 'denied'
            ? 'Work isn’t available to you.'
            : 'Work isn’t available in this workspace.'}
        </div>
      ) : work.status === 'error' ? (
        <div role="alert" className="px-3.5 py-4 text-sm text-muted-foreground flex flex-wrap items-center justify-between gap-2">
          <span>Work couldn’t be loaded.</span>
          <button
            type="button"
            onClick={work.retry}
            className="text-xs font-medium text-primary hover:underline cursor-pointer"
          >
            Retry
          </button>
        </div>
      ) : work.tasks.length === 0 ? (
        <div className="px-3.5 py-4 text-sm text-muted-foreground flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-4 w-4 text-fg-3" aria-hidden="true" />
            {work.focusActive
              ? work.focusName
                ? `No open tasks in ${work.focusName}.`
                : 'No open tasks match this focus.'
              : 'All tasks completed.'}
          </span>
          {work.focusActive ? (
            <button
              type="button"
              onClick={work.clearFocus}
              className="text-xs font-medium text-primary hover:underline cursor-pointer shrink-0"
            >
              Clear focus
            </button>
          ) : null}
        </div>
      ) : (
        work.tasks.slice(0, 6).map((t) => {
          const overdue = isTaskOverdue(t.dueDate, t.completed, t.status, work.todayIso);
          const dueToday = isTaskDueToday(t.dueDate, t.completed, t.status, work.todayIso);
          const dueLabel = formatTaskDueDate(t.dueDate, {
            completed: t.completed,
            status: t.status,
            includeOverduePrefix: true,
            todayIso: work.todayIso,
          });
          return (
            <div
              key={t.id}
              className="group px-3.5 py-2.5 flex items-center justify-between gap-2 hover:bg-muted/35 transition-colors"
            >
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                {work.canCompleteInline ? (
                  <Checkbox
                    checked={t.completed}
                    onCheckedChange={() => work.completeTask(t.id)}
                    aria-label={`Complete ${t.title}`}
                    className="h-4 w-4"
                  />
                ) : null}
                <button
                  type="button"
                  onClick={() => work.openTask(t.id)}
                  className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate cursor-pointer min-w-0"
                >
                  {t.title}
                </button>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <Tooltip content="Ask Copilot about this task" side="left">
                  <button
                    type="button"
                    aria-label={`Ask Copilot about ${t.title}`}
                    onClick={() => onCopilotTask(t)}
                    className={HOVER_SPARKLE_BTN}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>

                {t.dueDate && (
                  <span
                    className={cn(
                      'shrink-0 text-[11px] font-medium tabular-nums rounded px-1.5 py-0.5',
                      overdue
                        ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                        : dueToday
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'text-muted-foreground'
                    )}
                  >
                    {dueLabel}
                  </span>
                )}
              </div>
            </div>
          );
        })
      )}
      {work.status === 'ready' && (work.hasNextPage || Boolean(work.nextPageError)) ? (
        <div className="px-3.5 py-2 bg-muted/20">
          <LoadMoreFooter
            hasNextPage={work.hasNextPage}
            loadingMore={work.isFetchingNextPage}
            error={work.nextPageError}
            errorMessage="Couldn’t load more work."
            onLoadMore={work.fetchNextPage}
            className="pt-0"
          />
        </div>
      ) : null}
      {work.status === 'ready' && work.hiddenCount > 0 ? (
        <div className="px-3.5 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
          <span>{hiddenCountText(work)}</span>
          <button
            type="button"
            onClick={work.clearFocus}
            className="font-medium text-primary hover:underline cursor-pointer shrink-0"
          >
            View all
          </button>
        </div>
      ) : null}
    </div>
  </div>
);
