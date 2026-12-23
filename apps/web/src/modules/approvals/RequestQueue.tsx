import React from 'react';
import { ChevronRight } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { cn } from '../../lib/cn';
import { SERVICE_META, type RequestQueueSection, type RequestView } from './requestsTypes';
import { RequestStatusBadges, ServiceIcon } from './requestVisuals';

function contextLine(
  view: RequestView,
  users: ReturnType<typeof useAchilles>['users'],
  teams: ReturnType<typeof useAchilles>['teams'],
  projects: ReturnType<typeof useAchilles>['projects']
): string {
  const reporter = users.find((u) => u.id === view.reporterId);
  const project = view.projectId
    ? projects.find((p) => p.id === view.projectId)
    : undefined;
  const team = view.teamId ? teams.find((t) => t.id === view.teamId) : undefined;
  let destination: string;
  if (view.kind === 'feedback') {
    destination = `${view.productLabel ?? 'Product'} Discovery`;
  } else if (view.kind === 'approval') {
    destination = SERVICE_META[view.service].destination;
  } else {
    destination = team?.name ?? 'General triage';
  }
  return [
    reporter?.name ?? 'Unknown reporter',
    project?.name,
    destination,
  ]
    .filter(Boolean)
    .join(' · ');
}

export const QueueRow: React.FC<{
  view: RequestView;
  selected: boolean;
  onSelect: (id: string) => void;
}> = ({ view, selected, onSelect }) => {
  const { users, teams, projects } = useAchilles();
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(view.id)}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset',
          selected ? 'bg-brand-soft' : 'hover:bg-hover'
        )}
      >
        <ServiceIcon service={view.service} className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-[13.5px] font-medium leading-snug text-foreground">
              {view.title}
            </span>
            {view.inFocus && (
              <span className="cal-tone-blue inline-flex shrink-0 items-center rounded-full bg-[var(--ce-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ce-text)]">
                In focus
              </span>
            )}
          </span>
          <span className="mt-1 block truncate text-xs text-fg-3">
            {view.code} · {contextLine(view, users, teams, projects)}
          </span>
          <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-fg-2">
            {view.summary}
          </span>
          <RequestStatusBadges view={view} className="mt-2" />
        </span>
        <ChevronRight className="mt-1.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
      </button>
    </li>
  );
};

export const RequestList: React.FC<{
  sections: RequestQueueSection[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  empty: React.ReactNode;
  ariaLabel?: string;
}> = ({ sections, selectedId, onSelect, empty, ariaLabel = 'Requests' }) => {
  const hasItems = sections.some((section) => section.items.length > 0);
  if (!hasItems) {
    return (
      <div className="px-5 py-14 text-center text-[13px] text-fg-3">{empty}</div>
    );
  }
  return (
    <div role="list" aria-label={ariaLabel} className="pb-6">
      {sections.map((section) => (
        <section key={section.id} aria-label={section.title}>
          <div className="flex items-center justify-between gap-2 px-4 pb-1.5 pt-4">
            <h2 className="text-[13px] font-semibold text-foreground">{section.title}</h2>
            <span className="text-xs tabular-nums text-fg-3">{section.items.length}</span>
          </div>
          <ul className="divide-y divide-border border-y border-border">
            {section.items.map((view) => (
              <QueueRow
                key={view.id}
                view={view}
                selected={selectedId === view.id}
                onSelect={onSelect}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
};
