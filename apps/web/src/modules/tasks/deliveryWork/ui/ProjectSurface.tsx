import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  CalendarDays,
  GitBranch,
  Lock,
  MessageSquarePlus,
  Users,
} from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canViewProject } from '../../../../lib/permissions';
import { formatDate, todayOr } from '../dates';
import { defaultDelivery } from '../defaults';
import { computeProjectHealth } from '../health';
import { projectItems } from '../items';
import { getProjectAccess, linkedProductKeys } from '../permissions';
import { personaKeyFor, useDeliveryStore } from '../store';
import { useDeliveryRunner } from '../runner';
import type { DeliverySurfaceProps } from '../../workSurface';
import type { DeliveryTab, ProjectDeliveryState } from '../types';
import {
  AvatarName,
  HealthBadge,
  ReadOnlyNote,
  SurfaceSection,
  ButtonRow,
  SecondaryButton,
  PrimaryButton,
} from './shared';
import type { ProjectTabProps } from './context';
import { ProjectOverviewTab } from './ProjectOverviewTab';
import { ProjectWorkTab } from './ProjectWorkTab';
import { ProjectTimelineTab } from './ProjectTimelineTab';
import { ProjectScopeTab } from './ProjectScopeTab';
import { ProjectControlsTab } from './ProjectControlsTab';
import { ProjectResultsTab } from './ProjectResultsTab';

export interface ProjectSurfaceProps extends DeliverySurfaceProps {
  onClassic?: () => void;
}

const DELIVERY_TABS: ReadonlyArray<{ key: DeliveryTab; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'work', label: 'Work' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'scope', label: 'Scope' },
  { key: 'controls', label: 'Controls' },
  { key: 'results', label: 'Results' },
];

const ROUTE_TABS = [
  { key: 'teams', label: 'Teams', Icon: Users },
  { key: 'docs', label: 'Docs', Icon: BookOpen },
  { key: 'calendar', label: 'Calendar', Icon: CalendarDays },
] as const;

type RouteTab = (typeof ROUTE_TABS)[number]['key'];
type ActiveTab = DeliveryTab | RouteTab;

function normalizeTab(tab?: string): ActiveTab {
  const lower = (tab ?? '').toLowerCase();
  if (lower === 'teams' || lower === 'docs' || lower === 'calendar') return lower;
  if (lower === 'work' || lower === 'timeline' || lower === 'scope' || lower === 'controls' || lower === 'results') {
    return lower;
  }
  return 'overview';
}

export const ProjectSurface: React.FC<ProjectSurfaceProps> = (props) => {
  const { currentUser, users, organization, teams: orgTeams } = useAchilles();
  const today = todayOr();
  const personaKey = personaKeyFor(organization.id, currentUser.id);
  useDeliveryRunner(personaKey);
  const personas = useDeliveryStore((state) => state.personas[personaKey]);
  const [activeTab, setActiveTab] = useState<ActiveTab>(() => normalizeTab(props.tab));

  useEffect(() => {
    if (props.tab) setActiveTab(normalizeTab(props.tab));
  }, [props.tab]);

  const project = useMemo(() => {
    if (!props.projectId) return undefined;
    const seen = new Set<string>();
    for (const candidate of props.projects) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      if (candidate.id === props.projectId) return candidate;
    }
    return undefined;
  }, [props.projects, props.projectId]);

  useEffect(() => {
    if (!project) return;
    const store = useDeliveryStore.getState();
    if (store.personas[personaKey]?.[project.id]) return;
    store.setDelivery(personaKey, project.id, defaultDelivery(project, props.items, today));
    // Snapshot the baseline once per project/persona so later item date edits keep the original target.
  }, [project?.id, personaKey]);

  if (!project || !canViewProject(currentUser, project, orgTeams)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <Lock className="h-6 w-6 text-fg-3" aria-hidden="true" />
        <h1 className="text-lg font-semibold text-foreground">Project not available</h1>
        <p className="max-w-sm text-sm text-fg-2">
          This project may be private, archived, or removed from your access. No details are shown.
        </p>
        <SecondaryButton onClick={() => props.open({ kind: 'portfolio' })}>Back to portfolio</SecondaryButton>
      </div>
    );
  }

  const baseDelivery = defaultDelivery(project, props.items, today);
  const delivery: ProjectDeliveryState = personas?.[project.id] ?? baseDelivery;
  const context = props.teams.contexts.find((item) => item.key === `project:${project.id}`);
  const access = getProjectAccess(currentUser, project, orgTeams, context);
  const linked = linkedProductKeys(props.teams, project.id);
  const health = computeProjectHealth(project, props.items, delivery, {
    today,
    canReadBudget: access.canReadBudget,
    linkedProducts: linked,
  });
  const scopedItems = projectItems(props.items, project.id);
  const lead = users.find((user) => user.id === project.leadId);
  const archived = project.status === 'archived' || delivery.status === 'archived';
  const accepted = delivery.status === 'accepted';

  const commit = (update: (current: ProjectDeliveryState) => ProjectDeliveryState) => {
    useDeliveryStore.getState().updateDelivery(personaKey, project.id, baseDelivery, update);
  };

  const navigateTab = (tab: DeliveryTab) => setActiveTab(tab);

  const tabProps: ProjectTabProps = {
    props,
    project,
    scopedItems,
    allItems: props.items,
    delivery,
    access,
    current: currentUser,
    users,
    orgTeams,
    personaKey,
    today,
    health,
    commit,
    onNavigateTab: navigateTab,
    onClassic: props.onClassic,
  };

  const openRoute = (route: RouteTab) => {
    setActiveTab(route);
    props.open({ kind: route, context: `project:${project.id}` });
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <div className="shrink-0 px-4 pt-4 md:px-6">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span
              className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: project.color }}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-xl font-semibold tracking-[-0.02em] text-foreground">
                  {project.name}
                </h1>
                <HealthBadge health={health.health} />
                {archived && !health.health.includes('Archived') && <span className="text-xs text-fg-3">Archived</span>}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-3">
                <span className="tabular-nums">{project.key}</span>
                <AvatarName user={lead} fallback="No lead" size="xs" />
                <span>Target {formatDate(delivery.targetDate)}</span>
                <span>{health.progress.done}/{health.progress.total} deliverables</span>
              </div>
            </div>
          </div>
          <ButtonRow>
            <SecondaryButton onClick={() => props.open({ kind: 'requests' })}>
              <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
              Request work
            </SecondaryButton>
          </ButtonRow>
        </div>

        {(archived || accepted) && (
          <div className="mt-3">
            <ReadOnlyNote>
              {archived
                ? 'Archived: delivery is read-only. Restore the project from Controls to return it to Accepted.'
                : 'Accepted: delivery is locked. Outcomes can still be recorded; archive or reopen the project from Controls.'}
            </ReadOnlyNote>
          </div>
        )}

        <div
          role="tablist"
          aria-label="Project sections"
          className="-mx-1 mt-3 flex items-center gap-0.5 overflow-x-auto border-b border-border pb-0"
        >
          {DELIVERY_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={
                activeTab === tab.key
                  ? 'inline-flex h-11 shrink-0 items-center border-b-2 border-foreground px-2.5 text-sm font-medium text-foreground md:h-10'
                  : 'inline-flex h-11 shrink-0 items-center border-b-2 border-transparent px-2.5 text-sm text-fg-2 hover:text-foreground md:h-10'
              }
            >
              {tab.label}
            </button>
          ))}
          {ROUTE_TABS.map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              onClick={() => openRoute(key)}
              className={
                activeTab === key
                  ? 'inline-flex h-11 shrink-0 items-center gap-1.5 border-b-2 border-foreground px-2.5 text-sm font-medium text-foreground md:h-10'
                  : 'inline-flex h-11 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-2.5 text-sm text-fg-2 hover:text-foreground md:h-10'
              }
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 md:px-6">
        <div className="mx-auto max-w-6xl">
          {activeTab === 'overview' && <ProjectOverviewTab {...tabProps} />}
          {activeTab === 'work' && <ProjectWorkTab {...tabProps} />}
          {activeTab === 'timeline' && <ProjectTimelineTab {...tabProps} />}
          {activeTab === 'scope' && <ProjectScopeTab {...tabProps} />}
          {activeTab === 'controls' && <ProjectControlsTab {...tabProps} />}
          {activeTab === 'results' && <ProjectResultsTab {...tabProps} />}
          {(activeTab === 'teams' || activeTab === 'docs' || activeTab === 'calendar') && (
            <RouteTabPanel tab={activeTab} onOpen={() => openRoute(activeTab)} />
          )}
        </div>
      </div>
    </div>
  );
};

const ROUTE_COPY: Record<RouteTab, { title: string; body: string; label: string }> = {
  teams: {
    title: 'Teams',
    body: 'Contact and participant roles for this project live in the project roster.',
    label: 'Open Teams',
  },
  docs: {
    title: 'Docs',
    body: 'Documents linked to this project live in Workspace Docs.',
    label: 'Open Docs',
  },
  calendar: {
    title: 'Calendar',
    body: 'Deadlines, publication dates and milestones for this project are shown in Calendar.',
    label: 'Open Calendar',
  },
};

const RouteTabPanel: React.FC<{ tab: RouteTab; onOpen: () => void }> = ({ tab, onOpen }) => {
  const copy = ROUTE_COPY[tab];
  return (
    <SurfaceSection>
      <div className="flex flex-wrap items-start gap-3">
        <GitBranch className="mt-0.5 h-4 w-4 text-fg-3" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-sm font-semibold text-foreground">{copy.title}</h2>
          <p className="text-sm text-fg-2">{copy.body}</p>
        </div>
        <PrimaryButton onClick={onOpen}>{copy.label}</PrimaryButton>
      </div>
    </SurfaceSection>
  );
};
