import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingRecordingResponse } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { PortalContainerContext } from '../../../components/ui/portalContainer';
import { MeetingRecordingsPanel } from '../MeetingRecordingsPanel';
import { ALEX_ID } from './meetingPageHarness';

export const MEETING_ID = 'meeting-1';
export const T1 = '2026-12-14T10:00:00.000Z';

export function makeRecording(overrides: Partial<MeetingRecordingResponse> = {}): MeetingRecordingResponse {
  const status = overrides.status ?? 'ready';
  return {
    id: 'rec-1',
    meetingId: MEETING_ID,
    sessionNumber: 1,
    status: 'ready',
    startedBy: ALEX_ID,
    startedAt: '2026-12-14T14:00:00.000Z',
    endedAt: '2026-12-14T14:42:04.000Z',
    endReason: 'host_stopped',
    durationSeconds: 2524,
    sizeBytes: 398_458_880,
    contentType: 'video/mp4',
    isDeletable: status === 'ready' || status === 'failed',
    isDelayed: false,
    expectedReadyAt: null,
    hasMissingPeople: false,
    hasMissingPictures: false,
    createdAt: '2026-12-14T15:00:00.000Z',
    updatedAt: '2026-12-14T15:00:00.000Z',
    ...overrides,
  };
}

export interface FakeRecordingServer {
  recordings: MeetingRecordingResponse[];
  pageSize: number;
  downloadCalls: Array<{ recordingId: string; disposition: string }>;
  downloadMeetingIds: string[];
  deleteCalls: string[];
  listCalls: number;
  // Thrown once by the next DELETE, instead of the delete.
  nextDeleteError: ApiError | null;
  downloadSeq: number;
  nextExpiresAt: string;
  useDemoUrls: boolean;
  failNextInlineDownload: boolean;
  failNextInline404: boolean;
  gatedExternalFetch: Promise<void> | null;
  // While set, every list request waits on it, so a refetch can be held open.
  heldListGate: Promise<void> | null;
  // While true, every list request fails with 503, so a refetch after a delete errors.
  failList: boolean;
  // While set, DELETE waits on it before returning or failing.
  heldDeleteGate: Promise<void> | null;
  failNextDelete: boolean;
}

export function createFakeServer(recordings: MeetingRecordingResponse[], pageSize = 2): FakeRecordingServer {
  return {
    recordings: [...recordings],
    pageSize,
    downloadCalls: [],
    downloadMeetingIds: [],
    deleteCalls: [],
    listCalls: 0,
    nextDeleteError: null,
    downloadSeq: 0,
    nextExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    useDemoUrls: false,
    failNextInlineDownload: false,
    failNextInline404: false,
    gatedExternalFetch: null,
    heldListGate: null,
    failList: false,
    heldDeleteGate: null,
    failNextDelete: false,
  };
}

export function createFakeRuntime(server: FakeRecordingServer, ws?: RuntimeHandle['ws']): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const [pathPart, queryPart] = req.path.split('?');
      const query = new URLSearchParams(queryPart ?? '');
      const segments = pathPart.split('/').filter(Boolean);
      // /v1/meetings/{id}/recordings[/{rid}[/download]]
      const meetingsAt = segments.indexOf('meetings');
      const reqMeetingId = meetingsAt >= 0 ? segments[meetingsAt + 1] ?? '' : '';
      const recordingsAt = segments.indexOf('recordings');
      const recordingId = recordingsAt >= 0 ? segments[recordingsAt + 1] : undefined;

      if (req.method === 'GET' && pathPart.endsWith('/recordings')) {
        server.listCalls += 1;
        const limitRaw = query.get('limit');
        const size = limitRaw ? Number.parseInt(limitRaw, 10) : server.pageSize;
        const offsetRaw = query.get('cursor');
        const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) || 0 : 0;
        if (server.heldListGate) await server.heldListGate;
        if (server.failList) throw new ApiError({ status: 503, code: 'service_unavailable', message: 'Service unavailable.' });
        const data = server.recordings.slice(offset, offset + size);
        const nextCursor = offset + size < server.recordings.length ? String(offset + size) : null;
        return { data, nextCursor } as T;
      }

      if (req.method === 'GET' && pathPart.endsWith('/download') && recordingId) {
        const disposition = query.get('disposition') ?? 'inline';
        server.downloadCalls.push({ recordingId, disposition });
        server.downloadMeetingIds.push(reqMeetingId);
        server.downloadSeq += 1;
        if (disposition === 'inline' && server.failNextInline404) {
          server.failNextInline404 = false;
          throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
        }
        const recording = server.recordings.find((r) => r.id === recordingId);
        if (!recording) throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
        if (disposition === 'inline' && server.failNextInlineDownload) {
          server.failNextInlineDownload = false;
          throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the download.' });
        }
        const url = server.useDemoUrls
          ? `https://blobs.demo.invalid/${recordingId}-${server.downloadSeq}.mp4`
          : `https://s3.example.com/${recordingId}-${server.downloadSeq}.mp4`;
        return {
          recording,
          download: {
            method: 'GET',
            url,
            expiresAt: server.nextExpiresAt,
          },
        } as T;
      }

      if (req.method === 'DELETE' && recordingId) {
        server.deleteCalls.push(recordingId);
        if (server.heldDeleteGate) await server.heldDeleteGate;
        if (server.nextDeleteError) {
          const error = server.nextDeleteError;
          server.nextDeleteError = null;
          throw error;
        }
        if (server.failNextDelete) {
          server.failNextDelete = false;
          throw new ApiError({ status: 500, code: 'internal', message: 'Delete failed.' });
        }
        server.recordings = server.recordings.filter((r) => r.id !== recordingId);
        return undefined as T;
      }

      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };
  const externalFetch: FetchLike = async () => {
    if (server.gatedExternalFetch) {
      const gate = server.gatedExternalFetch;
      server.gatedExternalFetch = null;
      await gate;
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  };
  return {
    ...(ws ? { ws } : {}),
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => externalFetch,
    },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

/** The fullscreen stage box: dialogs portalled from inside must land in this element. */
export function StageBox({ children }: { children: React.ReactNode }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  return (
    <div data-stage-box="" ref={setBox}>
      <PortalContainerContext.Provider value={box}>{children}</PortalContainerContext.Provider>
    </div>
  );
}

export type ToastCall = { title: string; description?: string; tone?: string };

export interface PanelRenderOptions {
  server: FakeRecordingServer;
  isHost?: boolean;
  zone?: string;
  capabilities?: string[];
  children?: React.ReactNode;
}

export function renderWithProviders(opts: PanelRenderOptions) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toasts: ToastCall[] = [];
  const showToast = (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => {
    toasts.push({ title, description, tone });
  };
  const panel = (
    <MeetingRecordingsPanel
      meetingId={MEETING_ID}
      isHost={opts.isHost ?? false}
      viewerZone={opts.zone ?? 'UTC'}
      showToast={showToast}
    />
  );
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={createFakeRuntime(opts.server)}>
        <AccessProvider config={API_ONLY} capabilities={opts.capabilities ?? ['meetings']}>
          <StageBox>{opts.children ?? panel}</StageBox>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { view, qc, toasts, panel };
}

export function captureAnchorClicks() {
  const clicked: Array<{ href: string; download: string; target: string }> = [];
  const orig = document.createElement.bind(document);
  document.createElement = ((tagName: string) => {
    const el = orig(tagName);
    if (tagName.toLowerCase() === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        clicked.push({ href: anchor.href, download: anchor.download, target: anchor.target });
      };
    }
    return el;
  }) as typeof document.createElement;
  return {
    clicked,
    restore: () => {
      document.createElement = orig;
    },
  };
}

export interface VideoStubState {
  currentTime: number;
  playbackRate: number;
  paused: boolean;
  playCalls: number;
  loadCalls: number;
}

export function stubVideo(video: HTMLVideoElement, initial: Partial<VideoStubState>): VideoStubState {
  const state: VideoStubState = {
    currentTime: initial.currentTime ?? 0,
    playbackRate: initial.playbackRate ?? 1,
    paused: initial.paused ?? true,
    playCalls: 0,
    loadCalls: 0,
  };
  const define = (prop: string, descriptor: PropertyDescriptor) => {
    try {
      Object.defineProperty(video, prop, { configurable: true, ...descriptor });
    } catch {
      // Fall through to a plain assignment below.
    }
  };
  define('currentTime', {
    get: () => state.currentTime,
    set: (v: number) => {
      state.currentTime = v;
    },
  });
  define('playbackRate', {
    get: () => state.playbackRate,
    set: (v: number) => {
      state.playbackRate = v;
    },
  });
  define('paused', { get: () => state.paused });
  (video as unknown as { play: () => Promise<void> }).play = () => {
    state.playCalls += 1;
    state.paused = false;
    return Promise.resolve();
  };
  (video as unknown as { load: () => void }).load = () => {
    state.loadCalls += 1;
  };
  return state;
}

export async function findVideo(): Promise<HTMLVideoElement> {
  return waitFor(() => {
    const video = document.querySelector('video');
    if (!video) throw new Error('no video element yet');
    return video as HTMLVideoElement;
  });
}

let objectUrlSeq = 0;

/** Deterministic blob URLs so a test can see exactly which playback URL was revoked, and when. */
export function stubObjectUrls() {
  const created: string[] = [];
  const revoked: string[] = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    objectUrlSeq += 1;
    const url = `blob:mock-${objectUrlSeq}`;
    created.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  return {
    created,
    revoked,
    restore: () => {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    },
  };
}

/** Holds the next playback-resolution fetch until the returned release runs. */
export function gateNextResolve(server: FakeRecordingServer) {
  let release: () => void = () => {};
  server.gatedExternalFetch = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => release();
}

export function rowContaining(text: string | RegExp): HTMLElement {
  const el = screen.getByText(text);
  const row = el.closest('li');
  if (!row) throw new Error(`no row li containing ${String(text)}`);
  return row as HTMLElement;
}
