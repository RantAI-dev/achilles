import React from 'react';
import { ArrowLeft, ArrowUpRight, CheckCircle2, CircleAlert, Clock, Lock, XCircle } from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import type { RequestStep, WorkRequest } from '../../../api/clients/work/delivery';
import type { WorkProject, WorkTeamSummary } from '../../../api/clients/work/contexts';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import {
  RequestStatusBadges,
  ServiceIcon,
  InitialsAvatar,
  InfoNotice,
  personName,
  projectName,
  teamName,
} from './shared';
import {
  answerEntries,
  answerObject,
  answerText,
  formatTimestamp,
  groupStepsByRevision,
  hasFulfillmentTask,
  humanize,
  metaForServiceId,
  stepAuthorityLabel,
  stepStatusLabel,
  stepStatusTone,
} from './model';
import type { ActorInfo } from './permissions';
import { TriagePanel } from './TriagePanel';
import { ApprovalDecisionPanel } from './ApprovalDecisionPanel';
import { ResubmitPanel } from './ResubmitPanel';
import { FulfillmentPanel } from './FulfillmentPanel';
import type { RequestDirectoryState } from './data';

function reasonHeading(request: WorkRequest): string {
  if (request.decisionStatus === 'declined') return 'Declined';
  if (request.decisionStatus === 'changes_requested') return 'Changes requested';
  if (request.serviceId === 'work_request' && request.decisionStatus === 'pending') return 'Queue note';
  return 'Decision note';
}

function StepRow({
  step,
  actor,
  people,
  teams,
}: {
  step: RequestStep;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  teams: readonly WorkTeamSummary[];
}) {
  const approverText = step.approverId
    ? personName(step.approverId, people, actor)
    : step.teamId
      ? `${teamName(step.teamId, [...teams])} team lead`
      : stepAuthorityLabel(step);
  const tone = stepStatusTone(step.status);
  const Icon = step.status === 'approved'
    ? CheckCircle2
    : step.status === 'declined'
      ? XCircle
      : step.status === 'pending'
        ? Clock
        : Lock;
  return (
    <li className="flex items-start gap-3 px-3.5 py-3">
      <span
        className={cn(
          tone,
          'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--ce-bg)] text-[var(--ce-text)]',
        )}
        aria-hidden="true"
      >
        <Icon className="h-3.5 w-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-foreground">{step.name}</p>
          <span className={cn(tone, 'text-xs font-medium text-[var(--ce-text)]')}>
            {stepStatusLabel(step.status)}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-fg-3">{approverText}</p>
        {step.decidedBy && (
          <p className="mt-1 text-xs text-fg-2">
            {step.status === 'approved' ? 'Approved' : step.status === 'declined' ? 'Declined' : 'Updated'} by{' '}
            {personName(step.decidedBy, people, actor)}
            {step.decidedAt ? ` · ${formatTimestamp(step.decidedAt)}` : ''}
          </p>
        )}
        {step.reason && (
          <p className="mt-1 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-fg-2">{step.reason}</p>
        )}
      </div>
    </li>
  );
}

function ResultSection({
  request,
  actor,
  people,
  teams,
  projects,
  onOpenItem,
}: {
  request: WorkRequest;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  teams: readonly WorkTeamSummary[];
  projects: readonly WorkProject[];
  onOpenItem: (id: string) => void;
}) {
  const service = metaForServiceId(request.serviceId);
  const resultId = request.resultItemId;
  const resultVisible = Boolean(resultId && request.hasResultAccess);
  const duplicate = request.decisionStatus === 'duplicate';
  const acceptedWork = request.serviceId === 'work_request' && request.decisionStatus === 'approved';
  const fulfillmentStarted = hasFulfillmentTask(request.serviceId) &&
    request.decisionStatus === 'approved' &&
    (request.fulfillmentStatus === 'in_progress' || request.fulfillmentStatus === 'resolved');
  const leaveResolved = request.serviceId === 'time_off' && request.decisionStatus === 'approved';
  const feedback = request.serviceId === 'product_feedback';

  const redactedReason = duplicate
    ? 'Marked duplicate of existing work you can’t access.'
    : acceptedWork
      ? 'Accepted. The resulting work is in a workspace you don’t have access to.'
      : fulfillmentStarted
        ? 'The fulfillment task is in a workspace you don’t have access to.'
        : null;

  const linkLabel = duplicate
    ? 'Open work item'
    : fulfillmentStarted
      ? 'Open fulfillment task'
      : 'Open work item';
  const cardLabel = duplicate
    ? 'Duplicate of existing work'
    : fulfillmentStarted
      ? 'Fulfillment task'
      : acceptedWork
        ? 'Accepted work item'
        : 'Resulting work';

  return (
    <section aria-label="Request outcome" className="space-y-3">
      {request.decisionReason && (
        <p className="rounded-md bg-muted/40 px-3 py-2 text-sm leading-relaxed text-fg-2">
          <span className="font-medium text-foreground">{reasonHeading(request)}:</span>{' '}
          {request.decisionReason}
        </p>
      )}
      {request.reviewerId && (
        <p className="text-xs text-fg-3">
          Reviewed by {personName(request.reviewerId, people, actor)}
        </p>
      )}
      {request.sourceKind && (
        <p className="text-xs text-fg-3">
          Source: {humanize(request.sourceKind)}
          {request.sourceId ? ` · ${request.sourceId}` : ''}
        </p>
      )}
      {leaveResolved && (
        <InfoNotice>Resolved on approval. No work item or delivery task was created.</InfoNotice>
      )}
      {feedback && (
        <InfoNotice>
          {answerText(answerObject(request.answers), 'productName') || 'Product'} Discovery
          {request.decisionStatus === 'approved' ? ' recorded the evidence.' : ' records the evidence.'}
          {' '}No work item or delivery promise is created.
        </InfoNotice>
      )}
      {resultVisible && resultId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5">
          <div className="min-w-0">
            <p className="text-xs text-fg-3">{cardLabel}</p>
            <p className="truncate text-sm font-medium text-foreground">
              {request.resultItemKey ? `${request.resultItemKey} · ` : ''}
              {request.title}
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenItem(resultId)} className="max-sm:min-h-11">
            {linkLabel}
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      )}
      {!resultVisible && redactedReason && <InfoNotice>{redactedReason}</InfoNotice>}
      {service.id === 'other' && request.decisionStatus === 'pending' && (
        <InfoNotice>This service is handled by a server workflow that is not enabled in this view.</InfoNotice>
      )}
      {projectName(request.projectId, [...projects]) && (
        <p className="text-xs text-fg-3">Project: {projectName(request.projectId, [...projects])}</p>
      )}
      {request.destinationTeamId && (
        <p className="text-xs text-fg-3">Destination: {teamName(request.destinationTeamId, [...teams])}</p>
      )}
      {service.id !== 'other' && request.decisionStatus === 'pending' && !request.decisionReason && (
        <p className="sr-only">{service.label} pending</p>
      )}
    </section>
  );
}

export const RequestDetail: React.FC<{
  request: WorkRequest;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  directory: RequestDirectoryState;
  projects: readonly WorkProject[];
  teams: readonly WorkTeamSummary[];
  canTriage: boolean;
  canFulfill: boolean;
  contextsFailed: boolean;
  retryContexts: () => void;
  onBack: () => void;
  onUpdated: (request: WorkRequest) => void;
  onOpenItem: (id: string) => void;
}> = ({
  request,
  actor,
  people,
  directory,
  projects,
  teams,
  canTriage,
  canFulfill,
  contextsFailed,
  retryContexts,
  onBack,
  onUpdated,
  onOpenItem,
}) => {
  const service = metaForServiceId(request.serviceId);
  const reporter = personName(request.reporterId, people, actor);
  const answers = answerEntries(request.answers);
  const revisions = groupStepsByRevision(request.steps);
  const project = projectName(request.projectId, [...projects]);
  const destination = request.serviceId === 'work_request'
    ? (request.destinationTeamId ? teamName(request.destinationTeamId, [...teams]) : 'General triage')
    : request.serviceId === 'product_feedback'
      ? (answerText(answerObject(request.answers), 'productName') || service.destination)
      : service.destination;
  const isPendingWork = request.serviceId === 'work_request' && request.decisionStatus === 'pending';
  const isPendingFormal = request.serviceId !== 'work_request' && request.serviceId !== 'product_feedback' &&
    request.decisionStatus === 'pending';
  const needsRevision = request.decisionStatus === 'changes_requested';
  const showTriage = isPendingWork;
  const showApproval = isPendingFormal;

  return (
    <div className="min-h-0">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-border bg-background/95 px-4 py-3 backdrop-blur sm:px-6">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="lg:hidden -ml-1 max-sm:min-h-11"
          aria-label="Back to list"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back
        </Button>
        <ServiceIcon serviceId={request.serviceId} size="sm" />
        <span className="font-mono text-xs font-semibold tabular-nums text-fg-2">{request.requestNumber}</span>
        <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-fg-2">
          {service.shortLabel}
        </span>
        <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium tabular-nums text-fg-2">
          v{request.version}
        </span>
        <RequestStatusBadges request={request} className="ml-auto" />
      </div>

      <div className="mx-auto max-w-3xl space-y-6 px-4 pb-24 pt-5 sm:px-6">
        <section aria-label="Request details" className="space-y-3">
          <div>
            <h2 className="text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground">{request.title}</h2>
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-3">
              <span className="inline-flex items-center gap-1.5">
                <InitialsAvatar name={reporter} />
                <span className="text-fg-2">{reporter}</span>
              </span>
              <span>· {formatTimestamp(request.createdAt)}</span>
              <span>· {destination}</span>
              {project && <span>· {project}</span>}
              <span>· Priority {humanize(request.priority)}</span>
            </div>
          </div>
          {request.description && (
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg-2">{request.description}</p>
          )}
          {answers.length > 0 && (
            <dl className="grid gap-2 rounded-lg border border-border bg-card px-3.5 py-3 sm:grid-cols-2">
              {answers.map((entry) => (
                <div key={entry.key} className="min-w-0">
                  <dt className="text-[11px] font-medium uppercase tracking-wider text-fg-3">{entry.label}</dt>
                  <dd className="mt-0.5 break-words text-sm text-foreground">{entry.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>

        {revisions.length > 0 && (
          <section aria-label="Approval chain" className="space-y-3">
            <div>
              <h3 className="text-[13px] font-semibold text-foreground">Approval chain</h3>
              <p className="mt-0.5 text-xs text-fg-3">
                Decisions apply to the current version. Earlier revisions stay in history.
              </p>
            </div>
            {revisions.map((group) => {
              const current = group.revision === request.revision;
              return (
                <div key={group.revision}>
                  <div className="mb-1.5 flex items-center gap-2">
                    <h4 className="text-xs font-semibold text-fg-2">Revision {group.revision}</h4>
                    {current ? (
                      <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand-text">Current</span>
                    ) : (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-fg-3">Earlier</span>
                    )}
                  </div>
                  <ol className="divide-y divide-border rounded-lg border border-border bg-card">
                    {group.steps.map((step) => (
                      <StepRow key={step.id} step={step} actor={actor} people={people} teams={teams} />
                    ))}
                  </ol>
                </div>
              );
            })}
          </section>
        )}

        {contextsFailed && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs text-fg-2">
            <span className="flex items-center gap-1.5">
              <CircleAlert className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
              Team and project details could not be loaded; reviewer actions may be limited.
            </span>
            <button type="button" onClick={retryContexts} className="font-medium text-primary underline">Retry</button>
          </div>
        )}

        <ResultSection
          request={request}
          actor={actor}
          people={people}
          teams={teams}
          projects={projects}
          onOpenItem={onOpenItem}
        />

        {showTriage && (
          <TriagePanel
            key={request.id}
            request={request}
            actor={actor}
            canTriage={canTriage}
            directory={directory}
            projects={projects}
            teams={teams}
            onUpdated={onUpdated}
          />
        )}
        {showApproval && (
          <ApprovalDecisionPanel
            key={request.id}
            request={request}
            actor={actor}
            people={people}
            contexts={{ projects, teams }}
            onUpdated={onUpdated}
          />
        )}
        {needsRevision && (
          <ResubmitPanel
            key={request.id}
            request={request}
            actor={actor}
            people={people}
            onUpdated={onUpdated}
          />
        )}
        {request.decisionStatus === 'approved' && hasFulfillmentTask(request.serviceId) && (
          <FulfillmentPanel
            key={request.id}
            request={request}
            actor={actor}
            canFulfill={canFulfill}
            directory={directory}
            projects={projects}
            teams={teams}
            onUpdated={onUpdated}
          />
        )}
      </div>
    </div>
  );
};
