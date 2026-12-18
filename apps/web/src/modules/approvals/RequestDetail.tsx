import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';
import { SERVICE_META, type RequestView } from './requestsTypes';
import { RequestStatusBadges, ServiceIcon } from './requestVisuals';
import { ApprovalLinks } from './ApprovalLinks';
import { ApprovalChain } from './ApprovalChain';
import { ApprovalReviewPanel } from './ApprovalReviewPanel';
import { TriageReviewPanel } from './TriageReviewPanel';
import { SubmittedPanel } from './SubmittedPanel';
import { RequestOutcome } from './RequestOutcome';
import { RequestHistory } from './RequestHistory';

export const RequestDetail: React.FC<{
  request: RequestView;
  mode: 'review' | 'submitted';
  onBack?: () => void;
}> = ({ request, mode, onBack }) => {
  const { getUserById, users, teams, projects } = useAchilles();
  const reporter = users.find((u) => u.id === request.reporterId) ?? getUserById(request.reporterId);
  const team = request.teamId ? teams.find((t) => t.id === request.teamId) : undefined;
  const project = request.projectId
    ? projects.find((p) => p.id === request.projectId)
    : undefined;
  const destination =
    request.kind === 'feedback'
      ? `${request.productLabel ?? 'Product'} Discovery`
      : request.kind === 'approval'
        ? SERVICE_META[request.service].destination
        : team?.name ?? 'General triage';

  return (
    <div className="min-h-0">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-border bg-background/95 px-4 py-3 backdrop-blur sm:px-6">
        {onBack && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="lg:hidden -ml-1"
            aria-label="Back to list"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </Button>
        )}
        <ServiceIcon service={request.service} size="sm" />
        <span className="font-mono text-xs font-semibold tabular-nums text-fg-2">
          {request.code}
        </span>
        <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-fg-2">
          {SERVICE_META[request.service].shortLabel}
        </span>
        {request.version > 1 && (
          <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium tabular-nums text-fg-2">
            v{request.version}
          </span>
        )}
        <RequestStatusBadges view={request} className="ml-auto" />
      </div>

      <div className="mx-auto max-w-3xl space-y-6 px-4 pb-24 pt-5 sm:px-6">
        <section aria-label="Request details" className="space-y-3">
          <div>
            <h2 className="text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground">
              {request.title}
            </h2>
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-3">
              <span className="inline-flex items-center gap-1.5">
                <UserAvatar user={reporter} size="xs" />
                <span className="text-fg-2">{reporter.name}</span>
              </span>
              <span>· {request.submittedAt}</span>
              <span>· {destination}</span>
              {project && <span>· {project.name}</span>}
              {request.inFocus && (
                <span className="cal-tone-blue inline-flex items-center rounded-full bg-[var(--ce-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ce-text)]">
                  In focus
                </span>
              )}
            </div>
          </div>
          {request.amount && (
            <div className="inline-flex flex-col rounded-lg border border-border bg-card px-3.5 py-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-fg-3">
                {request.service === 'leave' ? 'Dates / scope' : 'Amount / scope'}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                {request.amount}
              </span>
            </div>
          )}
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg-2">
            {request.summary}
          </p>
          {request.source && (
            <p className="text-xs text-fg-3">Source: {request.source.label}</p>
          )}
          <ApprovalLinks request={request} />
        </section>

        {request.approval && <ApprovalChain request={request} />}

        {mode === 'submitted' ? (
          <SubmittedPanel key={`${request.id}:${request.version}`} request={request} />
        ) : request.kind === 'approval' ? (
          <ApprovalReviewPanel request={request} />
        ) : request.kind === 'triage' ? (
          <TriageReviewPanel key={request.id} request={request} />
        ) : (
          <RequestOutcome request={request} />
        )}

        <RequestHistory history={request.history} />
      </div>
    </div>
  );
};
