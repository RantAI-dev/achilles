import type { WorkspaceDataSource } from '../data/dataSource';
import type { WorkspaceAssetContent } from '../types/workspaceAssetContent';
import type { DocSocketClass } from './docSocket';
import type { MediaSessionAdapter } from './media/mediaSession';
import type { components } from './schema.gen';
import type { WsTransport } from './ws';

type MeResponse = components['schemas']['MeResponse'];

/** The demo door's in-process `/v1`: same requests and responses as the server, one session per instance. */
export type DemoFetch = ((path: string, init?: RequestInit) => Promise<Response>) & {
  /** Signs the default persona back in and restores the store to the fixtures. */
  reset(): void;
  /** Points the browser session (requests without a session cookie) at this fixture user. */
  setActingUser(userId: string): void;
};

/** Options for `createDemoFetch` (W1-8b). */
export interface DemoFetchOptions {
  /** What `/v1/auth/me` names in `capabilities`. Default `[]`. */
  capabilities?: readonly string[];
  /** Whether cookieless requests use a browser session that starts signed in. Default `true`. */
  browserSession?: boolean;
}

export interface DemoNotifyDraft {
  recipientId: string;
  kind: string;
  source?: string;
  actorId?: string | null;
  target: {
    type: string;
    id: string;
    parentId?: string | null;
  };
  preview?: string | null;
  groupKey?: string | null;
  groupSeq?: number | null;
  once?: boolean;
}

/**
 * What the demo door brings: the seed workspace, the in-process `/v1` fetch, the signed-in demo
 * session and the in-process socket. Only `src/api/demoRuntime.ts` builds one.
 */
export interface DemoRuntime {
  seedDataSource: WorkspaceDataSource;
  fetch: DemoFetch;
  initialMe: MeResponse;
  ws: WsTransport;
  /** The class that answers `/v1/crdt/{assetId}/ws` in process. */
  DocWebSocket?: DocSocketClass;
  notify?: (draft: DemoNotifyDraft) => void;
  mediaAdapter?: MediaSessionAdapter;
  /** Door 1's app only: adds the example files that carry a version history. */
  showExampleFiles?: () => void;
  /**
   * The prototype content of each workspace asset, keyed by asset id. demoRuntime.ts sets it from the
   * fixture; `createDemoRuntime` alone does not, so the field is optional on the type.
   */
  workspaceContent?: Record<string, WorkspaceAssetContent>;
  /**
   * Door 1 only: the live-store channel audience intersection — the candidate
   * assets every active current channel member may read, or private fallback.
   */
  resolveChannelWorkspaceIntersection?: (
    channelId: string,
    callerId: string,
    candidateAssetIds: string[]
  ) => { kind: 'shared'; assetIds: string[] } | { kind: 'private' };
}
