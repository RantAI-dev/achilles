import { useMemo, useRef, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskPriority } from '../../../types/achilles';
import { useConnectedWork } from '../connectedWork/useConnectedWork';
import { useDemoWorkNotifier } from '../registryWork/demoWorkNotify';
import { WorkCreateDialog } from './WorkCreateDialog';
import { WorkLinkDialog } from './WorkLinkDialog';
import {
  collectSourceBacklinks,
  createWorkFromSource,
  linkWorkToSource,
  workLocalAvailable,
} from './sourceOperations';
import { canCreateInProjects } from '../connectedWork/itemRules';
import { creatableProjects, eligibleAssignees } from './workRules';
import { useApiSourceBacklinks, useApiSourceWork } from './useApiSourceWork';
import type { SourceCreateResult, WorkBacklinkRow, WorkSource, WorkTaskDraft } from './types';
import { isIsoDate } from '../../../lib/taskDates';

export interface SourceWorkOptions {
  source: WorkSource;
  sourceHint?: string;
  defaultTitle?: string;
  defaultProjectId?: string | null;
  defaultAssigneeId?: string | null;
  defaultDueDate?: string | null;
  defaultPriority?: TaskPriority;
  /** Preloaded backlinks from a room-level query so dialogs do not re-fetch per part. */
  sharedLinks?: WorkBacklinkRow[];
  /** Guests cannot push meeting actions into internal Work (existing meeting policy). */
  restrictGuest?: boolean;
  onCreated?: (itemId: string) => void;
  onDialogClosed?: () => void;
  initialDialog?: 'create' | 'link' | null;
}

function normalizedDraft(
  app: ReturnType<typeof useAchilles>,
  options: SourceWorkOptions
): WorkTaskDraft {
  const viewableProjects = creatableProjects(app.currentUser, app.projects, app.teams);
  const projectId =
    options.defaultProjectId &&
    viewableProjects.some((project) => project.id === options.defaultProjectId)
      ? options.defaultProjectId
      : null;
  const env = {
    actor: app.currentUser,
    projects: app.projects,
    teams: app.teams,
    users: app.users,
  };
  const assignees = eligibleAssignees(env, projectId);
  const assigneeId =
    options.defaultAssigneeId === null
      ? null
      : options.defaultAssigneeId && assignees.some((user) => user.id === options.defaultAssigneeId)
        ? options.defaultAssigneeId
        : assignees.some((user) => user.id === app.currentUser.id)
          ? app.currentUser.id
          : assignees[0]?.id ?? app.currentUser.id;
  return {
    title: options.defaultTitle ?? '',
    projectId,
    assigneeId,
    dueDate: options.defaultDueDate && isIsoDate(options.defaultDueDate) ? options.defaultDueDate : null,
    priority: options.defaultPriority ?? 'medium',
  };
}

function toastCreated(
  app: ReturnType<typeof useAchilles>,
  result: SourceCreateResult & { itemId?: string },
  draft: WorkTaskDraft
) {
  if (result.existing) {
    app.showToast('Already in Work', 'This source already created a work item.', 'info');
  } else {
    app.showToast('Work created', `${draft.title.trim()} added to Work.`, 'success');
  }
}

export function useSourceWorkController(options: SourceWorkOptions) {
  const notifier = useDemoWorkNotifier();
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const tasksAccessible = access.canAccess('tasks');
  const tasksRoute = access.route('tasks');
  const demoRoute = tasksRoute === 'demo';
  const localAvailable = workLocalAvailable(app, { tasksAccessible, demoRoute });
  const apiRoute = tasksAccessible && tasksRoute === 'api';
  const guestRestricted = Boolean(options.restrictGuest && app.currentUser.orgRole === 'guest');
  const visible = tasksAccessible && !guestRestricted && Boolean(options.source);
  const routeAvailable = apiRoute || localAvailable;
  const disabledReason = !tasksAccessible
    ? null
    : guestRestricted
      ? 'Guests cannot create work from meetings.'
      : !routeAvailable
        ? 'Work capture and linking are not available on this server yet.'
        : null;
  const available = Boolean(visible && routeAvailable && !disabledReason && options.source);
  const [createOpen, setCreateOpen] = useState(options.initialDialog === 'create');
  const [linkOpen, setLinkOpen] = useState(options.initialDialog === 'link');
  const api = useApiSourceWork({
    enabled: available && apiRoute,
    source: options.source,
    createOpen,
    linkOpen,
    sharedLinks: options.sharedLinks,
    defaultTitle: options.defaultTitle,
    defaultProjectId: options.defaultProjectId,
    defaultAssigneeId: options.defaultAssigneeId,
    defaultDueDate: options.defaultDueDate,
    defaultPriority: options.defaultPriority,
  });
  const demoLinks = useMemo(
    () => (localAvailable ? collectSourceBacklinks(app, state.itemLinks, options.source) : []),
    [localAvailable, app.currentUser, app.tasks, app.projects, app.teams, state.itemLinks, options.source]
  );
  const links: WorkBacklinkRow[] = apiRoute ? api.links : demoLinks;
  const initial = apiRoute ? api.initialDraft : normalizedDraft(app, options);

  const closeDialogs = () => {
    setCreateOpen(false);
    setLinkOpen(false);
    options.onDialogClosed?.();
  };
  // A request that fails reports in the dialog, next to what was typed, so Back waits for it as Escape does.
  const submitting = useRef(false);
  usePhoneBack(createOpen || linkOpen, () => {
    if (submitting.current) return false;
    closeDialogs();
  });
  const holdOpen = async <T,>(request: () => T | Promise<T>): Promise<T> => {
    submitting.current = true;
    try {
      return await request();
    } finally {
      submitting.current = false;
    }
  };

  const openCreate = () => {
    if (!available) {
      if (disabledReason) app.showToast('Work unavailable', disabledReason, 'info');
      return;
    }
    setCreateOpen(true);
  };

  const openLink = () => {
    if (!available) {
      if (disabledReason) app.showToast('Work unavailable', disabledReason, 'info');
      return;
    }
    setLinkOpen(true);
  };

  const createLocal = (draft: WorkTaskDraft): SourceCreateResult => {
    const result = createWorkFromSource(app, options.source, draft, { available: localAvailable && available });
    if (result.ok && result.itemId && !result.existing) {
      notifier.notifyCreated(result.itemId, {
        title: draft.title.trim(),
        projectId: draft.projectId ?? undefined,
        assigneeId: draft.assigneeId,
      });
    }
    return result;
  };

  const submitCreate = async (draft: WorkTaskDraft): Promise<string | null> => {
    const result = await holdOpen(() => apiRoute
      ? api.createWork(draft)
      : createLocal(draft));
    if (!result.ok || !result.itemId) {
      return result.error ?? 'Could not create work. Check the project and permissions, then try again.';
    }
    toastCreated(app, result, draft);
    options.onCreated?.(result.itemId);
    setCreateOpen(false);
    options.onDialogClosed?.();
    return null;
  };

  const submitLink = async (itemId: string): Promise<string | null> => {
    const result = await holdOpen(() => apiRoute
      ? api.linkExisting(itemId)
      : linkWorkToSource(app, state, options.source, itemId, actions.addItemLink, {
          available: localAvailable && available,
        }));
    if (!result.ok) {
      return result.error ?? 'Could not link work. Check permissions and try again.';
    }
    if (!result.existing) {
      app.showToast('Work linked', 'Only a reference was added. Nothing was copied.', 'success');
    }
    setLinkOpen(false);
    options.onDialogClosed?.();
    return null;
  };

  const createDirect = async (
    overrides?: Partial<WorkTaskDraft>
  ): Promise<SourceCreateResult> => {
    if (apiRoute) {
      const result = await api.createDirect(overrides);
      if (result.ok && result.itemId) {
        const draft = { ...api.initialDraft, ...overrides };
        toastCreated(app, result, draft);
        options.onCreated?.(result.itemId);
      }
      return result;
    }
    const draft = { ...initial, ...overrides };
    const result = createLocal(draft);
    if (result.ok && result.itemId) {
      if (!result.existing) {
        app.showToast('Work created', `${draft.title.trim()} added to Work.`, 'success');
      }
      options.onCreated?.(result.itemId);
    }
    return result;
  };

  const unlink = async (linkId: string): Promise<string | null> => {
    const error = apiRoute
      ? await api.unlink(linkId)
      : actions.removeItemLink(linkId);
    if (error) {
      app.showToast('Could not unlink work', error, 'info');
      return error;
    }
    app.showToast('Reference removed', 'The work item and the source are unchanged.', 'success');
    return null;
  };

  const sourceLabel = options.source
    ? `${options.source.moduleLabel} · ${options.source.title}`
    : '';

  const dialogs = (
    <>
      {createOpen && (
        <WorkCreateDialog
          open
          onClose={closeDialogs}
          onSubmit={submitCreate}
          sourceLabel={sourceLabel}
          sourceHint={options.sourceHint}
          initial={initial}
          disabledReason={disabledReason}
          mode={apiRoute ? 'api' : 'demo'}
          projects={apiRoute ? (canCreateInProjects(app.currentUser) ? api.projectOptions : []) : undefined}
          people={apiRoute ? api.peopleOptions : undefined}
          optionsLoading={apiRoute ? api.optionsLoading : false}
          optionsError={apiRoute ? api.optionsError : null}
          onRetryOptions={apiRoute ? api.retryOptions : undefined}
        />
      )}
      {linkOpen && (
        <WorkLinkDialog
          open
          onClose={closeDialogs}
          onSubmit={submitLink}
          sourceLabel={sourceLabel}
          excludeItemIds={links.map((row) => row.item.id)}
          disabledReason={disabledReason}
          candidates={apiRoute ? api.linkCandidates : undefined}
          candidatesLoading={apiRoute ? api.candidatesLoading : false}
          candidatesError={apiRoute ? api.candidatesError : null}
          onRetryCandidates={apiRoute ? api.retryCandidates : undefined}
        />
      )}
    </>
  );

  return {
    visible,
    available,
    disabledReason,
    tasksAccessible,
    links,
    createOpen,
    linkOpen,
    dialogs,
    openCreate,
    openLink,
    closeDialogs,
    submitCreate,
    submitLink,
    createDirect,
    unlink,
  };
}

export type SourceWorkController = ReturnType<typeof useSourceWorkController>;

export function useSourceBacklinks(source: WorkSource | null): {
  rows: WorkBacklinkRow[];
  unlink: (linkId: string) => Promise<string | null>;
} {
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const tasksAccessible = access.canAccess('tasks');
  const tasksRoute = access.route('tasks');
  const localAvailable = app.isDemoMode && tasksAccessible && tasksRoute === 'demo';
  const apiRoute = tasksAccessible && tasksRoute === 'api';
  const api = useApiSourceBacklinks(source, apiRoute);
  const demoRows = useMemo(
    () => (localAvailable ? collectSourceBacklinks(app, state.itemLinks, source) : []),
    [localAvailable, app.currentUser, app.tasks, app.projects, app.teams, state.itemLinks, source]
  );
  const unlink = async (linkId: string): Promise<string | null> => {
    const error = apiRoute
      ? await api.unlink(linkId)
      : actions.removeItemLink(linkId);
    if (error) app.showToast('Could not unlink work', error, 'info');
    return error;
  };
  return { rows: apiRoute ? api.rows : demoRows, unlink };
}
