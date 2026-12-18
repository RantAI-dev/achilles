import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type {
  WorkProduct,
  WorkProject,
  WorkTeamSummary,
} from '../../../../api/clients/work/contexts';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';
import { createWorkItemsClient } from '../../../../api/clients/work/items';
import { createWorkContextsClient } from '../../../../api/clients/work/contexts';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import {
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
} from '../../../../components/ui/popover';
import { useIsPhone } from '../../../../lib/phone';
import { useAchilles } from '../../../../store/AchillesContext';
import { todayIsoLocal } from '../items/labels';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import type { ContextKey } from '../../workTeams/contract';
import { CopilotPanel } from './CopilotPanel';
import type { PreviewEditPatch } from './CopilotPreviewCard';
import {
  copilotKey,
  fetchDirectory,
  fetchItems,
  fetchProducts,
  fetchProjects,
  fetchTeams,
  loadCopilotRefs,
  type CopilotClients,
} from './data';
import {
  confirmCopilotPreview,
  createIdempotencyKeyStore,
} from './execute';
import { parseCopilotCommand } from './parse';
import { editCopilotPreview, type PreviewContext } from './preview';
import { executeReadCommand, type ReadOutcome } from './reads';
import { resolveWriteCommand } from './submit';
import type {
  CopilotActor,
  CopilotEntry,
  CopilotPreview,
  CopilotRefFailures,
  CopilotRefs,
} from './types';
import { EMPTY_REFS } from './types';

const UNKNOWN_COMMAND =
  'I can help with immediate Work commands. Try “Create task Review launch copy”, “Buat task Cek materi promo tanpa project”, “Assign WRK-2 to Jordan Member”, “Pindahkan WRK-2 ke Website”, “Complete WRK-2”, “Show blockers”, or “Open project Q4 Launch”.';

function stamp(): string {
  return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function entryId(): string {
  return `copilot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ApiWorkCopilot() {
  const app = useAchilles();
  const access = useAccess();
  const transport = useFeatureTransport('tasks');
  const queryClient = useWorkQueryClient();
  const nav = useServerNavigation();
  const isPhone = useIsPhone();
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

  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<CopilotEntry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const keysRef = useRef(createIdempotencyKeyStore());
  const confirmingRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const currentScopeRef = useRef(scopeKey);
  currentScopeRef.current = scopeKey;
  const previousScopeRef = useRef(scopeKey);

  const projectsQuery = useQuery(
    {
      queryKey: copilotKey(scopeKey, 'projects'),
      queryFn: ({ signal }) => fetchProjects(clients.contexts, signal),
      enabled: open,
      staleTime: 30_000,
      retry: false,
    },
    queryClient,
  );
  const productsQuery = useQuery(
    {
      queryKey: copilotKey(scopeKey, 'products'),
      queryFn: ({ signal }) => fetchProducts(clients.contexts, signal),
      enabled: open,
      staleTime: 30_000,
      retry: false,
    },
    queryClient,
  );
  const teamsQuery = useQuery(
    {
      queryKey: copilotKey(scopeKey, 'teams'),
      queryFn: ({ signal }) => fetchTeams(clients.contexts, signal),
      enabled: open,
      staleTime: 30_000,
      retry: false,
    },
    queryClient,
  );
  const directoryQuery = useQuery(
    {
      queryKey: copilotKey(scopeKey, 'directory'),
      queryFn: ({ signal }) => fetchDirectory(clients.transport, signal),
      enabled: open,
      staleTime: 30_000,
      retry: false,
    },
    queryClient,
  );
  const itemsQuery = useQuery(
    {
      queryKey: copilotKey(scopeKey, 'items'),
      queryFn: ({ signal }) => fetchItems(clients.items, signal),
      enabled: open,
      staleTime: 30_000,
      retry: false,
    },
    queryClient,
  );

  const refs = useMemo<CopilotRefs>(
    () => ({
      projects: (projectsQuery.data ?? []) as WorkProject[],
      products: (productsQuery.data ?? []) as WorkProduct[],
      teams: (teamsQuery.data ?? []) as WorkTeamSummary[],
      directory: (directoryQuery.data ?? []) as DirectoryEntryResponse[],
      items: (itemsQuery.data ?? []) as WorkItemSummary[],
    }),
    [projectsQuery.data, productsQuery.data, teamsQuery.data, directoryQuery.data, itemsQuery.data],
  );

  const activeProjectId = nav.state.view.kind === 'project' ? nav.state.view.id : null;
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

  function resetConversation() {
    generationRef.current += 1;
    confirmingRef.current = null;
    keysRef.current.clear();
    setEntries([]);
    setInput('');
    setBusy(false);
  }

  useEffect(() => {
    if (previousScopeRef.current !== scopeKey) {
      previousScopeRef.current = scopeKey;
      resetConversation();
      setOpen(false);
    }
    // Reset when the actor/organization/session scope changes (logout or persona switch).
  }, [scopeKey]);

  function handleOpenChange(next: boolean) {
    if (!next) resetConversation();
    setOpen(next);
  }

  function addAssistant(
    content: string,
    options?: { tone?: CopilotEntry['tone']; preview?: CopilotPreview },
  ) {
    setEntries((previous) => [
      ...previous,
      {
        id: entryId(),
        role: 'assistant',
        content,
        timestamp: stamp(),
        tone: options?.tone,
        preview: options?.preview,
      },
    ]);
  }

  function patchPreview(
    previewId: string,
    update: (preview: CopilotPreview) => CopilotPreview,
  ) {
    setEntries((previous) =>
      previous.map((entry) =>
        entry.preview?.previewId === previewId
          ? { ...entry, preview: update(entry.preview) }
          : entry,
      ),
    );
  }

  function previewContext(refsForPreview: CopilotRefs): PreviewContext {
    return { actor, orgId, scopeKey, refs: refsForPreview };
  }

  function clarifyWithLoadError(
    message: string,
    failures: CopilotRefFailures,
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

  function readRuntime() {
    return {
      nav,
      app,
      access,
      clients,
      queryClient,
      scopeKey,
      scopeProjectId,
      scopeProductId,
      contextKey,
    };
  }

  async function applyRead(
    outcome: ReadOutcome,
    stillCurrent: () => boolean,
  ): Promise<boolean> {
    if (!stillCurrent()) return false;
    if (outcome.invalidate) {
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      if (!stillCurrent()) return false;
    }
    if (outcome.navigate) outcome.navigate();
    addAssistant(outcome.content, { tone: outcome.tone });
    return true;
  }

  async function handleSubmit(raw: string) {
    const prompt = raw.trim();
    if (!prompt || busy) return;
    const generation = generationRef.current;
    const capturedScope = scopeKey;
    const stillCurrent = () =>
      generationRef.current === generation && currentScopeRef.current === capturedScope;
    setInput('');
    setEntries((previous) => [
      ...previous,
      { id: entryId(), role: 'user', content: prompt, timestamp: stamp() },
    ]);
    setBusy(true);
    try {
      const todayIso = todayIsoLocal(new Date());
      const quick = parseCopilotCommand(prompt, {
        refs: EMPTY_REFS,
        actor,
        orgId,
        activeProjectId,
        todayIso,
      });
      if (quick?.kind === 'refused') {
        if (stillCurrent()) addAssistant(quick.message, { tone: 'error' });
        return;
      }
      if (quick?.kind === 'read') {
        const outcome = await executeReadCommand(quick, refs, readRuntime());
        await applyRead(outcome, stillCurrent);
        return;
      }

      const loaded = await loadCopilotRefs(queryClient, clients, scopeKey);
      if (!stillCurrent()) return;
      const parsed = parseCopilotCommand(prompt, {
        refs: loaded.refs,
        actor,
        orgId,
        activeProjectId,
        todayIso,
      });
      if (!parsed) {
        addAssistant(UNKNOWN_COMMAND, { tone: 'info' });
        return;
      }
      if (parsed.kind === 'refused') {
        addAssistant(parsed.message, { tone: 'error' });
        return;
      }
      if (parsed.kind === 'clarify') {
        const clarified = clarifyWithLoadError(parsed.message, loaded.failures);
        addAssistant(clarified.content, { tone: clarified.tone });
        return;
      }
      if (parsed.kind === 'read') {
        const outcome = await executeReadCommand(parsed, loaded.refs, readRuntime());
        await applyRead(outcome, stillCurrent);
        return;
      }

      const outcome = await resolveWriteCommand({
        parsed,
        actor,
        clients,
        ctx: previewContext(loaded.refs),
      });
      if (!stillCurrent()) return;
      if (outcome.invalidate) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        if (!stillCurrent()) return;
      }
      addAssistant(outcome.content, { tone: outcome.tone, preview: outcome.preview });
    } finally {
      if (stillCurrent()) setBusy(false);
    }
  }

  async function handleConfirm(previewId: string) {
    if (confirmingRef.current) return;
    const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
    const preview = entry?.preview;
    if (!preview || preview.status !== 'open' || preview.validationError) return;
    if (
      preview.actorId !== actor.id ||
      preview.orgId !== orgId ||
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
      generationRef.current === generation && currentScopeRef.current === capturedScope;
    confirmingRef.current = previewId;
    patchPreview(previewId, (current) => ({
      ...current,
      status: 'confirming',
      error: undefined,
    }));
    try {
      const outcome = await confirmCopilotPreview(preview, {
        actor,
        orgId,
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
        nav.open({ kind: 'item', id: outcome.result.itemId });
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
  }

  function handleCancel(previewId: string) {
    const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
    if (!entry?.preview || entry.preview.status !== 'open') return;
    keysRef.current.reset(previewId);
    patchPreview(previewId, (current) => ({
      ...current,
      status: 'cancelled',
      error: undefined,
    }));
  }

  function handleEdit(previewId: string, patch: PreviewEditPatch) {
    const entry = entriesRef.current.find((row) => row.preview?.previewId === previewId);
    const preview = entry?.preview;
    if (!preview || preview.status !== 'open' || preview.actionId === 'work.completeTask') return;
    if (
      preview.actorId !== actor.id ||
      preview.orgId !== orgId ||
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
    const next = editCopilotPreview(preview, patch, previewContext(refs));
    keysRef.current.reset(previewId);
    setEntries((previous) =>
      previous.map((row) =>
        row.preview?.previewId === previewId ? { ...row, preview: next } : row,
      ),
    );
  }

  function handleOpenResult(itemId: string) {
    nav.open({ kind: 'item', id: itemId });
  }

  const confirming = entries.some((entry) => entry.preview?.status === 'confirming');
  const panel = (
    <CopilotPanel
      variant={isPhone ? 'dialog' : 'popover'}
      entries={entries}
      input={input}
      busy={busy || confirming}
      actor={actor}
      refs={refs}
      directory={refs.directory}
      onInputChange={setInput}
      onSubmit={(prompt) => void handleSubmit(prompt)}
      onConfirm={(previewId) => void handleConfirm(previewId)}
      onCancel={handleCancel}
      onEdit={handleEdit}
      onOpenResult={handleOpenResult}
      onClose={() => handleOpenChange(false)}
    />
  );

  return (
    <>
      {isPhone ? (
        <>
          <Button
            type="button"
            variant="copilot"
            size="sm"
            aria-label="Work Copilot"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
            className="h-8 gap-1.5 px-2.5 text-xs max-md:h-11"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Copilot</span>
          </Button>
          <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogContent
              title="Work Copilot"
              description="Immediate commands; nothing runs until you confirm."
              className="max-w-[420px] overflow-hidden p-0"
            >
              {panel}
            </DialogContent>
          </Dialog>
        </>
      ) : (
        <PopoverRoot open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger
            render={
              <Button
                variant="copilot"
                size="sm"
                aria-label="Work Copilot"
                className="h-8 gap-1.5 px-2.5 text-xs max-md:h-11"
              />
            }
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Copilot</span>
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            align="end"
            sideOffset={6}
            aria-label="Work Copilot"
            className="w-[400px] max-w-[calc(100vw-16px)] overflow-hidden rounded-xl p-0"
          >
            {panel}
          </PopoverContent>
        </PopoverRoot>
      )}
    </>
  );
}

export const ServerWorkCopilot: React.FC = () => {
  const access = useAccess();
  if (access.route('tasks') !== 'api') return null;
  return <ApiWorkCopilot />;
};
