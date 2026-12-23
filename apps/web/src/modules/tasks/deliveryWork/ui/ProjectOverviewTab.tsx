import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarDays,
  Check,
  Circle,
  ExternalLink,
} from 'lucide-react';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { formatDate } from '../dates';
import {
  getApproval,
  isApprovalTask,
  isItemDone,
  itemKeyLabel,
} from '../items';
import { computeReadiness, computeTeamProgress } from '../health';
import { linkedProductKeys } from '../permissions';
import {
  AvatarName,
  Badge,
  EmptyState,
  GhostButton,
  ProgressBar,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
} from './shared';
import type { ProjectTabProps } from './context';
import { TeamIcon } from '../../workTeams/TeamIcon';

export const ProjectOverviewTab: React.FC<ProjectTabProps> = (tab) => {
  const {
    props,
    project,
    scopedItems,
    allItems,
    delivery,
    users,
    orgTeams,
    health,
    onNavigateTab,
  } = tab;
  const openDeliverables = health.deliverables.filter((item) => !isItemDone(item, delivery));
  const userById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const lead = userById.get(project.leadId);
  const teamRows = computeTeamProgress(allItems, project.id, delivery, orgTeams);
  const products = linkedProductKeys(props.teams, project.id).map((key) => ({
    key,
    name: props.teams.contexts.find((context) => context.key === key)?.name ?? key.slice('product:'.length),
  }));
  const brief = delivery.scope.brief ?? project.description;
  const outcome = delivery.outcome;
  const members = [...new Set([project.leadId, ...project.memberIds])]
    .map((id) => userById.get(id))
    .filter((user): user is NonNullable<typeof user> => Boolean(user));

  const waitingItems = openDeliverables.filter((item) => {
    const readiness = computeReadiness(item, allItems, delivery, project.id);
    return !readiness.ready;
  });
  const nextUp = openDeliverables
    .filter((item) => !waitingItems.some((waiting) => waiting.id === item.id))
    .slice(0, 4);
  const approvals = scopedItems.filter((item) => isApprovalTask(item, delivery)).map((item) => ({
    item,
    approval: getApproval(item, delivery),
  }));

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        {health.visibleCauses.length > 0 && (
          <SurfaceSection>
            <SectionHeading
              aside={
                <Badge tone="orange">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {health.visibleCauses.length} cause{health.visibleCauses.length === 1 ? '' : 's'}
                </Badge>
              }
            >
              Delivery checks
            </SectionHeading>
            <ul className="space-y-1.5">
              {health.visibleCauses.map((cause, index) => (
                <li key={`${cause.kind}-${cause.itemId ?? index}`} className="text-sm cal-tone-orange text-[var(--ce-text)]">
                  {cause.itemId ? (
                    <button
                      type="button"
                      onClick={() => props.open({ kind: 'item', id: cause.itemId! })}
                      className="text-left underline decoration-[var(--ce-bar)]/50 underline-offset-2 hover:decoration-[var(--ce-bar)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {cause.label}
                    </button>
                  ) : (
                    <span>{cause.label}</span>
                  )}
                </li>
              ))}
            </ul>
          </SurfaceSection>
        )}

        <SurfaceSection>
          <SectionHeading
            aside={
              <GhostButton onClick={() => onNavigateTab('work')}>
                View work
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </GhostButton>
            }
          >
            {waitingItems.length > 0 ? 'Waiting on prerequisites' : openDeliverables.length > 0 ? 'Next up' : 'Delivery'}
          </SectionHeading>
          {openDeliverables.length === 0 && health.deliverables.length === 0 ? (
            <EmptyState
              action={<SecondaryButton onClick={() => onNavigateTab('work')}>Add work</SecondaryButton>}
            >
              No deliverables yet. Add a task or start from the Work tab.
            </EmptyState>
          ) : openDeliverables.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-3">
              <p className="text-sm text-foreground">All deliverables are complete. Review the handover package.</p>
              <SecondaryButton onClick={() => onNavigateTab('controls')}>Go to closeout</SecondaryButton>
            </div>
          ) : (
            <div className="space-y-2">
              {(waitingItems.length > 0 ? waitingItems.slice(0, 3) : nextUp).map((item) => {
                const readiness = computeReadiness(item, allItems, delivery, project.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => props.open({ kind: 'item', id: item.id })}
                    className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">{item.title}</span>
                      <span className="block text-xs text-fg-3">
                        {itemKeyLabel(item)} · Due {formatDate(item.dueDate)}
                      </span>
                    </span>
                    {!readiness.ready && (
                      <span className="text-xs text-[var(--ce-text)] cal-tone-orange">
                        {readiness.reasons.join('; ')}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </SurfaceSection>

        <SurfaceSection>
          <SectionHeading
            aside={<span className="text-xs text-fg-3">Deliverables count once; team subtasks may overlap.</span>}
          >
            Team progress
          </SectionHeading>
          {teamRows.length === 0 ? (
            <EmptyState>Add work to bring a team into the project.</EmptyState>
          ) : (
            <div className="divide-y divide-border border-y border-border">
              {teamRows.map((row) => (
                <div key={row.key} className="flex flex-wrap items-center gap-3 py-2.5">
                  <span className="inline-flex min-w-28 flex-1 items-center gap-2 text-sm text-foreground">
                    <TeamIcon name={row.label} className="h-3.5 w-3.5" />
                    <span className="truncate font-medium">{row.label}</span>
                  </span>
                  <ProgressBar
                    done={row.done}
                    total={row.total}
                    pct={row.pct}
                    label={`${row.label}: ${row.done} of ${row.total} items done`}
                  />
                  <span className="min-w-0 basis-full truncate text-xs text-fg-3 md:max-w-[220px] md:basis-auto">
                    {row.items.find((item) => !isItemDone(item, delivery))?.title ?? 'Complete'}
                  </span>
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-fg-3">
            Project progress: {health.progress.done}/{health.progress.total}
            {health.progress.total === 0 ? ' (Planning)' : ` (${health.progress.pct}%)`}.
          </p>
        </SurfaceSection>

        {approvals.length > 0 && (
          <SurfaceSection>
            <SectionHeading aside={<GhostButton onClick={() => onNavigateTab('work')}>Review approvals</GhostButton>}>
              Approvals
            </SectionHeading>
            <div className="space-y-2">
              {approvals.map(({ item, approval }) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => props.open({ kind: 'item', id: item.id })}
                  className="flex w-full flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="min-w-0 flex-1 text-sm text-foreground">{item.title}</span>
                  <Badge tone={approval?.status === 'approved' ? 'green' : approval?.status === 'rejected' ? 'red' : 'orange'}>
                    {approval?.status === 'approved'
                      ? 'Approved'
                      : approval?.status === 'changes_requested'
                        ? 'Needs changes'
                        : approval?.status === 'rejected'
                          ? 'Rejected'
                          : 'In review'}
                  </Badge>
                </button>
              ))}
            </div>
          </SurfaceSection>
        )}
      </div>

      <aside className="min-w-0 space-y-4 py-4 lg:border-l lg:border-border lg:pl-5">
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">Project details</h2>
            <GhostButton onClick={() => onNavigateTab('scope')}>Edit scope</GhostButton>
          </div>
          <p className="text-sm leading-relaxed text-fg-2">{brief || 'Scope to be confirmed.'}</p>
          <dl className="space-y-2 text-[13px]">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-3">Lead</dt>
              <dd className="min-w-0">
                <AvatarName user={lead} fallback="No lead" />
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-3">Target date</dt>
              <dd className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
                <CalendarDays className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                {formatDate(delivery.targetDate)}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="text-fg-3">Products</dt>
              <dd className="flex min-w-0 flex-wrap justify-end gap-1.5">
                {products.length === 0 ? (
                  <span className="text-fg-2">Independent</span>
                ) : (
                  products.map((product) => (
                    <button
                      key={product.key}
                      type="button"
                      onClick={() =>
                        props.open({
                          kind: 'product',
                          id: product.key.slice('product:'.length),
                          tab: 'overview',
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-xs text-foreground hover:bg-brand-soft-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {product.name}
                      <ExternalLink className="h-3 w-3 text-fg-3" aria-hidden="true" />
                    </button>
                  ))
                )}
              </dd>
            </div>
            {members.length > 0 && (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-fg-3">Members</dt>
                <dd className="flex items-center -space-x-1.5">
                  {members.slice(0, 6).map((member) => (
                    <span key={member.id} title={member.name} className="ring-2 ring-background rounded-full">
                      <UserAvatar user={member} size="xs" />
                    </span>
                  ))}
                  {members.length > 6 && <span className="pl-2 text-xs text-fg-3">+{members.length - 6}</span>}
                </dd>
              </div>
            )}
          </dl>
        </section>

        <section className="space-y-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">Milestones</h2>
            <GhostButton onClick={() => onNavigateTab('timeline')}>Open timeline</GhostButton>
          </div>
          {delivery.milestones.length === 0 ? (
            <p className="text-xs text-fg-3">No milestones recorded.</p>
          ) : (
            <ul className="space-y-1.5">
              {delivery.milestones.map((milestone) => (
                <li key={milestone.id} className="flex items-center gap-2 text-[13px]">
                  {milestone.done ? (
                    <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                  ) : (
                    <Circle className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                  )}
                  <span className={milestone.done ? 'min-w-0 flex-1 truncate text-fg-3' : 'min-w-0 flex-1 truncate text-foreground'}>
                    {milestone.title}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{formatDate(milestone.date)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="space-y-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">Success metric</h2>
            <GhostButton onClick={() => onNavigateTab('results')}>Open results</GhostButton>
          </div>
          {outcome.label ? (
            <>
              <p className="text-[13px] text-fg-2">{outcome.label}</p>
              <p className="text-xs tabular-nums text-fg-3">
                {outcome.baseline}
                {outcome.unit === '%' ? '%' : ''} → {outcome.target}
                {outcome.unit === '%' ? '%' : ''}
                {outcome.actual !== null
                  ? ` · Actual ${outcome.actual}${outcome.unit === '%' ? '%' : ''}`
                  : ` · Review ${formatDate(outcome.reviewDate)}`}
              </p>
            </>
          ) : (
            <p className="text-xs text-fg-3">Define the result this project should achieve in Results.</p>
          )}
        </section>

        <section className="space-y-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">Closeout</h2>
            <GhostButton onClick={() => onNavigateTab('controls')}>Open controls</GhostButton>
          </div>
          <p className="text-xs text-fg-3">
            {delivery.status === 'accepted'
              ? `Accepted by ${userById.get(delivery.handover.decidedBy ?? '')?.name ?? delivery.handover.receiverId}.`
              : delivery.handover.status === 'submitted'
                ? 'Handover submitted and waiting for the receiver.'
                : delivery.handover.status === 'returned'
                  ? 'Handover returned for changes.'
                  : 'Complete deliverables and approvals, then submit the handover package.'}
          </p>
          <p className="text-xs text-fg-3">
            Lead: {lead?.name ?? 'No lead'} · Target {formatDate(delivery.targetDate)}
          </p>
        </section>
      </aside>
    </div>
  );
};
