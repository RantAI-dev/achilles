import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Lock } from 'lucide-react';
import { useOrgCalendarSettings } from '../../../api/queries/useCalendar';
import { useIsPhone } from '../../../lib/phone';
import { pushAddress } from '../../../lib/usePhoneBack';
import { useAchilles } from '../../../store/AchillesContext';
import type { SelectOption } from '../../../components/ui/select';
import type { TaskItem } from '../../../types/achilles';
import { WorkHub } from '../connectedWork';
import { PortfolioSurface, ProjectSurface } from '../deliveryWork';
import { ProductSurface } from '../productWork';
import { useEnsureAllProducts } from '../productWork/ui/hooks';
import { AllWork } from '../registryWork';
import { CreateWorkDialog } from '../registryWork/CreateWorkDialog';
import { TaskDetailPanel } from '../TaskDetailPanel';
import { usePhoneTaskPage } from '../usePhoneTaskPage';
import type { WorkDestination, WorkSurface } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { ClassicProjectWork } from './ClassicProjectWork';
import { ContextTabs } from './ContextTabs';
import { LegacyReported } from './LegacyReported';
import { LegacyTriage } from './LegacyTriage';
import { MyWork } from './MyWork';
import { ReleaseRoute } from './ReleaseRoute';
import {
  buildWorkUrl,
  destinationToState,
  parseWorkLocation,
  type WorkNavState,
  type WorkView,
} from './nav';
// parseWorkLocation is also used for the startup route form and browser history.
import { useWorkPageHistory } from './useWorkPageHistory';
import { useWorkSurface } from './useWorkSurface';
import { WorkItemInspector, visibleSelectedItem } from './WorkItemInspector';
import { WorkTeamSlot, type WorkTeamPageRenderer } from './WorkTeamSlot';
import {
  clearPendingWorkItem,
  defaultWorkState,
  stateFromLocation,
  usePendingWorkItem,
  useWorkNavigation,
  useWorkScope,
  writeWorkNav,
} from './workNavStore';

export interface WorkShellProps {
  /** Optional dedicated Teams UI renderer; when omitted the real WorkTeams page mounts. */
  renderTeamPage?: WorkTeamPageRenderer;
}

const HUB_TABS = new Set(['calendar', 'docs', 'teams', 'dashboard']);

const PROVIDER_UNAVAILABLE = (
  <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
    <span className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-3" aria-hidden="true">
      <Lock className="h-4 w-4" />
    </span>
    <h1 className="text-base font-semibold text-foreground">Work is unavailable</h1>
    <p className="max-w-sm text-sm text-fg-2">
      This view is not available in the current workspace or your access was removed.
    </p>
  </div>
);

function hubKind(tab: string): 'docs' | 'calendar' | 'dashboard' {
  if (tab === 'docs') return 'docs';
  if (tab === 'calendar') return 'calendar';
  return 'dashboard';
}

export const WorkShell: React.FC<WorkShellProps> = ({ renderTeamPage }) => {
  const app = useAchilles();
  const teams = useWorkTeams();
  const nav = useWorkNavigation();
  const pendingItem = usePendingWorkItem();
  const scope = useWorkScope();
  const isPhone = useIsPhone();
  const calSettings = useOrgCalendarSettings();
  const holidayByDate = useMemo(
    () => new Map(calSettings.holidays.map((h) => [h.date, h] as const)),
    [calSettings.holidays],
  );

  const initial = useMemo(() => {
    const base = nav.stored ? nav.state : defaultWorkState(app.taskScope, app.tasksFilter, app.activeProjectId);
    const located = stateFromLocation(base);
    let state = located.state;
    if (located.hasLocation && typeof window !== 'undefined') {
      const parsed = parseWorkLocation(window.location.pathname, window.location.search);
      if (parsed.itemId && !parsed.view) state = { view: { kind: 'all' }, itemId: parsed.itemId };
      if (parsed.teamPage) state = { view: { kind: 'teams' }, itemId: null };
    }
    const triage = state.view.kind === 'legacy' && state.view.scope === 'triage';
    if (!located.hasLocation && app.selectedTaskId && !triage) {
      state = { ...state, itemId: app.selectedTaskId };
    }
    return { state, teamPage: located.teamPage };
  }, []); // Initial route is read once; later changes come from popstate or navigation.

  const [state, setLocalState] = useState<WorkNavState>(initial.state);
  const teamPageRef = useRef(initial.teamPage);
  const stateRef = useRef(state);
  stateRef.current = state;
  const inspectorOpenerRef = useRef<HTMLElement | null>(null);

  const writeState = useCallback(
    (next: WorkNavState, options: { url?: boolean; push?: boolean } = {}) => {
      setLocalState(next);
      writeWorkNav(scope, next);
      if (options.url === false || typeof window === 'undefined') return;
      const url = buildWorkUrl(next, teams.page);
      if (`${window.location.pathname}${window.location.search}` === url) return;
      try {
        if (options.push) pushAddress(url);
        else window.history.replaceState(null, '', url);
      } catch {
        // Non-browser tests can lack history; state remains authoritative.
      }
    },
    [scope, teams.page],
  );

  // Mount: restore a subpath/query route, set the team page and canonicalize the URL.
  useEffect(() => {
    const page = teamPageRef.current;
    if (page) teams.navigate(page);
    writeWorkNav(scope, initial.state);
    if (typeof window !== 'undefined') {
      const canonical = buildWorkUrl(initial.state, page);
      if (`${window.location.pathname}${window.location.search}` !== canonical) {
        try {
          window.history.replaceState(null, '', canonical);
        } catch {
          // ignore
        }
      }
    }
    // Only on mount: the route read above is the startup snapshot.
  }, []);

  // External navigation from the sidebar/top picker writes the shared store; mirror it locally.
  useEffect(() => {
    if (!nav.stored) return;
    if (JSON.stringify(nav.state) === JSON.stringify(stateRef.current)) return;
    setLocalState(nav.state);
  }, [nav.stored, nav.state]);

  // A persona/organization/session change starts Work at Today with no view from the old scope.
  const prevWorkScope = useRef(scope);
  useEffect(() => {
    if (prevWorkScope.current === scope) return;
    prevWorkScope.current = scope;
    const base: WorkNavState = { view: { kind: 'my', bucket: 'today' }, itemId: null };
    setLocalState(base);
    writeWorkNav(scope, base);
    if (app.selectedTaskId) app.setSelectedTaskId(null);
    if (teams.page) teams.navigate(null);
  }, [scope]); // Only a real scope change resets Work.

  // Notification target navigation (`work_item`): open the item or show the unavailable panel.
  useEffect(() => {
    if (!pendingItem) return;
    clearPendingWorkItem(pendingItem.seq);
    if (teams.page) teams.navigate(null);
    const cur = stateRef.current;
    const view = cur.view.kind === 'legacy' && cur.view.scope === 'triage' ? { kind: 'all' as const } : cur.view;
    writeState({ view, itemId: pendingItem.id }, { url: true, push: true });
    app.setSelectedTaskId(pendingItem.id);
  }, [pendingItem, teams, writeState, app.setSelectedTaskId]);

  // App selectedTaskId is shared with Home, Chat, Calendar, Requests and legacy deep links.
  const prevStateItem = useRef<string | null | undefined>(undefined);
  const prevAppItem = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const stateChanged = state.itemId !== prevStateItem.current;
    const appChanged = app.selectedTaskId !== prevAppItem.current;
    prevStateItem.current = state.itemId;
    prevAppItem.current = app.selectedTaskId;
    if (state.view.kind === 'legacy' && state.view.scope === 'triage') return;
    if (stateChanged && !appChanged) {
      if (state.itemId !== app.selectedTaskId) app.setSelectedTaskId(state.itemId);
      return;
    }
    if (appChanged && !stateChanged) {
      if (app.selectedTaskId !== state.itemId) {
        const next = { ...stateRef.current, itemId: app.selectedTaskId };
        setLocalState(next);
        writeWorkNav(scope, next);
      }
      return;
    }
    if (stateChanged && appChanged && state.itemId && state.itemId !== app.selectedTaskId) {
      app.setSelectedTaskId(state.itemId);
    }
  }, [state.itemId, state.view, app.selectedTaskId, app.setSelectedTaskId, scope]);

  // Old store actions (deep links and tests) still drive My work buckets and Triage/Reported views.
  const prevScope = useRef(app.taskScope);
  const prevFilter = useRef(app.tasksFilter);
  useEffect(() => {
    const scopeChanged = app.taskScope !== prevScope.current;
    const filterChanged = app.tasksFilter !== prevFilter.current;
    prevScope.current = app.taskScope;
    prevFilter.current = app.tasksFilter;
    if (scopeChanged) {
      const current = stateRef.current;
      if (app.taskScope === 'triage') {
        writeState({ view: { kind: 'legacy', scope: 'triage' }, itemId: null }, { url: false });
      } else if (app.taskScope === 'reported') {
        writeState(
          { view: { kind: 'legacy', scope: 'reported' }, itemId: app.selectedTaskId ?? current.itemId },
          { url: false },
        );
      } else if (app.taskScope === 'my') {
        writeState({ view: { kind: 'my', bucket: app.tasksFilter }, itemId: current.itemId }, { url: false });
      } else if (app.taskScope === 'project' && app.activeProjectId) {
        writeState(
          { view: { kind: 'project', id: app.activeProjectId, tab: 'overview' }, itemId: current.itemId },
          { url: false },
        );
      }
    } else if (filterChanged && app.taskScope === 'my' && stateRef.current.view.kind === 'my') {
      writeState(
        { ...stateRef.current, view: { kind: 'my', bucket: app.tasksFilter } },
        { url: false },
      );
    }
  }, [app.taskScope, app.tasksFilter, app.activeProjectId, writeState]);

  // Browser back/forward: parse the current `/tasks` URL and update state without pushing.
  const onPop = () => {
    const path = window.location.pathname;
    if (!path.toLowerCase().startsWith('/tasks')) return;
    const parsed = parseWorkLocation(path, window.location.search);
    if (parsed.teamPage) teams.navigate(parsed.teamPage);
    else if (stateRef.current.view.kind === 'teams' && teams.page) teams.navigate(null);
    const current = stateRef.current;
    if (parsed.explicitView || parsed.itemId) {
      const view = parsed.view ?? (parsed.teamPage ? { kind: 'teams' as const } : current.view);
      const itemId = parsed.itemId ?? (parsed.view ? null : current.itemId);
      writeState({ view, itemId }, { url: false });
    } else if (parsed.teamPage) {
      writeState({ view: { kind: 'teams' }, itemId: null }, { url: false });
    } else if (
      (window.history.state as { phonePage?: string } | null)?.phonePage &&
      current.view.kind === 'my' &&
      current.itemId
    ) {
      // Closing an overlay pushed over a phone My Work inspector pops back to the inspector's entry.
      return;
    } else {
      writeState(defaultWorkState(app.taskScope, app.tasksFilter, app.activeProjectId), { url: false });
    }
  };
  const latestOnPop = useRef(onPop);
  latestOnPop.current = onPop;
  // Added once: another popstate listener can render the shell in the middle of the event, and the
  // browser does not call a listener that was swapped in then.
  useEffect(() => {
    const restore = () => latestOnPop.current();
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  const closeItem = useCallback(() => {
    const next = { ...stateRef.current, itemId: null };
    writeState(next, { url: true, push: false });
    if (app.selectedTaskId) app.setSelectedTaskId(null);
  }, [writeState, app.selectedTaskId, app.setSelectedTaskId]);

  const teamPageLocation = teams.page
    ? teams.page.kind === 'team'
      ? `team:${teams.page.teamId}:${teams.page.tab}:${teams.page.openOnly ? '1' : '0'}`
      : `roster:${teams.page.context}`
    : '';
  // Keep deep links current when a team page changes tabs without resetting the Work view or history stack.
  useEffect(() => {
    if (!teams.page || state.itemId || state.view.kind !== 'teams') return;
    if (typeof window === 'undefined') return;
    const url = buildWorkUrl(state, teams.page);
    if (`${window.location.pathname}${window.location.search}` === url) return;
    try {
      window.history.replaceState(null, '', url);
    } catch {
      // Non-browser tests can lack history; the in-memory page state remains authoritative.
    }
  }, [teamPageLocation, state.view, state.itemId]);

  const open = useCallback(
    (destination: WorkDestination) => {
      if (destination.kind === 'requests') {
        app.setActiveModule('approvals');
        return;
      }
      const current = stateRef.current;
      if (destination.kind === 'item') {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (
          active instanceof HTMLElement &&
          active !== document.body &&
          !active.closest('aside[aria-label$="details"]')
        ) {
          inspectorOpenerRef.current = active;
        }
        if (isPhone && current.view.kind === 'my') {
          const next = { ...current, itemId: destination.id };
          writeState(next, { url: false });
          app.setSelectedTaskId(destination.id);
          return;
        }
        const next = destinationToState(current, destination);
        writeState(next, { url: true, push: true });
        app.setSelectedTaskId(destination.id);
        return;
      }
      if (destination.kind === 'teams') {
        teams.navigate({ kind: 'roster', context: destination.context });
      } else {
        teams.navigate(null);
      }
      const next = destinationToState(current, destination);
      writeState(next, { url: true, push: true });
      if (app.selectedTaskId) app.setSelectedTaskId(null);
    },
    [app, isPhone, teams, writeState],
  );

  const surface: WorkSurface = useWorkSurface(open);
  // The model ignores a key it does not know, which would leave the focus of the entry the user came from.
  const restoreFocus = (key: ContextKey | null) => {
    const { enabled, contexts, setFocus } = surface.teams;
    setFocus(!enabled || contexts.some((context) => context.key === key && !context.archived) ? key : null);
  };
  useWorkPageHistory(surface.teams.focus, restoreFocus, app.currentUser.id);
  const productContexts = useMemo(
    () => surface.teams.contexts.filter((context) => context.key.startsWith('product:')),
    [surface.teams.contexts],
  );
  useEnsureAllProducts(app.currentUser.id, productContexts, app.users, surface.items, surface.projects);

  const navigateView = useCallback(
    (view: WorkView) => {
      if (view.kind !== 'teams') teams.navigate(null);
      if (view.kind === 'my') {
        app.setTaskScope('my');
        app.setTasksFilter(view.bucket);
      } else if (view.kind === 'legacy' && view.scope === 'triage') {
        app.setTaskScope('triage');
      } else if (view.kind === 'legacy' && view.scope === 'reported') {
        app.setTaskScope('reported');
      }
      if (app.activeModule !== 'tasks') app.setActiveModule('tasks');
      const next = { view, itemId: null };
      writeState(next, { url: true, push: true });
      if (app.selectedTaskId) app.setSelectedTaskId(null);
    },
    [app, teams, writeState],
  );

  // Scoped context tabs: opening Teams starts the roster page; leaving it returns to the context.
  useEffect(() => {
    const view = state.view;
    if ((view.kind === 'product' || view.kind === 'project') && view.tab === 'teams') {
      const context: ContextKey = `${view.kind}:${view.id}`;
      if (!teams.page && surface.teams.contexts.some((row) => row.key === context)) {
        teams.navigate({ kind: 'roster', context });
      }
    }
  }, [state.view, teams, surface.teams.contexts]);

  const closeTeamPage = useCallback(() => {
    teams.navigate(null);
    const current = stateRef.current;
    if (current.view.kind === 'teams') {
      navigateView({ kind: 'all' });
    } else if (
      (current.view.kind === 'product' || current.view.kind === 'project') &&
      current.view.tab === 'teams'
    ) {
      writeState({ view: { ...current.view, tab: 'overview' }, itemId: current.itemId }, { url: true, push: true });
    }
  }, [teams, navigateView, writeState]);

  const selected = visibleSelectedItem(surface, state.itemId);
  const triageView = state.view.kind === 'legacy' && state.view.scope === 'triage';
  const inspectorOpen = !!state.itemId && !triageView;
  const wasInspectorOpenRef = useRef(inspectorOpen);
  useEffect(() => {
    const closing = wasInspectorOpenRef.current && !inspectorOpen;
    wasInspectorOpenRef.current = inspectorOpen;
    if (!closing) return;
    const opener = inspectorOpenerRef.current;
    inspectorOpenerRef.current = null;
    if (document.activeElement === document.body && opener?.isConnected) {
      opener.focus({ preventScroll: true });
    }
  }, [inspectorOpen]);
  const phoneLegacyMy = isPhone && state.view.kind === 'my' && inspectorOpen && !!selected;
  const phoneDetailOpen = isPhone && inspectorOpen;
  const pageRoot = usePhoneTaskPage(phoneDetailOpen, closeItem);

  const focus = teams.focus;
  const focusName = focus ? teams.contexts.find((context) => context.key === focus)?.name ?? focus : '';

  const renderWithFocusHint = (contextKey: string | null, node: React.ReactNode) => {
    if (!focus || !contextKey || focus === contextKey) return node;
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        <div className="cal-tone-blue flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-[var(--ce-bg)] px-4 py-2 text-xs text-[var(--ce-text)] md:px-6">
          <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">Full detail · Focus remains {focusName}</span>
          <button
            type="button"
            onClick={() => teams.setFocus(contextKey as ContextKey)}
            className="inline-flex h-7 items-center rounded-md px-2 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 cursor-pointer"
          >
            Focus here
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">{node}</div>
      </div>
    );
  };

  const renderHub = (kind: 'product' | 'project', id: string, tab: string, context: ContextKey) => {
    const contextExists = surface.teams.contexts.some((row) => row.key === context);
    if (!contextExists) return PROVIDER_UNAVAILABLE;
    const name = surface.teams.contexts.find((row) => row.key === context)?.name ?? id;
    if (tab === 'teams') {
      if (teams.page) return null;
      return (
        <div className="flex h-full flex-1 items-center justify-center bg-background text-sm text-fg-3">
          Loading teams…
        </div>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <ContextTabs context={context} name={name} kind={kind} active={tab} onOpen={open}
          color={surface.projects.find((project) => project.id === id)?.color} />
        <div className="min-h-0 flex-1 overflow-hidden">
          <WorkHub {...surface} kind={hubKind(tab)} context={context} />
        </div>
      </div>
    );
  };

  const renderMain = () => {
    const view = state.view;
    if (teams.page) {
      return <WorkTeamSlot {...surface} onClose={closeTeamPage} renderTeamPage={renderTeamPage} />;
    }
    switch (view.kind) {
      case 'my':
        return <MyWork {...surface} bucket={view.bucket} isPhone={isPhone} />;
      case 'all':
        return <AllWork {...surface} />;
      case 'portfolio':
        return <PortfolioSurface {...surface} tab={view.tab} />;
      case 'product': {
        if (view.tab && HUB_TABS.has(view.tab)) {
          return renderWithFocusHint(
            `product:${view.id}`,
            renderHub('product', view.id, view.tab, `product:${view.id}`),
          );
        }
        return renderWithFocusHint(
          `product:${view.id}`,
          <ProductSurface {...surface} productId={view.id} tab={view.tab} />,
        );
      }
      case 'project': {
        if (view.tab && HUB_TABS.has(view.tab)) {
          return renderWithFocusHint(
            `project:${view.id}`,
            renderHub('project', view.id, view.tab, `project:${view.id}`),
          );
        }
        if (view.classic) {
          return (
            <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
              <ClassicProjectWork
                {...surface}
                projectId={view.id}
                onBack={() => open({ kind: 'project', id: view.id, tab: 'work' })}
              />
            </div>
          );
        }
        return renderWithFocusHint(
          `project:${view.id}`,
          <ProjectSurface
            {...surface}
            projectId={view.id}
            tab={view.tab}
            onClassic={() => {
              const next = { view: { kind: 'project' as const, id: view.id, tab: 'work', classic: true }, itemId: null };
              writeState(next, { url: true, push: true });
            }}
          />,
        );
      }
      case 'legacy':
        return view.scope === 'triage' ? <LegacyTriage {...surface} /> : <LegacyReported {...surface} />;
      case 'release':
        return <ReleaseRoute releaseId={view.id} surface={surface} open={open} />;
      case 'teams':
        return <AllWork {...surface} />;
    }
  };

  const legacyTaskSprints = useMemo(() => {
    if (!selected?.projectId) return [];
    return app.sprints.filter((sprint) => sprint.projectId === selected.projectId && sprint.status !== 'completed');
  }, [app.sprints, selected?.projectId]);
  const legacyTaskEpics = useMemo(() => {
    if (!selected?.projectId) return [];
    return surface.items.filter(
      (task) =>
        task.projectId === selected.projectId && task.issueType === 'epic' && task.id !== selected.id,
    );
  }, [surface.items, selected?.projectId, selected?.id]);
  const tasksByKey = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const task of surface.items) if (task.key) map.set(task.key, task);
    return map;
  }, [surface.items]);
  const assigneeOptions: SelectOption[] = app.users.map((user) => ({ value: user.id, label: user.name }));
  const projectOptions: SelectOption[] = [
    { value: '__none__', label: 'Personal (No project)' },
    ...surface.projects
      .filter((project) => project.status !== 'archived')
      .map((project) => ({ value: project.id, label: `${project.key} · ${project.name}` })),
  ];

  return (
    <div {...pageRoot} className="h-full flex flex-col bg-background overflow-hidden outline-none">
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-w-0 flex-1 flex-col overflow-hidden${inspectorOpen ? ' max-xl:hidden' : ''}`}>{renderMain()}</div>
        {inspectorOpen && !isPhone && !phoneLegacyMy && (
          <WorkItemInspector
            key={state.itemId ?? 'missing'}
            {...surface}
            item={selected}
            itemId={state.itemId}
            onClose={closeItem}
          />
        )}
      </div>

      {isPhone && inspectorOpen && !phoneLegacyMy && (
        <WorkItemInspector
          key={state.itemId ?? 'missing'}
          {...surface}
          item={selected}
          itemId={state.itemId}
          onClose={closeItem}
          phone
        />
      )}

      {phoneLegacyMy && selected && (
        <TaskDetailPanel
          key={selected.id}
          task={selected}
          onClose={closeItem}
          onOpenTask={(id) => {
            app.setSelectedTaskId(id);
          }}
          tasksByKey={tasksByKey}
          assigneeOptions={assigneeOptions}
          projectOptions={projectOptions}
          sprints={legacyTaskSprints}
          epics={legacyTaskEpics}
          sprintEndDate={
            selected.projectId
              ? app.sprints.find((sprint) => sprint.id === selected.sprintId)?.endDate ??
                app.sprints.find((sprint) => sprint.projectId === selected.projectId && sprint.status === 'active')?.endDate
              : undefined
          }
          weekStartsOn={calSettings.weekStartsOn}
          workingDays={calSettings.workingDays}
          holidayByDate={holidayByDate}
          phone={{
            back:
              state.view.kind === 'my'
                ? state.view.bucket === 'all'
                  ? 'All'
                  : state.view.bucket[0].toUpperCase() + state.view.bucket.slice(1)
                : 'Work',
          }}
        />
      )}

      <CreateWorkDialog
        open={app.createIssueModalOpen}
        onOpenChange={app.setCreateIssueModalOpen}
        surface={surface}
        onCreated={() => app.showToast('Work created', 'Added to Work.', 'success')}
      />
    </div>
  );
};
