// Mounts the version history panel alone on the demo door, with every request recorded and, where a
// test needs it, held back, failed before it lands or failed after it did.
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../api/demoRuntime';
import { ApiError } from '../../../api/errors';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { DocumentVersion, RestoredDocumentVersion } from '../../../api/clients/docVersions';
import type { RestoreOutcome } from '../../../lib/docSync/types';
import { PHONE_QUERY } from '../../../lib/phone';
import { VersionHistoryPanel } from '../VersionHistoryPanel';

export const LAUNCH_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
export const ONBOARDING_ID = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';

/** Sees each request before the demo does: `pass` runs it and hands back its answer. */
export type Script = (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown>;

export const is = (req: TransportRequest, method: string, ending: RegExp) =>
  req.method === method && ending.test(req.path.split('?')[0]);
export const LIST = /\/versions$/;
export const STATE = /\/versions\/[^/]+\/state$/;
export const VERSION = /\/versions\/[^/]+$/;
export const RESTORE = /\/restore$/;

export const failure = (status: number) =>
  new ApiError({
    status,
    code: status === 0 || status === 503 ? 'unavailable' : status === 409 ? 'conflict' : status === 403 ? 'permission_denied' : 'not_found',
    message: 'm',
  });

/** An answer the test lets go of when it likes. */
export function held() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release: () => act(async () => release()) };
}

export const settle = (ms = 20) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Which layout the window has: only the two queries the panel asks about answer. */
export function setViewport(kind: 'wide' | 'medium' | 'phone'): void {
  window.matchMedia = ((query: string) =>
    ({
      matches:
        kind === 'wide' ? query === '(min-width: 1024px)' : kind === 'phone' && (query === PHONE_QUERY || query === '(width < 40rem)'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

export interface Mounted {
  requests: TransportRequest[];
  /** What `onOpenChange` was called with, in order. */
  openChanges: boolean[];
  restored: RestoredDocumentVersion[];
  refusals: number[];
  /** 'started', then each outcome, in order. */
  restoreEvents: ('started' | RestoreOutcome)[];
}

export function mountPanel(assetId: string = LAUNCH_ID, script?: Script): Mounted {
  const demo = demoRuntime!;
  const inner = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const seen: Mounted = { requests: [], openChanges: [], restored: [], refusals: [], restoreEvents: [] };
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      seen.requests.push(req);
      const pass = () => inner.request<unknown>(req);
      return (script ? script(req, pass) : pass()) as Promise<T>;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  const Host = () => {
    const [open, setOpen] = useState(true);
    return (
      <VersionHistoryPanel
        assetId={assetId}
        title="Q4 Product Launch Plan"
        open={open}
        onOpenChange={(next) => {
          seen.openChanges.push(next);
          setOpen(next);
        }}
        onRestored={(done) => seen.restored.push(done)}
        onRestoreStarted={() => seen.restoreEvents.push('started')}
        onRestoreSettled={(outcome) => seen.restoreEvents.push(outcome)}
        onAccessRefused={() => seen.refusals.push(1)}
        renderPreview={(state: Uint8Array, version: DocumentVersion) => (
          <p data-testid="preview" data-version={version.id}>
            {state.length} bytes
          </p>
        )}
      />
    );
  };

  render(
    <QueryClientProvider client={client}>
      <RuntimeProvider runtime={runtime}>
        <Host />
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return seen;
}

/** The versions as the demo door has them now, newest first. */
export async function demoVersions(assetId: string = LAUNCH_ID): Promise<DocumentVersion[]> {
  const res = await demoRuntime!.fetch(`/v1/crdt/${assetId}/versions?limit=200`);
  return ((await res.json()) as { data: DocumentVersion[] }).data;
}

export async function demoName(name: string, assetId: string = LAUNCH_ID): Promise<void> {
  const res = await demoRuntime!.fetch(`/v1/crdt/${assetId}/versions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`naming answered ${res.status}`);
}

export const list = () => screen.findByRole('list', { name: 'Versions' });
export async function rows(): Promise<HTMLElement[]> {
  return within(await list()).getAllByRole('button');
}
export async function row(text: string | RegExp): Promise<HTMLElement> {
  const found = (await rows()).filter((button) =>
    typeof text === 'string' ? button.textContent!.includes(text) : text.test(button.textContent!),
  );
  if (found.length === 0) throw new Error(`no row holds ${String(text)}`);
  return found[0];
}
export const click = (element: Element) => userEvent.click(element);
export async function press(name: string | RegExp): Promise<void> {
  await screen.findByRole('button', { name });
  // Asked again each time: a redraw can replace the button while it is disabled.
  await waitFor(() => {
    const button = screen.getByRole('button', { name }) as HTMLButtonElement;
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') throw new Error(`${String(name)} is disabled`);
  });
  await click(screen.getByRole('button', { name }));
}
export const focused = () => document.activeElement as HTMLElement;
