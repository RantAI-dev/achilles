// Mounts the file version history panel alone on an isolated demo door, with every request recorded
// and, where a test needs it, held back, failed or rewritten.
import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../../api/errors';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { ENGINEERING_SPACE, newFile, newVersion, type Person } from '../../../../demo/__tests__/fileVersionsHarness';
import usersFixture from '../../../../demo/fixtures/users.json';
import { DemoStore } from '../../../../demo/store';
import { createDemoFetchWithStore } from '../../../../demo/transport';
import { PHONE_QUERY } from '../../../../lib/phone';
import { FileVersionHistoryPanel } from '../FileVersionHistoryPanel';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Sees each request before the demo does: `pass` runs it and hands back its answer. */
export type Script = (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown>;

export const is = (req: TransportRequest, method: string, ending: RegExp) =>
  req.method === method && ending.test(req.path.split('?')[0]);
export const LIST = /\/versions$/;
export const PIN = /\/versions\/[^/]+$/;
export const RESTORE = /\/restore$/;
export const DOWNLOAD = /\/download$/;

export const failure = (status: number, code?: string) =>
  new ApiError({
    status,
    code:
      code ??
      (status === 0 || status === 503
        ? 'unavailable'
        : status === 409
          ? 'conflict'
          : status === 403
            ? 'permission_denied'
            : 'not_found'),
    message: 'm',
  });

/** One person on a demo store of their own door. The DOM of the tests keeps no session cookie. */
function personOn(store: DemoStore, email: string): Person {
  const fetch = createDemoFetchWithStore(store);
  fetch.setActingUser(usersFixture.find((user) => user.email === email)!.id);
  return { fetch, transport: createFetchTransport({ fetch, baseUrl: '' }) };
}

/** Alex and Jordan, both editors of one Engineering file with three versions, made `daysAgo`. */
export async function threeVersions(daysAgo = 0) {
  const store = new DemoStore();
  store.nowMs = () => Date.now() - daysAgo * DAY_MS;
  const alex = personOn(store, 'alex@rantai.test');
  const jordan = personOn(store, 'jordan@rantai.test');
  const file = await newFile(alex, { filename: 'plan.pdf', text: 'one' }, ENGINEERING_SPACE);
  await newVersion(alex, file.id, { filename: 'plan.pdf', text: 'two two' });
  await newVersion(jordan, file.id, { filename: 'plan-final.pdf', text: 'three three three' });
  return { store, alex, jordan, file };
}

export type World = Awaited<ReturnType<typeof threeVersions>>;

/** Which layout the window has: only the queries the panel asks about answer. */
export function setViewport(kind: 'wide' | 'medium' | 'phone'): void {
  window.matchMedia = ((query: string) =>
    ({
      matches:
        kind === 'wide'
          ? query === '(min-width: 1024px)'
          : kind === 'phone' && (query === PHONE_QUERY || query === '(width < 40rem)'),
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
  stops: number[];
  openChanges: boolean[];
  /** Reads everything again, as a focus or a reconnect does. */
  reread: () => Promise<void>;
}

export function mountPanel(person: Person, assetId: string, script?: Script): Mounted {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      const pass = () => person.transport.request<unknown>(req);
      return (script ? script(req, pass) : pass()) as Promise<T>;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => person.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const seen: Mounted = {
    requests,
    stops: [],
    openChanges: [],
    reread: () => act(() => client.invalidateQueries()),
  };

  const Host = () => {
    const [open, setOpen] = useState(false);
    const opener = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={opener} type="button" onClick={() => setOpen(true)}>
          Open history
        </button>
        <FileVersionHistoryPanel
          assetId={assetId}
          title="plan.pdf"
          open={open}
          onOpenChange={(next) => {
            seen.openChanges.push(next);
            setOpen(next);
          }}
          onStopped={() => seen.stops.push(1)}
          finalFocus={opener}
          renderPreview={(version, { mint }) => (
            <p data-testid="preview" data-version={version.id}>
              {version.filename}
              <button type="button" onClick={() => void mint('inline').catch(() => undefined)}>
                Mint
              </button>
            </p>
          )}
        />
      </>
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

/** Mounts and opens the panel, as a person does. */
export async function openPanel(person: Person, assetId: string, script?: Script): Promise<Mounted> {
  const seen = mountPanel(person, assetId, script);
  await userEvent.click(screen.getByRole('button', { name: 'Open history' }));
  await screen.findByRole('dialog', { name: 'Version history' });
  return seen;
}

export const list = () => screen.findByRole('list', { name: 'Versions' });
export async function rows(): Promise<HTMLElement[]> {
  return within(await list()).getAllByRole('button');
}
export async function row(number: number): Promise<HTMLElement> {
  const found = (await rows()).find((button) => button.textContent!.startsWith(`Version ${number}`));
  if (!found) throw new Error(`no row for version ${number}`);
  return found;
}
export const click = (element: Element) => userEvent.click(element);
export async function press(name: string | RegExp): Promise<void> {
  await waitFor(() => {
    const button = screen.getByRole('button', { name });
    if (button.getAttribute('aria-disabled') === 'true') throw new Error(`${String(name)} is busy`);
  });
  await click(screen.getByRole('button', { name }));
}
export const focused = () => document.activeElement as HTMLElement;
export const message = () => screen.getByTestId('version-message');
