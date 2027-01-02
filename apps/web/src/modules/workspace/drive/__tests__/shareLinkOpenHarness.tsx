// The shared mounting pieces of the share-link opening tests: the full shell on the demo door
// at `/share/<token>`, with every request recorded and, where a test needs it, rewritten.
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { WsTransport } from '../../../../api/ws';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import type { WorkspaceDataSource } from '../../../../data/dataSource';
import type { DemoStore } from '../../../../demo/store';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import {
  ALEX_ID,
  JORDAN_ID,
  PersonaSwitcher,
  driveRuntime,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

export const LINK_DOC = 'Shared link document';
export const NOT_AVAILABLE = 'This file is not available. It may have been moved, or your access changed.';
export const UNKNOWN_LINK = 'This share link does not work. Ask the person who sent it for a new link.';
/** The title as a level-1 heading; the header and the editor each render one. */
export const findDocHeadings = () => screen.findAllByRole('heading', { level: 1, name: LINK_DOC });

interface CreateLinkedOptions {
  kind?: string;
  title?: string;
  expiresAt?: string;
}

/** A file Alex created and linked on the demo door itself, before mounting. */
export async function createLinkedDoc(role = 'viewer', audience = 'members', options: CreateLinkedOptions = {}) {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const headers = { 'content-type': 'application/json' };
  // A closed kind is made behind the API, as a row written before the closure.
  const requested = options.kind ?? 'doc';
  const closed = requested === 'doc' || requested === 'sheet' || requested === 'slide';
  const docRes = await demoRuntime!.fetch('/v1/workspace/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: closed ? 'base' : requested, title: options.title ?? LINK_DOC }),
  });
  const doc = (await docRes.json()) as { id: string };
  if (closed) (demoRuntime!.fetch as unknown as { store: DemoStore }).store.workspace.assets.get(doc.id)!.kind = requested;
  const linkRes = await demoRuntime!.fetch(`/v1/workspace/assets/${doc.id}/share-links`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ role, audience, ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) }),
  });
  const link = (await linkRes.json()) as { id: string; token: string };
  return { assetId: doc.id, linkId: link.id, token: link.token };
}

/** Gives Jordan a grant on Alex's file; hands back the grant id so it can be lowered or removed. */
export async function grantJordan(assetId: string, role: string): Promise<string> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/grants`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'jordan@rantai.test', role, notify: false }),
  });
  const grant = (await res.json()) as { id: string };
  return grant.id;
}

/** Takes Jordan's grant away, as Alex. */
export async function removeJordanGrant(assetId: string, grantId: string): Promise<void> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/grants/${grantId}`, { method: 'DELETE' });
}

/** Stars Alex's file as Jordan, while Jordan can still view it. */
export async function starAsJordan(assetId: string): Promise<void> {
  demoRuntime!.fetch.setActingUser(JORDAN_ID);
  await demoRuntime!.fetch(`/v1/workspace/assets/${assetId}/star`, { method: 'PUT' });
}

/** The demo snapshot opening as `userId`, so the opener's one open runs as that person. */
function personaDataSource(userId: string): WorkspaceDataSource {
  return {
    id: `seed-demo-${userId}`,
    mode: 'demo',
    loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: userId }),
  };
}

export function mountShareLink(
  personaId: string,
  token: string,
  recorded: RecordedRequest[] = [],
  rewrite?: DemoRewrite,
  options: { ws?: WsTransport; client?: QueryClient; strict?: boolean } = {}
) {
  window.history.replaceState(null, '', `/share/${token}`);
  const runtime: RuntimeHandle = driveRuntime(recorded, rewrite);
  if (options.ws) runtime.ws = options.ws;
  const app = (
    <AchillesProvider dataSource={personaDataSource(personaId)}>
      <TooltipProvider>
        <PersonaSwitcher />
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  const placed = options.strict ? <React.StrictMode>{app}</React.StrictMode> : app;
  const routed = <RuntimeProvider runtime={runtime}>{placed}</RuntimeProvider>;
  return render(
    options.client ? <QueryClientProvider client={options.client}>{routed}</QueryClientProvider> : routed
  );
}

/** A socket stand-in the test drives by hand, delivered through the runtime handle. */
export function fakeWsTransport() {
  const handlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();
  const ws: WsTransport = {
    connect() {},
    disconnect() {},
    send() {},
    state: () => 'open',
    onFrame(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    onResync(handler) {
      resyncHandlers.add(handler);
      return () => {
        resyncHandlers.delete(handler);
      };
    },
  };
  return {
    ws,
    emit: (frame: unknown) => [...handlers].forEach((h) => h(frame)),
    emitResync: () => [...resyncHandlers].forEach((h) => h()),
  };
}

/** Holds the open answer until `settle`, so the loading state and address timing are visible. */
export function gatedOpen() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rewrite: DemoRewrite = async (req, body) => {
    if (req.method === 'POST' && req.path.endsWith('/share-links/open')) await gate;
    return body;
  };
  /** Lets the answer go and waits until whatever it does has happened. */
  const settle = () =>
    act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
  return { rewrite, release: () => release(), settle };
}

/** The document editor's own text field (three rows), among any other text boxes on screen. */
function docField(): HTMLTextAreaElement | undefined {
  return screen
    .queryAllByRole('textbox')
    .find(
      (el): el is HTMLTextAreaElement =>
        el.tagName === 'TEXTAREA' && el.getAttribute('rows') === '3'
    );
}

/** The document editor's text field, editable: not disabled and not read-only. */
export async function findEnabledEditor(): Promise<HTMLTextAreaElement> {
  let field: HTMLTextAreaElement | undefined;
  await waitFor(() => {
    field = docField();
    if (!field || field.disabled || field.readOnly) throw new Error('editor field not enabled');
  });
  return field!;
}

/** The document editor's text field, not editable. */
export async function findDisabledEditor(): Promise<HTMLTextAreaElement> {
  let field: HTMLTextAreaElement | undefined;
  await waitFor(() => {
    field = docField();
    if (!field || !(field.disabled || field.readOnly)) throw new Error('editor field still enabled');
  });
  return field!;
}

/** Everything a query client keeps, as text: where a kept token would show itself. */
export function cacheText(client: QueryClient): string {
  return JSON.stringify({
    queries: client.getQueryCache().getAll().map((q) => [q.queryKey, q.state.data]),
    mutations: client.getMutationCache().getAll().map((m) => m.state.variables),
  });
}
