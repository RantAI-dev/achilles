import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../../api/clients/work/contexts';
import { createWorkItemsClient } from '../../../../api/clients/work/items';
import { useAchilles } from '../../../../store/AchillesContext';
import { todayIsoLocal } from '../items/labels';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import type { ContextKey } from '../../workTeams/contract';
import type { PreviewEditPatch } from './CopilotPreviewCard';
import { loadCopilotRefs, type CopilotClients } from './data';
import { confirmCopilotPreview, createIdempotencyKeyStore } from './execute';
import { parseCopilotCommand } from './parse';
import { editCopilotPreview, type PreviewContext } from './preview';
import { executeReadCommand, type ReadOutcome } from './reads';
import { resolveWriteCommand } from './submit';
import type {
  CopilotActor,
  CopilotEntry,
  CopilotPreview,
  CopilotRefs,
} from './types';
import { EMPTY_REFS } from './types';

function stamp(): string {
  return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function entryId(): string {
  return `copilot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function clarifyWithLoadError(
  message: string,
  failures: { projects: boolean; directory: boolean; items: boolean },
): { content: string; tone?: CopilotEntry['tone'] } {
  const lower = message.toLowerCase();
  if (failures.projects && lower.includes('project')) {
    return { content: "Couldn't load projects. Try again.", tone: 'error' };
  }
  if (failures.directory && lower.includes('assignee')) {
    return { content: "Couldn't load people. Try again.", tone: 'error' };
  }
  if (failures.items && lower.includes('work item')) {
    return { content: "Couldn't load work items. Try again.", tone: 'error' };
  }
  return { content: message, tone: 'info' };
}

export interface ServerWorkCommandsController {
  kind: 'api';
  entries: CopilotEntry[];
  busy: boolean;
  actor: CopilotActor;
  refs: CopilotRefs;
  submit: (rawPrompt: string) => Promise<boolean>;
  confirm: (previewId: string) => Promise<void>;
  cancel: (previewId: string) => void;
  edit: (previewId: string, patch: PreviewEditPatch) => void;
  clear: () => void;
  openResult: (itemId: string) => void;
}

/**
 * Headless API Work command controller: the global Copilot drawer and inline Home share the same
 * parser, preview, current-access confirmation, idempotency and read/blocker engine as Work's own
 * Copilot. Only confirmed writes reach the Work API; unknown prompts return false for normal chat.
 */
export function useServerWorkCommands(enabled: boolean): ServerWorkCommandsController {
  const app = useAchilles();
  const access = useAccess();
  const transport = useFeatureTransport('tasks');
  const queryClient = useWorkQueryClient();
  const nav = useServerNavigation();
  const scopeKey = nav.scope;
  const orgId = app.organization.id;
  const actor = useMemo<CopilotActor>(
    () => ({
      id: app.currentUser.id,
      name: app.currentUser.name,
      email: app.currentUser.email,
      orgRole: app.currentUser.orgRole,
    }),
    [app.currentUser.id, app.currentUser.name, app.currentUser.email, app.currentUser.orgRole],
  );
  const clients = useMemo<CopilotClients>(
    () => ({
      transport,
      items: createWorkItemsClient(transport),
      contexts: createWorkContextsClient(transport),
    }),
    [transport],
  );

  const activeProjectId =
    nav.state.view.kind === 'project' ? nav.state.view.id : nav.projectId ?? null;
  const scopeProjectId =
    nav.state.view.kind === 'project'
      ? nav.state.view.id
      : nav.state.view.kind === 'product'
        ? undefined
        : nav.projectId;
  const scopeProductId =
    nav.state.view.kind === 'product'
      ? nav.state.view.id
      : nav.state.view.kind === 'project'
        ? undefined
        : nav.productId;
  let contextKey: ContextKey | null = null;
  if (nav.state.view.kind === 'project') contextKey = `project:${nav.state.view.id}`;
  else if (nav.state.view.kind === 'product') contextKey = `product:${nav.state.view.id}`;
  else if (nav.projectId) contextKey = `project:${nav.projectId}`;
  else if (nav.productId) contextKey = `product:${nav.productId}`;

  const [entries, setEntries] = useState<CopilotEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [refs, setRefs] = useState<CopilotRefs>(EMPTY_REFS);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const keysRef = useRef(createIdempotencyKeyStore());
  const confirmingRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const scopeRef = useRef(scopeKey);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const actorRef = useRef(actor);
  actorRef.current = actor;
  const orgRef = useRef(orgId);
  orgRef.current = orgId;

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    generationRef.current += 1;
    keysRef.current.clear();
    confirmingRef.current = null;
    busyRef.current = false;
    refsRef.current = EMPTY_REFS;
    setRefs(EMPTY_REFS);
    setBusy(false);
    setEntries([]);
  }, [scopeKey]);

  useEffect(() => {
    if (enabled) return;
    generationRef.current += 1;
    keysRef.current.clear();
    confirmingRef.current = null;
    busyRef.current = false;
    setBusy(false);
    setEntries([]);
  }, [enabled]);

  const patchPreview = useCallback(
    (previewId: string, update: (preview: CopilotPreview) => CopilotPreview) => {
      setEntries((previous) =>
        previous.map((entry) =>
          entry.preview?.previewId === previewId
            ? { ...entry, preview: update(entry.preview) }
            : entry,
        ),
      );
    },
    [],
  );

  const previewContext = useCallback(
    (currentRefs: CopilotRefs): PreviewContext => ({
      actor: actorRef.current,
      orgId: orgRef.current,
      scopeKey,
      refs: currentRefs,
    }),
    [scopeKey],
  );

  const readRuntime = useMemo(
    () => ({
      nav,
      app,
      access,
      clients,
      queryClient,
      scopeKey,
      scopeProjectId,
      scopeProductId,
      contextKey,
    }),
    [
      nav,
      app,
      access,
      clients,
      queryClient,
      scopeKey,
      scopeProjectId,
      scopeProductId,
      contextKey,
    ],
  );

  const applyRead = useCallback(
    async (
      outcome: ReadOutcome,
      stillCurrent: () => boolean,
    ): Promise<{ content: string; tone?: CopilotEntry['tone'] } | null> => {
      if (!stillCurrent()) return null;
      if (outcome.invalidate) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        if (!stillCurrent()) return null;
      }
      if (outcome.navigate) outcome.navigate();
      return { content: outcome.content, tone: outcome.tone };
    },
    [queryClient],
  );

  const submit = useCallback(
    async (rawPrompt: string): Promise<boolean> => {
      const prompt = rawPrompt.trim();
      if (!prompt || !enabledRef.current || busyRef.current) return false;
      const currentActor = actorRef.current;
      const currentOrg = orgRef.current;
      const todayIso = todayIsoLocal(new Date());
      const quick = parseCopilotCommand(prompt, {
        refs: EMPTY_REFS,
        actor: currentActor,
        orgId: currentOrg,
        activeProjectId,
        todayIso,
      });
      if (!quick) return false;

      const generation = generationRef.current;
      const capturedScope = scopeKey;
      const stillCurrent = () =>
        generationRef.current === generation && scopeRef.current === capturedScope;
      const userEntry: CopilotEntry = {
        id: entryId(),
        role: 'user',
        content: prompt,
        timestamp: stamp(),
      };
      if (quick.kind === 'refused') {
        setEntries((previous) => [
          ...previous,
          userEntry,
          {
            id: entryId(),
            role: 'assistant',
            content: quick.message,
            timestamp: stamp(),
            tone: 'error',
          },
        ]);
        return true;
      }

      if (quick.kind === 'read') {
        if (quick.actionId === 'work.showBlockers' && !access.canAccess('tasks')) {
          setEntries((previous) => [
            ...previous,
            userEntry,
            {
              id: entryId(),
              role: 'assistant',
              content: 'Work is not available for your account. Nothing was changed.',
              timestamp: stamp(),
              tone: 'error',
            },
          ]);
          return true;
        }
        const outcome = await executeReadCommand(quick, refsRef.current, readRuntime);
        const applied = await applyRead(outcome, stillCurrent);
        if (!applied) return true;
        setEntries((previous) => [
          ...previous,
          userEntry,
          {
            id: entryId(),
            role: 'assistant',
            content: applied.content,
            timestamp: stamp(),
            tone: applied.tone,
          },
        ]);
        return true;
      }

      if (!access.canAccess('tasks')) {
        setEntries((previous) => [
          ...previous,
          userEntry,
          {
            id: entryId(),
            role: 'assistant',
            content: 'Work is not available for your account. Nothing was changed.',
            timestamp: stamp(),
            tone: 'error',
          },
        ]);
        return true;
      }

      busyRef.current = true;
      setBusy(true);
      try {
        const loaded = await loadCopilotRefs(queryClient, clients, scopeKey);
        if (!stillCurrent()) return true;
        refsRef.current = loaded.refs;
        setRefs(loaded.refs);
        const parsed = parseCopilotCommand(prompt, {
          refs: loaded.refs,
          actor: currentActor,
          orgId: currentOrg,
          activeProjectId,
          todayIso,
        });
        if (!parsed) return false;

        if (parsed.kind === 'refused') {
          if (!stillCurrent()) return true;
          setEntries((previous) => [
            ...previous,
            userEntry,
            {
              id: entryId(),
              role: 'assistant',
              content: parsed.message,
              timestamp: stamp(),
              tone: 'error',
            },
          ]);
          return true;
        }
        if (parsed.kind === 'clarify') {
          if (!stillCurrent()) return true;
          const clarified = clarifyWithLoadError(parsed.message, loaded.failures);
          setEntries((previous) => [
            ...previous,
            userEntry,
            {
              id: entryId(),
              role: 'assistant',
              content: clarified.content,
              timestamp: stamp(),
              tone: clarified.tone,
            },
          ]);
          return true;
        }
        if (parsed.kind === 'read') {
          const outcome = await executeReadCommand(parsed, loaded.refs, readRuntime);
          const applied = await applyRead(outcome, stillCurrent);
          if (!applied) return true;
          setEntries((previous) => [
            ...previous,
            userEntry,
            {
              id: entryId(),
              role: 'assistant',
              content: applied.content,
              timestamp: stamp(),
              tone: applied.tone,
            },
          ]);
          return true;
        }

        const outcome = await resolveWriteCommand({
          parsed,
          actor: currentActor,
          clients,
          ctx: previewContext(loaded.refs),
        });
        if (!stillCurrent()) return true;
        if (outcome.invalidate) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          if (!stillCurrent()) return true;
        }
        setEntries((previous) => [
          ...previous,
          userEntry,
          {
            id: entryId(),
            role: 'assistant',
            content: outcome.content,
            timestamp: stamp(),
            tone: outcome.tone,
            preview: outcome.preview,
          },
        ]);
        return true;
      } finally {
        busyRef.current = false;
        if (stillCurrent()) setBusy(false);
      }
    },
    [
      access,
      activeProjectId,
      applyRead,
      clients,
      previewContext,
      queryClient,
      readRuntime,
      scopeKey,
    ],
  );

  const confirm = useCallback(
    async (previewId: string): Promise<void> => {
      if (confirmingRef.current) return;
      const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
      const preview = entry?.preview;
      if (!preview || preview.status !== 'open' || preview.validationError) return;
      if (
        preview.actorId !== actorRef.current.id ||
        preview.orgId !== orgRef.current ||
        preview.scopeKey !== scopeKey
      ) {
        patchPreview(previewId, (current) => ({
          ...current,
          status: 'stale',
          error: 'This draft belongs to another session. Ask again.',
        }));
        return;
      }
      if (Date.now() > preview.expiresAt) {
        patchPreview(previewId, (current) => ({
          ...current,
          status: 'stale',
          error: 'This draft expired. Ask again to review a new one.',
        }));
        return;
      }
      const generation = generationRef.current;
      const capturedScope = scopeKey;
      const stillCurrent = () =>
        generationRef.current === generation && scopeRef.current === capturedScope;
      confirmingRef.current = previewId;
      patchPreview(previewId, (current) => ({
        ...current,
        status: 'confirming',
        error: undefined,
      }));
      try {
        const outcome = await confirmCopilotPreview(preview, {
          actor: actorRef.current,
          orgId: orgRef.current,
          scopeKey,
          clients,
          keys: keysRef.current,
        });
        if (!stillCurrent()) return;
        if (outcome.ok && outcome.result) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          if (!stillCurrent()) return;
          patchPreview(previewId, (current) => ({
            ...current,
            status: 'confirmed',
            result: outcome.result,
            error: undefined,
          }));
          return;
        }
        if (outcome.invalidate) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          if (!stillCurrent()) return;
        }
        patchPreview(previewId, (current) => ({
          ...current,
          status: outcome.status ?? 'open',
          error: outcome.error ?? 'The change was not applied. Nothing was written.',
        }));
      } catch {
        if (stillCurrent()) {
          patchPreview(previewId, (current) => ({
            ...current,
            status: 'open',
            error: "Couldn't confirm the change. Nothing was written. Try again.",
          }));
        }
      } finally {
        if (confirmingRef.current === previewId) confirmingRef.current = null;
      }
    },
    [clients, patchPreview, queryClient, scopeKey],
  );

  const cancel = useCallback(
    (previewId: string) => {
      const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
      if (!entry?.preview || entry.preview.status !== 'open') return;
      keysRef.current.reset(previewId);
      patchPreview(previewId, (current) => ({
        ...current,
        status: 'cancelled',
        error: undefined,
      }));
    },
    [patchPreview],
  );

  const edit = useCallback(
    (previewId: string, patch: PreviewEditPatch) => {
      const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
      const preview = entry?.preview;
      if (!preview || preview.status !== 'open' || preview.actionId === 'work.completeTask') {
        return;
      }
      if (
        preview.actorId !== actorRef.current.id ||
        preview.orgId !== orgRef.current ||
        preview.scopeKey !== scopeKey ||
        Date.now() > preview.expiresAt
      ) {
        patchPreview(previewId, (current) => ({
          ...current,
          status: 'stale',
          error: 'This draft is no longer valid. Ask again to review a new one.',
        }));
        return;
      }
      const next = editCopilotPreview(preview, patch, previewContext(refsRef.current));
      keysRef.current.reset(previewId);
      setEntries((previous) =>
        previous.map((row) =>
          row.preview?.previewId === previewId ? { ...row, preview: next } : row,
        ),
      );
    },
    [patchPreview, previewContext, scopeKey],
  );

  const clear = useCallback(() => {
    generationRef.current += 1;
    keysRef.current.clear();
    confirmingRef.current = null;
    busyRef.current = false;
    setBusy(false);
    setEntries([]);
  }, []);

  const openResult = useCallback(
    (itemId: string) => {
      nav.open({ kind: 'item', id: itemId });
    },
    [nav],
  );

  return {
    kind: 'api',
    entries,
    busy,
    actor,
    refs,
    submit,
    confirm,
    cancel,
    edit,
    clear,
    openResult,
  };
}
