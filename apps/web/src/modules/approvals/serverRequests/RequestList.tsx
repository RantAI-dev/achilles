import React from 'react';
import { ChevronRight, CircleAlert, Lock } from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import type { WorkProject, WorkTeamSummary } from '../../../api/clients/work/contexts';
import type { WorkRequest } from '../../../api/clients/work/delivery';
import { cn } from '../../../lib/cn';
import { isApiError } from '../../../api/errors';
import { RequestStatusBadges, ServiceIcon, personName, projectName, teamName } from './shared';
import { answerText, answerObject, metaForServiceId } from './model';
import type { ActorInfo } from './permissions';

export interface RequestQueueSection {
  id: string;
  title: string;
  items: WorkRequest[];
}

export function destinationText(
  request: WorkRequest,
  teams: readonly WorkTeamSummary[],
): string {
  const service = metaForServiceId(request.serviceId);
  if (request.serviceId === 'work_request') {
    return request.destinationTeamId ? teamName(request.destinationTeamId, [...teams]) : 'General triage';
  }
  if (request.serviceId === 'product_feedback') {
    return answerText(answerObject(request.answers), 'productName') || service.destination;
  }
  return service.destination;
}

export function contextText(
  request: WorkRequest,
  actor: ActorInfo,
  people: Map<string, DirectoryEntryResponse>,
  teams: readonly WorkTeamSummary[],
  projects: readonly WorkProject[],
): string {
  const reporter = personName(request.reporterId, people, actor);
  const project = projectName(request.projectId, [...projects]);
  const destination = destinationText(request, teams);
  return [reporter, project, destination].filter(Boolean).join(' · ');
}

const QueueRow: React.FC<{
  request: WorkRequest;
  selected: boolean;
  onSelect: (id: string) => void;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  teams: readonly WorkTeamSummary[];
  projects: readonly WorkProject[];
}> = ({ request, selected, onSelect, actor, people, teams, projects }) => {
  const detail = request.description.trim() || answerText(answerObject(request.answers), 'amount');
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(request.id)}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset',
          selected ? 'bg-brand-soft' : 'hover:bg-hover',
        )}
      >
        <ServiceIcon serviceId={request.serviceId} className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-start gap-2">
            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium leading-snug text-foreground">
              {request.title}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-fg-3">{request.requestNumber}</span>
          </span>
          <span className="mt-1 block truncate text-xs text-fg-3">
            {contextText(request, actor, people, teams, projects)}
          </span>
          {detail && (
            <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-fg-2">{detail}</span>
          )}
          <RequestStatusBadges request={request} className="mt-2" />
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
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  teams: readonly WorkTeamSummary[];
  projects: readonly WorkProject[];
}> = ({ sections, selectedId, onSelect, empty, ariaLabel = 'Requests', actor, people, teams, projects }) => {
  const hasItems = sections.some((section) => section.items.length > 0);
  if (!hasItems) {
    return <div className="px-5 py-14 text-center text-[13px] text-fg-3">{empty}</div>;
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
            {section.items.map((request) => (
              <QueueRow
                key={request.id}
                request={request}
                selected={selectedId === request.id}
                onSelect={onSelect}
                actor={actor}
                people={people}
                teams={teams}
                projects={projects}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
};

export function ListFailure({ error, onRetry, busy }: { error: unknown; onRetry: () => void; busy: boolean }) {
  const refused = isApiError(error) && (error.status === 403 || error.status === 404);
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
      <span className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-3" aria-hidden="true">
        {refused ? <Lock className="h-4 w-4" /> : <CircleAlert className="h-4 w-4" />}
      </span>
      <div role="alert" className="max-w-sm space-y-1">
        <p className="text-sm font-medium text-foreground">
          {refused ? 'Access to these requests was removed.' : 'Requests could not be loaded.'}
        </p>
        <p className="text-xs text-fg-3">
          {refused
            ? 'Your permissions or team membership changed. No cached request details are shown.'
            : 'Check your connection and try again.'}
        </p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-60 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11"
      >
        {busy ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}
