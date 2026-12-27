import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock3,
  LayoutDashboard,
  Plus,
  Target,
  Users,
} from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canViewProject } from '../../../../lib/permissions';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import type { UserProfile } from '../../../../types/achilles';
import {
  AvatarName,
  Badge,
  HealthBadge,
  ProgressBar,
  SurfaceSection,
  EmptyState,
  PrimaryButton,
  GhostButton,
} from './shared';
import type { DeliverySurfaceProps } from '../../workSurface';
import { formatDate, formatDateLong, todayOr } from '../dates';
import { defaultDelivery } from '../defaults';
import { computeProjectHealth, type ProjectHealth } from '../health';
import { computeObjectives, computeWorkload, type WorkloadGroup } from '../workload';
import { getProjectAccess, linkedProductKeys } from '../permissions';
import { personaKeyFor, useDeliveryStore } from '../store';
import { useDeliveryRunner } from '../runner';
import type { PortfolioTab, ProjectDeliveryState } from '../types';
import { NewProjectDialog } from './NewProjectDialog';

function normalizeTab(tab?: string): PortfolioTab {
  const lower = (tab ?? '').toLowerCase();
  if (lower === 'objectives') return 'objectives';
  if (lower === 'workload') return 'workload';
  return 'projects';
}

export const PortfolioSurface: React.FC<DeliverySurfaceProps> = (props) => {
  const { currentUser, users, organization, teams: orgTeams } = useAchilles();
  const today = todayOr();
  const personaKey = personaKeyFor(organization.id, currentUser.id);
  useDeliveryRunner(personaKey);
  const personas = useDeliveryStore((state) => state.personas[personaKey]);
  const [tab, setTab] = useState<PortfolioTab>(() => normalizeTab(props.tab));
  const [showArchived, setShowArchived] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    if (props.tab) setTab(normalizeTab(props.tab));
  }, [props.tab]);

  const deliveryFor = (projectId: string, base: ProjectDeliveryState): ProjectDeliveryState =>
    personas?.[projectId] ?? base;

  const visibleProjects = useMemo(() => {
    const seen = new Set<string>();
    const out = [];
    for (const project of props.projects) {
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      if (!canViewProject(currentUser, project, orgTeams)) continue;
      out.push(project);
    }
    return out;
  }, [props.projects, currentUser, orgTeams]);

  const deliveries = useMemo(() => {
    const map = new Map<string, ProjectDeliveryState>();
    for (const project of visibleProjects) {
      map.set(project.id, deliveryFor(project.id, defaultDelivery(project, props.items, today)));
    }
    return map;
  }, [visibleProjects, props.items, personas, today]);

  const shownProjects = visibleProjects.filter(
    (project) => showArchived || (project.status !== 'archived' && deliveries.get(project.id)?.status !== 'archived')
  );

  const rows = shownProjects.map((project) => {
    const delivery = deliveries.get(project.id) ?? defaultDelivery(project, props.items, today);
    const context = props.teams.contexts.find((item) => item.key === `project:${project.id}`);
    const access = getProjectAccess(currentUser, project, orgTeams, context);
    const linked = linkedProductKeys(props.teams, project.id);
    const health = computeProjectHealth(project, props.items, delivery, {
      today,
      canReadBudget: access.canReadBudget,
      linkedProducts: linked,
    });
    return { project, delivery, health };
  });

  const fallbackDelivery = (projectId: string): ProjectDeliveryState => {
    const project = visibleProjects.find((candidate) => candidate.id === projectId);
    if (project) return deliveries.get(projectId) ?? defaultDelivery(project, props.items, today);
    const synthetic = {
      id: projectId,
      key: '',
      name: '',
      color: '#64748b',
      description: '',
      leadId: currentUser.id,
      memberIds: [],
      visibility: 'company' as const,
    };
    return defaultDelivery(synthetic, props.items, today);
  };

  const userById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const productContexts = props.teams.contexts.filter((context) => context.key.startsWith('product:'));
  const activeProjectIds = visibleProjects
    .filter((project) => deliveries.get(project.id)?.status !== 'archived' && project.status !== 'archived')
    .map((project) => project.id);
  const objectives = computeObjectives(
    productContexts,
    props.teams.productProjects,
    activeProjectIds,
    props.items,
    fallbackDelivery
  );
  const archivedIds = new Set(
    visibleProjects
      .filter(
        (project) => project.status === 'archived' || deliveries.get(project.id)?.status === 'archived'
      )
      .map((project) => project.id)
  );
  const workload = computeWorkload(
    props.items,
    users,
    archivedIds,
    fallbackDelivery,
    today
  );

  const isGuest = currentUser.orgRole === 'guest';

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 md:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <LayoutDashboard className="h-5 w-5 text-fg-2" aria-hidden="true" />
          <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">Portfolio</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <PrimaryButton
            onClick={() => setNewOpen(true)}
            disabled={isGuest}
            title={isGuest ? 'External guests cannot create projects.' : undefined}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New project
          </PrimaryButton>
        </div>
      </div>

      <div role="tablist" aria-label="Portfolio views" className="flex shrink-0 items-center gap-1 border-b border-border px-4 md:px-6">
        {([
          ['projects', 'Projects', LayoutDashboard],
          ['objectives', 'Objectives', Target],
          ['workload', 'Workload', Users],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={
              tab === key
                ? 'inline-flex h-10 items-center gap-1.5 border-b-2 border-foreground px-2.5 text-sm font-medium text-foreground'
                : 'inline-flex h-10 items-center gap-1.5 border-b-2 border-transparent px-2.5 text-sm text-fg-2 hover:text-foreground'
            }
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2 md:px-6">
        {tab === 'projects' && (
          <div className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 py-3">
              <p className="text-xs text-fg-3" aria-live="polite">
                {rows.length} project{rows.length === 1 ? '' : 's'}
              </p>
              <GhostButton onClick={() => setShowArchived((value) => !value)}>
                <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                {showArchived ? 'Hide archived' : 'Include archived'}
              </GhostButton>
            </div>
            {rows.length === 0 ? (
              <EmptyState
                action={
                  isGuest ? undefined : (
                    <PrimaryButton onClick={() => setNewOpen(true)}>New project</PrimaryButton>
                  )
                }
              >
                No projects yet. Create a project to start tracking delivery.
              </EmptyState>
            ) : (
              <div className="@container/portfolio divide-y divide-border border-y border-border" role="list" aria-label="Projects">
                {rows.map(({ project, delivery, health }) => {
                  const lead = userById.get(project.leadId);
                  return (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => props.open({ kind: 'project', id: project.id, tab: 'overview' })}
                      className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_16px] items-center gap-x-4 gap-y-2 py-3 text-left transition-colors @[720px]/portfolio:grid-cols-[minmax(180px,1fr)_112px_104px_136px_80px_16px] hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-foreground">{project.name}</span>
                          <span className="block text-xs text-fg-3">{project.key}</span>
                        </span>
                      </span>
                      <span className="order-last col-span-2 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 pl-5 @[720px]/portfolio:order-none @[720px]/portfolio:contents">
                        <span className="inline-flex w-[88px] shrink-0 items-center @[720px]/portfolio:w-auto">
                          <HealthBadge health={health.health as ProjectHealth} />
                        </span>
                        <span className="inline-flex w-[104px] shrink-0 items-center @[720px]/portfolio:w-auto">
                          <ProgressBar
                            done={health.progress.done}
                            total={health.progress.total}
                            label={`${project.name}: ${health.progress.done} of ${health.progress.total} deliverables done`}
                          />
                        </span>
                        <span className="hidden min-w-0 items-center sm:inline-flex">
                          {lead ? <UserAvatar user={lead} size="xs" /> : null}
                          <span className="ml-1.5 truncate text-xs text-fg-2">{lead?.name ?? 'No lead'}</span>
                        </span>
                        <span className="inline-flex min-w-20 items-center gap-1 text-xs tabular-nums text-fg-3">
                          <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
                          {formatDate(delivery.targetDate)}
                        </span>
                      </span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'objectives' && (
          <div className="min-w-0 py-2">
            <p className="py-2 text-xs text-fg-3">
              Objectives roll up unique deliverables across each product's linked projects.
            </p>
            {objectives.length === 0 ? (
              <EmptyState>No product objectives are available yet.</EmptyState>
            ) : (
              <div className="divide-y divide-border border-y border-border">
                {objectives.map((objective) => (
                  <button
                    key={objective.key}
                    type="button"
                    onClick={() =>
                      props.open({ kind: 'product', id: objective.key.slice('product:'.length), tab: 'overview' })
                    }
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 py-3 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="flex min-w-0 basis-full flex-1 items-center gap-2.5 sm:basis-[180px]">
                      <Target className="h-4 w-4 shrink-0 text-fg-2" aria-hidden="true" />
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-foreground">{objective.name}</span>
                        <span className="block text-xs text-fg-3">
                          {objective.projectIds.length} linked project{objective.projectIds.length === 1 ? '' : 's'}
                          {objective.archived ? ' · Archived' : ''}
                        </span>
                      </span>
                    </span>
                    <ProgressBar
                      done={objective.done}
                      total={objective.total}
                      label={`${objective.name}: ${objective.done} of ${objective.total} deliverables done`}
                    />
                    <ChevronRight className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'workload' && (
          <WorkloadView
            workload={workload}
            expanded={expanded}
            onToggle={(key) => setExpanded((current) => (current === key ? null : key))}
            userById={userById}
            openItem={(id) => props.open({ kind: 'item', id })}
          />
        )}
      </div>

      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} surface={props} />
    </div>
  );
};

const WorkloadRow: React.FC<{
  group: WorkloadGroup;
  rowKey: string;
  expanded: boolean;
  maxCount: number;
  onToggle: () => void;
  openItem: (id: string) => void;
}> = ({ group, rowKey, expanded, maxCount, onToggle, openItem }) => (
  <div className="border-b border-border last:border-b-0">
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 py-3 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      {expanded ? <ChevronDown className="h-4 w-4 text-fg-3" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 text-fg-3" aria-hidden="true" />}
      <span className="min-w-[160px] flex-1 text-sm font-medium text-foreground">{group.name}</span>
      <span className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-brand-soft-2 sm:block" aria-hidden="true">
        <span
          className="block h-full rounded-full bg-foreground/60"
          style={{ width: `${Math.min(100, (group.items.length / Math.max(1, maxCount)) * 100)}%` }}
        />
      </span>
      <span className="text-xs tabular-nums text-fg-2">{group.items.length} item{group.items.length === 1 ? '' : 's'}</span>
      {group.overdue.length > 0 && <Badge tone="red">{group.overdue.length} overdue</Badge>}
      {group.estimatedCount > 0 && (
        <span className="text-xs tabular-nums text-fg-2">
          {group.hours}h · {group.unestimatedCount} without estimate
        </span>
      )}
    </button>
    {expanded && (
      <div className="pb-3 pl-7">
        {group.items.map((item) => (
          <button
            key={`${rowKey}-${item.id}`}
            type="button"
            onClick={() => openItem(item.id)}
            className="flex w-full flex-wrap items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <span className="tabular-nums text-xs text-fg-3">{item.key ?? item.id}</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
            <span className={item.dueDate && item.dueDate < todayOr() ? 'text-xs text-[var(--ce-text)] cal-tone-red' : 'text-xs tabular-nums text-fg-3'}>
              {item.dueDate ? `Due ${formatDate(item.dueDate)}` : 'No due date'}
            </span>
          </button>
        ))}
      </div>
    )}
  </div>
);

const WorkloadView: React.FC<{
  workload: ReturnType<typeof computeWorkload>;
  expanded: string | null;
  onToggle: (key: string) => void;
  userById: Map<string, UserProfile>;
  openItem: (id: string) => void;
}> = ({ workload, expanded, onToggle, userById, openItem }) => {
  const undatedGroup: WorkloadGroup = {
    userId: null,
    name: 'Without a due date',
    items: [...workload.undated, ...workload.unassignedUndated],
    overdue: [],
    hours: 0,
    estimatedCount: 0,
    unestimatedCount: workload.undated.length + workload.unassignedUndated.length,
  };
  const totalDated = workload.groups.reduce((sum, group) => sum + group.items.length, 0) + workload.unassigned.items.length;
  const maxCount = Math.max(
    1,
    ...workload.groups.map((group) => group.items.length),
    workload.unassigned.items.length
  );
  return (
    <div className="min-w-0">
      <SurfaceSection>
        <p className="text-sm font-medium text-foreground">Due in the next seven days</p>
        <p className="text-xs text-fg-3">
          Open leaf items due through {formatDateLong(workload.horizonEnd)}, including overdue work. Counts do not estimate availability, and story points are never converted to hours.
        </p>
        {totalDated === 0 && workload.groups.length === 0 ? (
          <EmptyState>No dated work is due in this window.</EmptyState>
        ) : (
          <div className="border-y border-border">
            {workload.groups.map((group) => (
              <WorkloadRow
                key={group.userId ?? group.name}
                group={group}
                rowKey={`u-${group.userId ?? 'none'}`}
                expanded={expanded === `u-${group.userId ?? 'none'}`}
                maxCount={maxCount}
                onToggle={() => onToggle(`u-${group.userId ?? 'none'}`)}
                openItem={openItem}
              />
            ))}
            {workload.unassigned.items.length > 0 && (
              <WorkloadRow
                group={workload.unassigned}
                rowKey="unassigned"
                expanded={expanded === 'unassigned'}
                maxCount={maxCount}
                onToggle={() => onToggle('unassigned')}
                openItem={openItem}
              />
            )}
          </div>
        )}
      </SurfaceSection>
      <SurfaceSection>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-foreground">Undated and unassigned work</p>
            <p className="text-xs text-fg-3">
              {undatedGroup.items.length} open leaf item{undatedGroup.items.length === 1 ? '' : 's'} without a due date
              {workload.unassignedUndated.length > 0 ? ` · ${workload.unassignedUndated.length} also without a PIC` : ''}
            </p>
          </div>
          <GhostButton
            onClick={() => onToggle('undated')}
            aria-expanded={expanded === 'undated'}
          >
            {expanded === 'undated' ? 'Hide items' : 'Show items'}
          </GhostButton>
        </div>
        {expanded === 'undated' && (
          <div className="border-t border-border pt-2">
            {undatedGroup.items.length === 0 ? (
              <p className="py-2 text-xs text-fg-3">Every open leaf item has a due date.</p>
            ) : (
              undatedGroup.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openItem(item.id)}
                  className="flex w-full flex-wrap items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="tabular-nums text-xs text-fg-3">{item.key ?? item.id}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                  <AvatarName user={item.assigneeId ? userById.get(item.assigneeId) : undefined} fallback="Unassigned" size="xs" />
                </button>
              ))
            )}
          </div>
        )}
      </SurfaceSection>
    </div>
  );
};
