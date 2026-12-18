import { useAccess } from '../../api/AccessProvider';
import { PersonalWorkDates } from '../tasks/serverWork/CalendarSource';
import React, { useMemo } from 'react';
import { CalendarDays, Megaphone, X } from 'lucide-react';
import { canViewProject } from '../../lib/permissions';
import { formatShortDate } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarViewMode } from '../../types/achilles';
import { collectWorkMarkers } from '../tasks/connectedWork/calendarModel';
import { canViewWorkItem } from '../tasks/connectedWork/itemRules';
import { useConnectedWork } from '../tasks/connectedWork/useConnectedWork';
import { useWorkTeams } from '../tasks/workTeams/useWorkTeams';
import type { CalendarMarkerKind, CalendarSubscription } from '../tasks/connectedWork/types';

interface CalendarWorkLayerProps {
  selectedDate: string;
  viewMode: CalendarViewMode;
  /** Dates currently on screen (month grid, visible week or the selected day). */
  visibleDates: readonly string[];
}

const MARKER_DOT: Record<CalendarMarkerKind, string> = {
  deadline: 'bg-sky-500',
  publication: 'bg-rose-500',
  meeting: 'bg-teal-500',
};

/**
 * Followed Work layers in My Calendar. The layers are free date markers only: no Calendar events
 * are created, and real events/blocks from the Calendar API remain untouched. The personal calendar
 * starts clean until the owner opts in from Work.
 */
export const CalendarWorkLayer: React.FC<CalendarWorkLayerProps> = (props) => {
  const route = useAccess().route('tasks');
  if (route === 'api') return <PersonalWorkDates dates={props.visibleDates} />;
  return route === 'demo' ? <DemoWorkLayer {...props} /> : null;
};

function DemoWorkLayer(props: CalendarWorkLayerProps) {
  const { state, actions } = useConnectedWork();
  if (state.calendarSubscriptions.length === 0) return null;
  return <ActiveCalendarWorkLayer {...props} subscriptions={state.calendarSubscriptions} actions={actions} />;
};

function ActiveCalendarWorkLayer({
  selectedDate,
  viewMode,
  visibleDates,
  subscriptions,
  actions,
}: CalendarWorkLayerProps & {
  subscriptions: CalendarSubscription[];
  actions: ReturnType<typeof useConnectedWork>['actions'];
}) {
  const app = useAchilles();
  const workTeams = useWorkTeams();

  const labelOf = (subscription: CalendarSubscription): string => {
    if (subscription.kind === 'item') {
      const task = app.tasks.find((row) => row.id === subscription.id);
      if (!task || !canViewWorkItem(app.currentUser, task, app.projects, app.teams)) {
        return 'Unavailable item';
      }
      return `${task.key ?? 'Item'} · ${task.title}`;
    }
    if (subscription.kind === 'project') {
      const project = app.projects.find((row) => row.id === subscription.id);
      if (!project || !canViewProject(app.currentUser, project, app.teams)) {
        return 'Unavailable project';
      }
      return project.name;
    }
    return (
      workTeams.contexts.find((context) => context.key === `product:${subscription.id}`)?.name ??
      'Unavailable product'
    );
  };

  const markers = useMemo(() => {
    if (subscriptions.length === 0) return [];
    const sources = subscriptions.map((subscription) => {
      if (subscription.kind === 'item') {
        const task = app.tasks.find(
          (row) =>
            row.id === subscription.id &&
            canViewWorkItem(app.currentUser, row, app.projects, app.teams)
        );
        return { ...subscription, tasks: task ? [task] : [] };
      }
      if (subscription.kind === 'project') {
        const project = app.projects.find((row) => row.id === subscription.id);
        if (!project || !canViewProject(app.currentUser, project, app.teams)) {
          return { ...subscription, tasks: [] };
        }
        return {
          ...subscription,
          tasks: app.tasks.filter(
            (task) =>
              task.projectId === subscription.id &&
              canViewWorkItem(app.currentUser, task, app.projects, app.teams)
          ),
        };
      }
      const projectIds = new Set(
        workTeams.enabled ? workTeams.productProjects(`product:${subscription.id}`) : []
      );
      return {
        ...subscription,
        tasks: app.tasks.filter(
          (task) =>
            Boolean(task.projectId && projectIds.has(task.projectId)) &&
            canViewWorkItem(app.currentUser, task, app.projects, app.teams)
        ),
      };
    });
    return collectWorkMarkers(sources, app.projects);
  }, [subscriptions, app.tasks, app.projects, app.teams, app.currentUser, workTeams]);

  const allowedDates = new Set(visibleDates.length > 0 ? visibleDates : [selectedDate]);
  const shown = markers.filter((marker) => allowedDates.has(marker.dateOn));

  return (
    <section
      aria-label="Work calendar layers"
      className="border-b border-border bg-card px-4 py-2 sm:px-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <CalendarDays className="h-3.5 w-3.5 text-primary" />
          Work layers
        </span>
        {subscriptions.map((subscription) => {
          const label = labelOf(subscription);
          return (
            <span
              key={`${subscription.kind}:${subscription.id}`}
              className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-primary"
            >
              <span className="max-w-[14rem] truncate">{label}</span>
              <button
                type="button"
                aria-label={`Remove ${label} Work layer`}
                title="Stop showing this Work layer"
                onClick={() =>
                  actions.setCalendarSubscription(subscription.kind, subscription.id, false)
                }
                className="grid h-6 w-6 place-items-center rounded-full hover:bg-primary/15 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          );
        })}
      </div>
      {shown.length === 0 ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          No Work dates in this {viewMode === 'month' ? 'month' : viewMode}.
        </p>
      ) : (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {shown.map((marker) => (
            <button
              key={marker.key}
              type="button"
              onClick={() => marker.itemId && app.navigateToEntity('tasks', marker.itemId)}
              aria-label={`${marker.markerKind === 'deadline' ? 'Deadline' : 'Publication'}: ${marker.title} on ${formatShortDate(marker.dateOn)}`}
              className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-left text-[11px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11"
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${MARKER_DOT[marker.markerKind]}`} />
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatShortDate(marker.dateOn)}
              </span>
              {marker.markerKind === 'publication' ? (
                <Megaphone className="h-3 w-3 shrink-0 text-rose-600 dark:text-rose-300" />
              ) : null}
              <span className="max-w-[16rem] truncate font-medium">{marker.title}</span>
              <span className="shrink-0 text-muted-foreground">
                {marker.markerKind === 'deadline' ? 'Deadline' : 'Publication'}
              </span>
            </button>
          ))}
        </div>
      )}
      <p className="mt-1 text-[11px] text-muted-foreground">
        Work dates are markers only. Personal events and scheduled time blocks stay in Calendar.
      </p>
    </section>
  );
};
