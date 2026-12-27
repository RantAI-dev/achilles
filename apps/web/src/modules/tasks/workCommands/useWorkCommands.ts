import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { createUniqueId } from '../../../store/helpers';
import { useAchilles } from '../../../store/AchillesContext';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useDemoWorkNotifier } from '../registryWork/demoWorkNotify';
import { parseWorkCommand } from './commandParser';
import {
  commandTimestamp,
  confirmWorkPreview,
  editPreviewDraft,
  previewForParsed,
  runImmediateCommand,
  type ConfirmOutcome,
} from './commandEngine';
import {
  clearWorkCommandSurface,
  subscribeWorkCommandSurface,
  workCommandSurfaceSnapshot,
  writeWorkCommandSurface,
  supersedePreviewCommand,
} from './workCommandStore';
import type {
  WorkCommandDraft,
  WorkCommandEntry,
  WorkCommandEnv,
  WorkCommandPreview,
} from './types';

export type WorkCommandSurface = 'inline' | 'drawer';

function appendEntries(
  surfaceKey: string,
  entries: WorkCommandEntry[]
): void {
  writeWorkCommandSurface(surfaceKey, (current) => [...current, ...entries]);
}

function patchEntry(
  surfaceKey: string,
  entryId: string,
  patch: Partial<WorkCommandEntry>
): void {
  writeWorkCommandSurface(surfaceKey, (current) =>
    current.map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry))
  );
}

export function useWorkCommands(surface: WorkCommandSurface) {
  const app = useAchilles();
  const access = useAccess();
  const epoch = useSessionEpoch();
  const notifier = useDemoWorkNotifier();
  const surfaceKey = JSON.stringify([
    surface,
    epoch,
    app.organization.id,
    app.currentUser.id,
  ]);
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkCommandSurface(surfaceKey, listener),
    [surfaceKey]
  );
  const getSnapshot = useCallback(
    () => workCommandSurfaceSnapshot(surfaceKey),
    [surfaceKey]
  );
  const entries = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const tasksAccessible = access.canAccess('tasks');
  const demoRoute = access.route('tasks') === 'demo';
  const localWorkAvailable = app.isDemoMode && tasksAccessible && demoRoute;
  const env: WorkCommandEnv = useMemo(
    () => ({
      actor: app.currentUser,
      orgId: app.organization.id,
      tasks: app.tasks,
      projects: app.projects,
      teams: app.teams,
      users: app.users,
      activeProjectScope: app.activeProjectScope,
      tasksAccessible,
      localWorkAvailable,
      todayIso: WORKSPACE_TODAY_ISO,
    }),
    [
      app.currentUser,
      app.organization.id,
      app.tasks,
      app.projects,
      app.teams,
      app.users,
      app.activeProjectScope,
      tasksAccessible,
      localWorkAvailable,
    ]
  );
  const envRef = useRef(env);
  envRef.current = env;
  const handlersRef = useRef({
    addTask: app.addTask,
    updateTask: app.updateTask,
    navigate: app.navigateToEntity,
    notify: app.showToast,
    notifier,
  });
  handlersRef.current = {
    addTask: app.addTask,
    updateTask: app.updateTask,
    navigate: app.navigateToEntity,
    notify: app.showToast,
    notifier,
  };

  const submit = useCallback(
    (rawPrompt: string): boolean => {
      // API Work commands go through serverWork/copilot; this demo engine only runs on the demo door.
      if (!envRef.current.localWorkAvailable) return false;
      const parsed = parseWorkCommand(rawPrompt, envRef.current);
      if (!parsed) return false;
      const userEntry: WorkCommandEntry = {
        id: createUniqueId('wc-u'),
        role: 'user',
        content: rawPrompt.trim(),
        timestamp: commandTimestamp(),
      };
      if (parsed.kind === 'refused') {
        appendEntries(surfaceKey, [
          userEntry,
          {
            id: createUniqueId('wc-a'),
            role: 'assistant',
            content: parsed.message,
            timestamp: commandTimestamp(),
          },
        ]);
        return true;
      }
      if (parsed.kind === 'clarify') {
        appendEntries(surfaceKey, [
          userEntry,
          {
            id: createUniqueId('wc-a'),
            role: 'assistant',
            content: parsed.message,
            timestamp: commandTimestamp(),
          },
        ]);
        return true;
      }
      if (parsed.kind === 'read') {
        const outcome = runImmediateCommand(
          { ...envRef.current, navigate: handlersRef.current.navigate },
          parsed
        );
        appendEntries(surfaceKey, [
          userEntry,
          {
            id: createUniqueId('wc-a'),
            role: 'assistant',
            content: outcome.content,
            citations: outcome.citations,
            timestamp: commandTimestamp(),
          },
        ]);
        return true;
      }
      const previewOutcome = previewForParsed(envRef.current, parsed);
      if (!previewOutcome.preview) {
        appendEntries(surfaceKey, [
          userEntry,
          {
            id: createUniqueId('wc-a'),
            role: 'assistant',
            content: previewOutcome.error ?? 'That command could not be previewed. Nothing was changed.',
            timestamp: commandTimestamp(),
          },
        ]);
        return true;
      }
      const preview = previewOutcome.preview;
      appendEntries(surfaceKey, [
        userEntry,
        {
          id: createUniqueId('wc-a'),
          role: 'assistant',
          content: `${preview.title} · review the fields and scope before confirming.`,
          preview,
          previewStatus: 'open',
          editableDraft: preview.draft,
          timestamp: commandTimestamp(),
        },
      ]);
      return true;
    },
    [surfaceKey]
  );

  const confirm = useCallback(
    (entryId: string): ConfirmOutcome => {
      const current = workCommandSurfaceSnapshot(surfaceKey).find((entry) => entry.id === entryId);
      if (!current?.preview || current.previewStatus !== 'open') {
        return { ok: false, error: 'This preview is no longer open.' };
      }
      const preview: WorkCommandPreview = current.preview;
      patchEntry(surfaceKey, entryId, { previewStatus: 'confirming', error: undefined });
      const outcome = confirmWorkPreview(envRef.current, preview, {
        actor: envRef.current.actor,
        orgId: envRef.current.orgId,
        addTask: handlersRef.current.addTask,
        updateTask: handlersRef.current.updateTask,
      });
      if (outcome.ok && outcome.result) {
        const people = handlersRef.current.notifier;
        const task = envRef.current.tasks.find((row) => row.id === preview.targetTaskId);
        if (preview.actionId === 'work.createTask' && preview.draft) {
          people.notifyCreated(outcome.result.itemId, {
            title: outcome.result.title,
            projectId: preview.draft.projectId ?? undefined,
            assigneeId: preview.draft.assigneeId,
          });
        } else if (preview.actionId === 'work.assignTask' && task && task.assigneeId !== preview.targetAssigneeId) {
          people.notifyAssigned(task, preview.targetAssigneeId);
        } else if (preview.actionId === 'work.completeTask' && task && task.status !== 'done') {
          people.notifyStatusChanged(task, 'done');
        }
        patchEntry(surfaceKey, entryId, {
          previewStatus: 'confirmed',
          result: outcome.result,
          error: undefined,
        });
        handlersRef.current.notify(
          'Work updated',
          `${outcome.result.title} is ready in Work.`,
          'success'
        );
      } else if (outcome.stale) {
        patchEntry(surfaceKey, entryId, {
          previewStatus: 'stale',
          error: outcome.error ?? 'This draft is no longer valid. Ask again to make a new one.',
        });
      } else {
        patchEntry(surfaceKey, entryId, {
          previewStatus: 'open',
          error: outcome.error ?? 'The change could not be applied. Nothing was written.',
        });
      }
      return outcome;
    },
    [surfaceKey]
  );

  const dismiss = useCallback(
    (entryId: string) => {
      const current = workCommandSurfaceSnapshot(surfaceKey).find((entry) => entry.id === entryId);
      if (!current?.preview || current.previewStatus !== 'open') return;
      patchEntry(surfaceKey, entryId, {
        previewStatus: 'cancelled',
        error: undefined,
      });
    },
    [surfaceKey]
  );

  const edit = useCallback(
    (entryId: string, patch: Partial<WorkCommandDraft>): string | null => {
      const current = workCommandSurfaceSnapshot(surfaceKey).find((entry) => entry.id === entryId);
      if (!current?.preview || current.previewStatus !== 'open') {
        return 'This draft is no longer editable.';
      }
      const outcome = editPreviewDraft(envRef.current, current.preview, patch);
      if (!outcome.preview) {
        const error = outcome.error ?? 'Could not update the draft.';
        patchEntry(surfaceKey, entryId, { error });
        return error;
      }
      supersedePreviewCommand(current.preview.commandId);
      patchEntry(surfaceKey, entryId, {
        preview: outcome.preview,
        previewStatus: 'open',
        editableDraft: outcome.preview.draft,
        error: undefined,
      });
      return null;
    },
    [surfaceKey]
  );

  const clear = useCallback(() => clearWorkCommandSurface(surfaceKey), [surfaceKey]);

  return {
    surfaceKey,
    entries,
    submit,
    confirm,
    dismiss,
    edit,
    clear,
    env,
  };
}

export type WorkCommandController = ReturnType<typeof useWorkCommands>;
