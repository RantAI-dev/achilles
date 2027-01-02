import React from 'react';
import { ArrowLeft, Inbox } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';
import type { RequestView } from './requestsTypes';
import { ApprovalLinks } from './ApprovalLinks';
import { TriageReviewPanel } from './TriageReviewPanel';
import { RequestHistory } from './RequestHistory';

/** One request in a team's Intake: what was asked, the decision box, and what happened since. */
export const IntakeDetail: React.FC<{ request: RequestView; onBack?: () => void }> = ({ request, onBack }) => {
  const { getUserById, users, projects } = useAchilles();
  const reporter = users.find((u) => u.id === request.reporterId) ?? getUserById(request.reporterId);
  const project = request.projectId ? projects.find((p) => p.id === request.projectId) : undefined;

  return (
    <article aria-label={request.title} tabIndex={-1} className="mx-auto max-w-3xl outline-none px-6 pb-24 pt-4 max-md:px-4">
      <div className="flex h-8 items-center gap-2 text-[13px] text-fg-3">
        {onBack && (
          <Button variant="ghost" size="sm" onClick={onBack} className="-ml-2 lg:hidden" aria-label="Back to list">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        )}
        <Inbox className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="tabular-nums">{request.code}</span>
        {request.version > 1 && <span className="tabular-nums">· v{request.version}</span>}
      </div>
      <h2 className="mt-3 text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground">{request.title}</h2>
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-3">
        <span className="inline-flex items-center gap-1.5">
          <UserAvatar user={reporter} size="xs" />
          <span className="font-medium text-foreground">{reporter.name}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span>{request.submittedAt}</span>
        {project && (
          <>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
              {project.name}
            </span>
          </>
        )}
      </div>
      {request.summary && <p className="mt-4 whitespace-pre-wrap text-sm leading-relaxed text-foreground">{request.summary}</p>}
      {request.source && <p className="mt-2 text-xs text-fg-3">Source: {request.source.label}</p>}
      <div className="mt-3">
        <ApprovalLinks request={request} />
      </div>
      <div className="mt-6">
        <TriageReviewPanel key={request.id} request={request} />
      </div>
      <div className="mt-8">
        <RequestHistory history={request.history} title="Activity" />
      </div>
    </article>
  );
};
