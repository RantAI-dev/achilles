import type { WorkspaceDataSource } from '../data/dataSource';
import type { components } from './schema.gen';
import type { WsTransport } from './ws';

type MeResponse = components['schemas']['MeResponse'];

/** The demo door's in-process `/v1`: same requests and responses as the server, one session per instance. */
export type DemoFetch = ((path: string, init?: RequestInit) => Promise<Response>) & {
  /** Signs the default persona back in and forgets every other change. */
  reset(): void;
};

/**
 * What the demo door brings: the seed workspace, the in-process `/v1` fetch, the signed-in demo
 * session and the in-process socket. Only `src/api/demoRuntime.ts` builds one.
 */
export interface DemoRuntime {
  seedDataSource: WorkspaceDataSource;
  fetch: DemoFetch;
  initialMe: MeResponse;
  ws: WsTransport;
}
