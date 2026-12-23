// The Drive's upload queue lives here and not in the screen, one per session: a large upload goes
// on while another module shows and is still attached. Sign-out and another person end it.
import type { QueryClient } from '@tanstack/react-query';
import type { FetchLike, Transport } from '../../../api/http';
import { fileVersionKeys } from '../../../api/queries/fileVersionKeys';
import { invalidateAssetReads, invalidateStorageReads } from '../../../api/queries/workspaceKeys';
import { UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from '../../../api/uploadLimits';
import type { WsTransport } from '../../../api/ws';
import { asRecord } from '../../../lib/frameRecord';
import { registerBeforeSignOut } from '../../../store/beforeSignOut';
import { registerStoreReset } from '../../../store/resetRegistry';
import { RefreshScheduler } from './refreshScheduler';
import { sessionResumeRecords } from './resumeRecords';
import type { UploadDoor } from './uploadQueueTypes';
import { DriveUploadQueue } from './useDriveUploads';
import type { UploadClock } from './uploadWaits';

export interface DriveSessionKey {
  epoch: number;
  userId: string;
  orgId: string;
}

export interface DriveSessionDeps {
  transport: Transport;
  external: FetchLike;
  /** The door of the version routes. */
  versionDoor: UploadDoor;
  ws?: WsTransport;
  queryClient: QueryClient;
}

export interface DriveUploadSession {
  readonly queue: DriveUploadQueue;
  readonly scheduler: RefreshScheduler;
  /** Rows whose storage banner was dismissed. They outlive the screen, as their rows do. */
  readonly dismissedQuotaRows: Set<string>;
  /** The session's upload limits, written by the screen whenever it renders. */
  limits: UploadLimits;
  /** The Drive screen shows; the answer is what leaving it does. */
  attach(): () => void;
}

interface Session extends DriveUploadSession {
  /** `keep` is a page reload: the server and the resume records stay as they are. */
  end(keep?: boolean): void;
}

const sessions = new Map<string, Session>();
let testClock: UploadClock | undefined;

/** The blob whose check a live message says has ended. */
function checkedBlobId(frame: unknown): string | null {
  const outer = asRecord(frame);
  const event = outer?.type === 'event' ? asRecord(outer.event) : null;
  if (event?.type !== 'blob.verified' && event?.type !== 'blob.failed') return null;
  const blobId = asRecord(event.data)?.blobId;
  return typeof blobId === 'string' ? blobId : null;
}

function createSession(key: DriveSessionKey, deps: DriveSessionDeps): Session {
  const { transport, external, versionDoor, ws, queryClient } = deps;
  const scheduler = new RefreshScheduler(() => {
    void invalidateAssetReads(queryClient, key.epoch);
    void invalidateStorageReads(queryClient, key.epoch);
    void queryClient.invalidateQueries({ queryKey: fileVersionKeys.all(key.epoch) });
  });
  const records = sessionResumeRecords(key.userId, key.orgId);
  let restored = false;
  let screens = 0;
  const queue = new DriveUploadQueue({
    transport,
    external,
    versionDoor,
    onStale: () => scheduler.request(),
    records,
    clock: testClock,
    getUploadLimits: () => session.limits,
    onAttached: () => scheduler.request(),
    onBlobCancelled: () => scheduler.request(),
    onThumbnailStored: () => scheduler.request(),
  });

  const offFrame = ws?.onFrame((frame) => {
    const blobId = checkedBlobId(frame);
    if (blobId !== null) queue.wake(blobId);
  });
  const offResync = ws?.onResync(() => queue.wake());

  const askBeforeClosing = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  let asking = false;
  queue.subscribe(() => {
    const needed = queue.isSendingLarge();
    if (needed === asking) return;
    asking = needed;
    if (needed) window.addEventListener('beforeunload', askBeforeClosing);
    else window.removeEventListener('beforeunload', askBeforeClosing);
  });

  const session: Session = {
    queue,
    scheduler,
    dismissedQuotaRows: new Set(),
    limits: UNKNOWN_UPLOAD_LIMITS,
    attach() {
      screens += 1;
      scheduler.activate();
      if (!restored) {
        restored = true;
        void queue.restore(records.list());
      }
      return () => {
        screens -= 1;
        if (screens > 0) return;
        scheduler.settle();
        queue.leave();
      };
    },
    end(keep = false) {
      offFrame?.();
      offResync?.();
      if (keep) queue.drop();
      else {
        queue.destroy();
        records.clear();
      }
      scheduler.dispose(false);
    },
  };
  return session;
}

export function driveUploadSession(key: DriveSessionKey, deps: DriveSessionDeps): DriveUploadSession {
  const id = `${key.epoch}:${key.userId}:${key.orgId}`;
  let session = sessions.get(id);
  // Never ends another one here: this runs in a render, and two people's screens in one page would
  // end each other without end. Every switch, sign-out and demo reset runs a store reset instead.
  if (!session) sessions.set(id, (session = createSession(key, deps)));
  return session;
}

function endSessions(keep = false): void {
  sessions.forEach((session) => session.end(keep));
  sessions.clear();
}

registerBeforeSignOut((signal) => {
  const sending = [...sessions.values()]
    .map((session) => session.queue.stopForSignOut(signal))
    .filter((sent) => sent !== null);
  return sending.length > 0 ? Promise.allSettled(sending) : null;
});

registerStoreReset(() => {
  endSessions();
});

/** What a page reload does to the uploads. For tests. */
export function dropDriveUploads(): void {
  endSessions(true);
}

/** Lets a test drive the waits of the next session. */
export function setDriveUploadClock(clock: UploadClock | undefined): void {
  testClock = clock;
}
