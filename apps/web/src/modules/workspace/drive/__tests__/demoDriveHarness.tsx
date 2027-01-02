// The shared mounting pieces of the API Drive tests: the full shell on the demo door, with
// every request recorded and, where a test needs it, rewritten (a viewer role, a refused move).
import type { ReactNode } from 'react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { UploadLimits } from '../../../../api/uploadLimits';
import { demoRuntime, demoStore } from '../../../../api/demoRuntime';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import usersFixture from '../../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';

/** The demo store behind `demoRuntime`, shared with harnesses that must look behind the API. */
export const demoDriveStore = demoStore;

const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;

/** The fixture personas: owner, admins, leads, plain members and the guest. */
export const ALEX_ID = personaId('alex@rantai.test');
export const JORDAN_ID = personaId('jordan@rantai.test');
export const MAYA_ID = personaId('maya@rantai.test');
export const CHRIS_ID = personaId('chris@rantai.test');
export const ELENA_ID = personaId('elena@rantai.test');
export const DAVID_ID = personaId('david@rantai.test');
export const TAYLOR_ID = personaId('taylor@northstar.test');

/** Set by `PersonaSwitcher` on mount; call inside `act` to become another fixture persona. */
export let switchToUser: ((userId: string) => void) | null = null;
/** The context's navigation and create-place setters, captured for tests that drive the shell. */
export let navigateToEntity: ((module: string, entityId?: string) => void) | null = null;
export let openWorkspaceAsset: ((assetId: string) => void) | null = null;
export let setSelectedSpace: ((spaceId: string | null) => void) | null = null;
export let setProjectScope: ((projectId: string | null) => void) | null = null;
export let addBaseRecord: ((tableId: string, title: string, department: string) => string) | null =
  null;
export let resetDemoData: (() => void) | null = null;

/** What one mounted page does. With two of them, the shared setters above belong to the last to render. */
export interface PageSetters {
  switchToUser(userId: string): void;
  openWorkspaceAsset(assetId: string): void;
}

export function PersonaSwitcher({ page }: { page?: PageSetters }) {
  const {
    switchCurrentUser,
    navigateToEntity: navigate,
    openWorkspaceAsset: openAsset,
    setSelectedSpaceId,
    setActiveProjectScope,
    addBaseRecord: addRecord,
    resetDemoData: reset,
  } = useAchilles();
  switchToUser = switchCurrentUser;
  navigateToEntity = navigate as (module: string, entityId?: string) => void;
  openWorkspaceAsset = openAsset;
  setSelectedSpace = setSelectedSpaceId;
  setProjectScope = setActiveProjectScope;
  addBaseRecord = addRecord;
  resetDemoData = reset;
  if (page) Object.assign(page, { switchToUser: switchCurrentUser, openWorkspaceAsset: openAsset });
  return null;
}

export const ENGINEERING_SPACE_ID = '00637132-63b1-519f-89a2-5521e22275b6';
export const PERSONAL_SCRATCHPAD_ID = '15718811-c6cc-56b4-b98e-0a813df1cda0';
export const Q4_LAUNCH_PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

/** Rewrites one demo answer before the hook sees it. Throwing refuses the request. */
export type DemoRewrite = (req: TransportRequest, body: unknown) => unknown;

/** Creates `count` files in My Drive on the demo door itself, to fill more than one page. */
export async function createBulkFiles(count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    const res = await demoRuntime!.fetch('/v1/workspace/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'base', title: `Bulk ${i}`, spaceId: null }),
    });
    if (res.status !== 201) throw new Error(`bulk create answered ${res.status}`);
  }
}

/** The demo store outlives one test, so each test starts from the fixtures. */
export function resetDemo(): void {
  demoRuntime!.fetch.reset();
}

/** The demo door as a runtime handle, recording requests and applying `rewrite` if given. */
export function driveRuntime(
  recorded: RecordedRequest[],
  rewrite?: DemoRewrite
): RuntimeHandle {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      recorded.push({ method: req.method, path: req.path, body: req.body });
      const body = await demoTransport.request<unknown>(req);
      return (rewrite ? rewrite(req, body) : body) as T;
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId: string) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
  };
}

interface MountOptions {
  /** An api-mode door with these capabilities: the branch way to lose the tasks door. */
  access?: { capabilities: string[]; migrated: string[]; hybrid?: boolean };
  /** The session's upload limits, as `/me` would name them on this door. */
  uploadLimits?: UploadLimits;
  /** A test-only probe rendered inside the providers, beside the shell. */
  extra?: ReactNode;
  /** The app's own client retries; without one the hooks use a fallback that does not. */
  client?: QueryClient;
}

/** The Drive on the demo door, at /workspace, optionally behind a restricted AccessProvider. */
export function mountDrive(runtime?: RuntimeHandle, options: MountOptions = {}) {
  window.history.replaceState(null, '', '/workspace');
  const shell = (
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        {options.extra}
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  const placed = options.access ? (
    <AccessProvider
      config={{ mode: 'api', hybrid: options.access.hybrid ?? false }}
      capabilities={options.access.capabilities}
      migrated={options.access.migrated}
      uploadLimits={options.uploadLimits}
    >
      {shell}
    </AccessProvider>
  ) : options.uploadLimits ? (
    <AccessProvider
      config={{ mode: 'demo', hybrid: false }}
      capabilities={[]}
      migrated={[]}
      uploadLimits={options.uploadLimits}
    >
      {shell}
    </AccessProvider>
  ) : (
    shell
  );
  const routed = runtime ? <RuntimeProvider runtime={runtime}>{placed}</RuntimeProvider> : placed;
  return render(
    options.client ? <QueryClientProvider client={options.client}>{routed}</QueryClientProvider> : routed
  );
}

/** Waits until a recorded request matches, and hands it back. */
export async function waitForRequest(
  recorded: RecordedRequest[],
  matches: (req: RecordedRequest) => boolean
): Promise<RecordedRequest> {
  let found: RecordedRequest | undefined;
  await waitFor(() => {
    found = recorded.find(matches);
    if (!found) throw new Error('request not recorded yet');
  });
  return found!;
}
