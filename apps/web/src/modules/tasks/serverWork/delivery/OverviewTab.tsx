import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, CalendarDays, ShieldAlert, Wallet } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { createWorkDeliveryClient } from '../../../../api/clients/work/delivery';
import { createWorkItemsClient, type WorkItemSummary } from '../../../../api/clients/work/items';
import { formatDate } from '../../deliveryWork/dates';
import { sentenceCase, todayIsoLocal } from '../items/labels';
import type { ServerDeliveryProps } from '../contract';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { readable, useLiveRefresh } from '../liveRefresh';
import { collectWorkPages } from '../pages';
import {
  formatMoney,
  healthLabel,
  healthTone,
  reasonLabel,
  reasonTab,
  useActiveDirectory,
  useDeliveryActor,
} from './logic';
import { Badge, Empty, Loading, ProgressBar, QueryError, Section } from './ui';

const ITEM_REASONS = new Set(['overdue_task', 'blocked_task', 'due_after_publish', 'target_exceeded']);

function attentionItems(rows: WorkItemSummary[], targetOn?: string | null) {
  return rows.filter(row => {
    const open = row.category !== 'done' && row.category !== 'declined';
    if (!open) return false;
    if (row.dueOn && row.dueOn < todayIsoLocal()) return true;
    if (row.isBlocked) return true;
    if (row.dueOn && row.publishOn && row.dueOn > row.publishOn) return true;
    if (targetOn) {
      const latest = [row.dueOn, row.publishOn].filter(Boolean).sort().at(-1);
      if (latest && latest > targetOn) return true;
    }
    return false;
  }).slice(0, 5);
}

export function OverviewTab({ project, open }: Pick<ServerDeliveryProps, 'project' | 'open'>) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const live = useLiveRefresh('page', cache);
  const delivery = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const itemsClient = createWorkItemsClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const directory = useActiveDirectory();
  const canReadBudget = !actor.isGuest && (project.budgetAccess === 'read' || project.budgetAccess === 'manage');

  const controls = useQuery({
    ...live,
    queryKey: ['work', scope, 'controls', project.id],
    queryFn: ({ signal }) => delivery.getControls(project.id, signal),
    retry: false,
  }, cache);
  const reasons = controls.data?.healthReasons ?? [];
  const showItems = Boolean(controls.data && reasons.some(reason => ITEM_REASONS.has(reason)));
  const work = useQuery({
    ...live,
    queryKey: ['work', scope, 'project', project.id, 'attentionItems'],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => itemsClient.listWorkItems({ projectId: project.id, cursor }, signal),
      signal,
    ),
    enabled: showItems,
    retry: false,
  }, cache);

  if (controls.isPending) return <div className="p-4 md:px-6"><Loading>Loading project overview…</Loading></div>;
  if (controls.isError) {
    return (
      <div className="p-4 md:px-6">
        <QueryError label="Couldn’t load project controls." error={controls.error} retry={() => controls.refetch()} />
      </div>
    );
  }
  const data = controls.data;
  const health = data.health;
  const targetOn = data.targetOn ?? project.targetOn ?? null;
  const baseline = data.baselineTargetOn ?? project.baselineTargetOn ?? null;
  const visibleReasons = reasons.filter(reason => reason !== 'budget_overrun' || canReadBudget);
  const attention = attentionItems(readable(work) ?? [], targetOn);
  const leadName = directory.nameOf(project.leadId);

  return (
    <div className="grid min-w-0 gap-x-6 px-4 pb-6 md:px-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        <Section
          title="Delivery health"
          aside={<Badge tone={healthTone(health)}>{healthLabel(health)}</Badge>}
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
            <span className="inline-flex min-w-0 items-center gap-2">
              <span className="text-fg-3">Deliverables</span>
              <ProgressBar
                done={data.deliverableDone}
                total={data.deliverableTotal}
                label={`${data.deliverableDone} of ${data.deliverableTotal} deliverables done`}
              />
            </span>
            <span className="text-fg-2">
              {data.deliverableTotal > 0
                ? `${Math.round((data.deliverableDone / data.deliverableTotal) * 100)}% complete`
                : 'No deliverables yet'}
            </span>
            {canReadBudget && data.budget && (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-fg-2">
                <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="tabular-nums">{formatMoney(data.budget.remaining)}</span>
                <span className="text-fg-3">{data.budget.isOverrun ? 'overrun' : 'remaining'}</span>
              </span>
            )}
          </div>
          {visibleReasons.length > 0 ? (
            <ul className="space-y-1.5" aria-label="Health reasons">
              {visibleReasons.map(reason => {
                const tab = reasonTab(reason);
                const isBudget = reason === 'budget_overrun';
                return (
                  <li key={reason} className="flex min-w-0 items-start gap-2 text-sm">
                    {reason === 'high_risk' || isBudget
                      ? <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                      : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />}
                    <button
                      type="button"
                      onClick={() => open({ kind: 'project', id: project.id, tab })}
                      className="min-w-0 text-left text-fg-2 underline decoration-border underline-offset-2 hover:text-foreground"
                    >
                      {reasonLabel(reason)}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-fg-2">No active delivery risks reported.</p>
          )}
          {data.openHighRiskCount > 0 && (
            <p className="text-xs text-fg-3">
              {data.openHighRiskCount} open high-severity risk{data.openHighRiskCount === 1 ? '' : 's'}.{' '}
              <button type="button" className="underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'controls' })}>
                Open risk register
              </button>
            </p>
          )}
        </Section>

        {showItems && (
          <Section
            title="Needs attention"
            aside={
              <button type="button" className="inline-flex items-center gap-1 text-xs text-fg-2 hover:text-foreground"
                onClick={() => open({ kind: 'project', id: project.id, tab: 'work' })}>
                View work <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            }
          >
            {work.isPending && <Loading>Loading attention items…</Loading>}
            {work.isError && (
              <QueryError label="Attention items are unavailable." error={work.error} retry={() => work.refetch()} />
            )}
            {work.isSuccess && attention.length === 0 && (
              <Empty>No open work matches the reported attention reasons.</Empty>
            )}
            {attention.length > 0 && (
              <ul className="divide-y divide-border border-y border-border">
                {attention.map(item => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => open({ kind: 'item', id: item.id })}
                      className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-2.5 text-left hover:bg-muted/50"
                    >
                      <span className="text-xs tabular-nums text-fg-3">{item.key}</span>
                      <span className="min-w-0 flex-1 break-words text-sm text-foreground">{item.title}</span>
                      {item.isBlocked && <Badge tone="orange">Blocked</Badge>}
                      {item.dueOn && item.dueOn < todayIsoLocal() && <Badge tone="red">Overdue {formatDate(item.dueOn)}</Badge>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        {data.pendingHandoverId && (
          <Section title="Handover">
            <p className="text-sm text-fg-2">A handover package is waiting for the designated recipient.</p>
            <button type="button" className="text-sm text-link hover:underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'handover' })}>
              Open handover
            </button>
          </Section>
        )}
      </div>

      <aside className="min-w-0 space-y-3 py-4 lg:border-l lg:border-border lg:pl-6">
        <h2 className="flex min-h-8 items-center text-sm font-semibold text-foreground">Project details</h2>
        <dl className="space-y-2 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-fg-3">Lead</dt>
            <dd className="min-w-0 break-words text-foreground">{leadName}</dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-fg-3">Original baseline</dt>
            <dd className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
              <CalendarDays className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
              {baseline ? formatDate(baseline) : 'Not set'}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-fg-3">Current target</dt>
            <dd className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
              <CalendarDays className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
              {targetOn ? formatDate(targetOn) : 'Not set'}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-fg-3">Project state</dt>
            <dd className="text-foreground">{sentenceCase(data.state)}</dd>
          </div>
        </dl>
        <p className="break-words text-sm leading-relaxed text-fg-2">
          {project.description || 'No project brief yet.'}
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" className="text-xs text-link hover:underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'controls' })}>
            Open controls
          </button>
          <button type="button" className="text-xs text-link hover:underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'sprints' })}>
            Open sprints
          </button>
          <button type="button" className="text-xs text-link hover:underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'handover' })}>
            Open handover
          </button>
        </div>
      </aside>
    </div>
  );
}
