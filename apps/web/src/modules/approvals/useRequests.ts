import { useMemo, useSyncExternalStore } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useRuntime } from '../../api/RuntimeProvider';
import type { ApprovalsFilter } from '../../store/types';
import { useAchilles } from '../../store/AchillesContext';
import { useActingCaller } from '../../store/useActingCaller';
import { useWorkTeams } from '../tasks/workTeams/useWorkTeams';
import type { Team } from '../../types/achilles';
import {
  approvalFilterMatches,
  buildRequestViews,
  canTriageTeam,
  inboxSections as buildInboxSections,
  teamQueueRequests,
} from './requestsModel';
import {
  createRequestsOperations,
  type RequestsOperations,
} from './requestsOperations';
import { sessionRequestStore, subscribeRequestReset } from './requestsStore';
import type {
  RequestQueueSection,
  RequestService,
  RequestsHost,
  RequestView,
} from './requestsTypes';

export interface RequestsController {
  enabled: boolean;
  canAccessApprovals: boolean;
  currentUser: ReturnType<typeof useAchilles>['currentUser'];
  actorId: string;
  users: ReturnType<typeof useAchilles>['users'];
  teams: Team[];
  projects: ReturnType<typeof useAchilles>['projects'];
  tasks: ReturnType<typeof useAchilles>['tasks'];
  approvals: ReturnType<typeof useAchilles>['approvals'];
  approvalsFilter: ApprovalsFilter;
  views: RequestView[];
  inboxSections: RequestQueueSection[];
  inboxItems: RequestView[];
  approvalsList: RequestView[];
  submittedList: RequestView[];
  teamQueue: (teamId: string | 'all') => RequestView[];
  teamOptions: Team[];
  teamAccess: (teamId: string) => { allowed: boolean; team?: Team };
  ops: RequestsOperations;
  workTeams: ReturnType<typeof useWorkTeams>;
  getUser: (id: string) => ReturnType<typeof useAchilles>['currentUser'];
  services: readonly RequestService[];
}

export function useRequests(): RequestsController {
  const app = useAchilles();
  const access = useAccess();
  const runtime = useRuntime();
  const workTeams = useWorkTeams();
  const actor = useActingCaller();

  const route = access.route('approvals');
  const canAccessApprovals = access.canAccess('approvals');
  const enabled = route === 'demo' && !actor.isGuest;
  const currentUser =
    app.users.find((u) => u.id === actor.id) ?? app.currentUser;
  const actorId = actor.id;
  // Shared by personas in one demo organization snapshot; a demo reset swaps the snapshot.
  const scope = JSON.stringify([app.organization.id, enabled]);

  const getStore = () =>
    sessionRequestStore(app.organization, scope, () =>
      enabled
        ? { users: app.users, teams: app.teams, projects: app.projects }
        : { users: [], teams: [], projects: [] }
    );
  const store = useSyncExternalStore(subscribeRequestReset, getStore, getStore);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);

  const focusProjectIds = useMemo(() => {
    const ids = new Set<string>();
    const focus = workTeams.focus;
    if (app.activeProjectScope) ids.add(app.activeProjectScope);
    if (focus?.startsWith('project:')) ids.add(focus.slice(8));
    return ids;
  }, [app.activeProjectScope, workTeams.focus]);
  const focusProductKey =
    !app.activeProjectScope && workTeams.focus?.startsWith('product:')
      ? workTeams.focus
      : null;
  const focusProjects = useMemo(() => {
    const ids = new Set(focusProjectIds);
    if (focusProductKey) {
      for (const id of workTeams.productProjects(focusProductKey)) ids.add(id);
    }
    return ids;
  }, [focusProjectIds, focusProductKey, workTeams]);

  const views = useMemo(
    () =>
      buildRequestViews({
        approvals: app.approvals,
        records: state.records,
        tasks: app.tasks,
        teams: app.teams,
        projects: app.projects,
        currentUser,
        focusProjectIds: focusProjects,
        focusProductKey,
      }),
    [
      app.approvals,
      app.tasks,
      app.teams,
      app.projects,
      state.records,
      currentUser,
      focusProjects,
      focusProductKey,
    ]
  );

  const inboxSections = useMemo(() => buildInboxSections(views), [views]);
  const inboxItems = useMemo(
    () => inboxSections.flatMap((section) => section.items),
    [inboxSections]
  );
  const approvalsList = useMemo(
    () =>
      views.filter(
        (view) =>
          view.kind === 'approval' &&
          approvalFilterMatches(view, app.approvalsFilter, currentUser)
      ),
    [views, app.approvalsFilter, currentUser]
  );
  const submittedList = useMemo(
    () => views.filter((view) => view.reporterId === actorId),
    [views, actorId]
  );

  const teamOptions = useMemo(() => {
    const eligible = app.teams.filter(
      (team) =>
        canTriageTeam(currentUser, team.id, app.teams) ||
        views.some(
          (view) =>
            view.kind === 'triage' &&
            view.teamId === team.id &&
            view.canTriage
        )
    );
    const preferred = new Set(workTeams.myTeams.map((team) => team.id));
    return [...eligible].sort((a, b) => {
      const aFirst = preferred.has(a.id) ? 0 : 1;
      const bFirst = preferred.has(b.id) ? 0 : 1;
      return aFirst - bFirst || a.name.localeCompare(b.name);
    });
  }, [app.teams, currentUser, views, workTeams.myTeams]);

  const host: RequestsHost = {
    actor: currentUser,
    actorId,
    guest: actor.isGuest || currentUser.orgRole === 'guest',
    canWrite: enabled && currentUser.orgRole !== 'guest',
    approvals: app.approvals,
    users: app.users,
    teams: app.teams,
    projects: app.projects,
    tasks: app.tasks,
    addTask: app.addTask,
    updateTask: app.updateTask,
    decideApproval: app.decideApproval,
    createApprovalRequest: app.createApprovalRequest,
    showToast: app.showToast,
    notify: (draft) => runtime.notifyDemo?.(draft),
    store,
  };
  const ops = createRequestsOperations(host);

  return {
    enabled: enabled && currentUser.orgRole !== 'guest',
    canAccessApprovals,
    currentUser,
    actorId,
    users: app.users,
    teams: app.teams,
    projects: app.projects,
    tasks: app.tasks,
    approvals: app.approvals,
    approvalsFilter: app.approvalsFilter,
    views,
    inboxSections,
    inboxItems,
    approvalsList,
    submittedList,
    teamQueue: (teamId) => teamQueueRequests(views, teamId),
    teamOptions,
    teamAccess: (teamId) => {
      const team = app.teams.find((t) => t.id === teamId);
      if (!team) return { allowed: false };
      const allowed =
        canTriageTeam(currentUser, teamId, app.teams) ||
        views.some(
          (view) =>
            view.kind === 'triage' &&
            view.teamId === teamId &&
            view.canTriage
        );
      return { allowed, team };
    },
    ops,
    workTeams,
    getUser: app.getUserById,
    services: ['work', 'purchase', 'leave', 'access', 'feedback'],
  };
}
