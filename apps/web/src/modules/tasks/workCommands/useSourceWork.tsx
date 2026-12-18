import { useMemo, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskPriority } from '../../../types/achilles';
import { useConnectedWork } from '../connectedWork/useConnectedWork';
import { WorkCreateDialog } from './WorkCreateDialog';
import { WorkLinkDialog } from './WorkLinkDialog';
import {
  collectSourceBacklinks,
  createWorkFromSource,
  linkWorkToSource,
  workLocalAvailable,
} from './sourceOperations';
import { availableProjects, eligibleAssignees } from './workRules';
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
  const viewableProjects = availableProjects(app.currentUser, app.projects, app.teams);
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
    options.defaultAssigneeId && assignees.some((user) => user.id === options.defaultAssigneeId)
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

export function useSourceWorkController(options: SourceWorkOptions) {
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const tasksAccessible = access.canAccess('tasks');
  const demoRoute = access.route('tasks') === 'demo';
  const localAvailable = workLocalAvailable(app, { tasksAccessible, demoRoute });
  const guestRestricted = Boolean(options.restrictGuest && app.currentUser.orgRole === 'guest');
  const visible = tasksAccessible && !guestRestricted && Boolean(options.source);
  const disabledReason = !tasksAccessible
    ? null
    : !localAvailable
      ? 'Work capture and linking are not available on this server yet.'
      : guestRestricted
        ? 'Guests cannot create work from meetings.'
        : null;
  const available = Boolean(visible && localAvailable && !disabledReason && options.source);
  const links = useMemo(
    () =>
      localAvailable ? collectSourceBacklinks(app, state.itemLinks, options.source) : [],
    [localAvailable, app.currentUser, app.tasks, app.projects, app.teams, state.itemLinks, options.source]
  );
  const initial = normalizedDraft(app, options);
  const [createOpen, setCreateOpen] = useState(options.initialDialog === 'create');
  const [linkOpen, setLinkOpen] = useState(options.initialDialog === 'link');

  const closeDialogs = () => {
    setCreateOpen(false);
    setLinkOpen(false);
    options.onDialogClosed?.();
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

  const submitCreate = (draft: WorkTaskDraft): string | null => {
    const result = createWorkFromSource(app, options.source, draft, { available });
    if (!result.ok || !result.itemId) {
      return result.error ?? 'Could not create work. Check the project and permissions, then try again.';
    }
    if (result.existing) {
      app.showToast('Already in Work', 'This source already created a work item.', 'info');
    } else {
      app.showToast('Work created', `${draft.title.trim()} added to Work.`, 'success');
    }
    options.onCreated?.(result.itemId);
    setCreateOpen(false);
    options.onDialogClosed?.();
    return null;
  };

  const submitLink = (itemId: string): string | null => {
    const result = linkWorkToSource(
      app,
      state,
      options.source,
      itemId,
      actions.addItemLink,
      { available }
    );
    if (!result.ok) return result.error ?? 'Could not link work. Check permissions and try again.';
    if (!result.existing) {
      app.showToast('Work linked', 'Only a reference was added. Nothing was copied.', 'success');
    }
    setLinkOpen(false);
    options.onDialogClosed?.();
    return null;
  };

  const createDirect = (overrides?: Partial<WorkTaskDraft>): SourceCreateResult => {
    const draft = { ...initial, ...overrides };
    const result = createWorkFromSource(app, options.source, draft, { available });
    if (result.ok && result.itemId) {
      if (!result.existing) {
        app.showToast('Work created', `${draft.title.trim()} added to Work.`, 'success');
      }
      options.onCreated?.(result.itemId);
    }
    return result;
  };

  const unlink = (linkId: string): string | null => {
    const error = actions.removeItemLink(linkId);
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
  unlink: (linkId: string) => string | null;
} {
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const localAvailable =
    app.isDemoMode && access.canAccess('tasks') && access.route('tasks') === 'demo';
  const rows = useMemo(
    () => (localAvailable ? collectSourceBacklinks(app, state.itemLinks, source) : []),
    [localAvailable, app.currentUser, app.tasks, app.projects, app.teams, state.itemLinks, source]
  );
  const unlink = (linkId: string): string | null => {
    const error = actions.removeItemLink(linkId);
    if (error) app.showToast('Could not unlink work', error, 'info');
    return error;
  };
  return { rows, unlink };
}

