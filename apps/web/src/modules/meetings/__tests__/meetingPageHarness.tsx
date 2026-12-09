import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { environmentManager, focusManager } from '@tanstack/query-core';
import { cleanup, render } from '@testing-library/react';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { MeetingsModule } from '../MeetingsModule';

// Shared mount helpers for the meeting page tests. Not a test file: the test files register the
// setup and teardown below with beforeEach and afterEach themselves.

export const ALEX_ID = usersFixture[0].id;
export const ALEX_NAME = usersFixture[0].name;
export const JORDAN_ID = usersFixture[1].id;
export const JORDAN_NAME = usersFixture[1].name;

export const ASYNC_FIND_TIMEOUT = { timeout: 8000 };

export type DemoRuntime = ReturnType<typeof createDemoRuntime>;

function makeDataSourceForUser(userId: string) {
  return {
    ...seedWorkspaceDataSource,
    id: `seed-${userId}`,
    loadInitialSnapshot: () => ({
      ...seedWorkspaceDataSource.loadInitialSnapshot(),
      defaultUserId: userId,
    }),
  };
}

/** The data source for one user, for components that render without the module (the bar). */
export function dataSourceForUser(userId: string) {
  return makeDataSourceForUser(userId);
}

export function mountMeetingsPage(demo: DemoRuntime, userId: string = ALEX_ID) {
  demo.fetch.setActingUser(userId);
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider dataSource={makeDataSourceForUser(userId)}>
            <div className="flex h-screen">
              <MeetingsSidebarSection />
              <div className="flex-1">
                <MeetingsModule />
              </div>
            </div>
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export async function postDemo(demo: DemoRuntime, userId: string, path: string, body: unknown = {}): Promise<Response> {
  demo.fetch.setActingUser(userId);
  return demo.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function createMeetingViaApi(
  demo: DemoRuntime,
  hostId: string,
  body: { title: string; kind: string; participantIds: string[]; isLobbyEnabled?: boolean }
): Promise<{ id: string }> {
  const res = await postDemo(demo, hostId, '/v1/meetings', body);
  return (await res.json()) as { id: string };
}

/** Stubs window.matchMedia for the given queries (others do not match). Returns the restore function. */
export function stubMatchMedia(matches: Record<string, boolean>): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: matches[query] ?? false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

/** Every button under `root` has a non-empty accessible name (aria-label, else its text). */
export function expectEveryButtonNamed(root: HTMLElement): void {
  const buttons = Array.from(root.querySelectorAll('button'));
  if (buttons.length === 0) throw new Error('no buttons under the bar');
  for (const button of buttons) {
    const name = (button.getAttribute('aria-label') ?? button.textContent ?? '').trim();
    if (name === '') throw new Error(`a button has no accessible name: ${button.outerHTML.slice(0, 120)}`);
  }
}

// The query client's server check as the test file found it, restored after each test.
const DEFAULT_IS_SERVER = () => typeof window === 'undefined' || 'Deno' in globalThis;

/** Per-test setup for a meeting page DOM test: call from beforeEach. */
export function setupMeetingPageEnvironment(): void {
  environmentManager.setIsServer(() => false);
  focusManager.setFocused(true);
}

/** Per-test teardown for a meeting page DOM test: call from afterEach. */
export async function teardownMeetingPageEnvironment(): Promise<void> {
  cleanup();
  resetAllStores();
  environmentManager.setIsServer(DEFAULT_IS_SERVER);
  focusManager.setFocused(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
}
