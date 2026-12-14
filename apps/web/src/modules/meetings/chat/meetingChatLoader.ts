import { listMeetingMessages, type MeetingMessage } from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { mergeDedupeAndSort, mergeOlder } from '../../chat/state/messageLog';
import { PAGE_LIMIT } from './meetingChatCatchUp';
import { markOwnPendingAddedByCatchUp, type MeetingMessageLog } from './meetingChatSendQueue';

export interface MeetingChatLoaderDeps {
  transport: Transport;
  meetingId: string;
  selfUserId: string;
  getGeneration: () => number;
  isStale: (gen: number) => boolean;
  isBlocked: () => boolean;
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
  setLoadStatus: (status: 'loading' | 'error' | 'ready') => void;
  onNotFound: () => void;
  ensureCatchUp: () => Promise<void>;
  notify: () => void;
  track: <T>(p: Promise<T>) => Promise<T>;
}

export interface MeetingChatLoader {
  loadLatest(): Promise<void>;
  loadOlder(): Promise<void>;
  abort(): void;
  resetOlderFailed(): void;
  isLoadingLatest(): boolean;
  markLatestDirty(): void;
  getOlderState(): { isLoadingOlder: boolean; olderFailed: boolean };
}

/** Owns latest-page and older-page message loading for the meeting chat sync engine. */
export function createMeetingChatLoader(deps: MeetingChatLoaderDeps): MeetingChatLoader {
  const {
    transport,
    meetingId,
    selfUserId,
    getGeneration,
    isStale,
    isBlocked,
    getLog,
    updateLog,
    setLoadStatus,
    onNotFound,
    ensureCatchUp,
    notify,
    track,
  } = deps;

  let loadLatestInFlight: { promise: Promise<void>; controller: AbortController; gen: number } | null =
    null;
  let latestDirty = false;
  let loadOlderInFlight: AbortController | null = null;
  let isLoadingOlder = false;
  let olderFailed = false;

  function abort(): void {
    loadLatestInFlight?.controller.abort();
    loadLatestInFlight = null;
    latestDirty = false;
    loadOlderInFlight?.abort();
    loadOlderInFlight = null;
    isLoadingOlder = false;
  }

  function resetOlderFailed(): void {
    olderFailed = false;
  }

  function loadLatest(): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked()) return Promise.resolve();
    if (loadLatestInFlight && loadLatestInFlight.gen === gen) {
      return loadLatestInFlight.promise;
    }

    const controller = new AbortController();
    latestDirty = false;
    olderFailed = false;
    setLoadStatus('loading');
    notify();

    const entry = {
      gen,
      controller,
      promise: undefined as unknown as Promise<void>,
    };

    entry.promise = track(
      (async () => {
        try {
          const page = await listMeetingMessages(
            transport,
            meetingId,
            { limit: PAGE_LIMIT },
            controller.signal
          );
          if (isStale(gen)) return;

          // Replace confirmed messages and loadedSeq so sessions lost while away are dropped.
          const deduped = mergeDedupeAndSort<MeetingMessage>([], page.data);
          const maxSeq = deduped.length > 0 ? deduped[deduped.length - 1].seq : 0;
          updateLog((prev) => ({
            // Coming back: an own message stored while away ends its unsent row, as in a catch-up.
            ...(prev.loaded
              ? markOwnPendingAddedByCatchUp(
                  prev,
                  deduped.filter((m) => m.seq > prev.loadedSeq),
                  selfUserId
                )
              : prev),
            messages: deduped,
            loadedSeq: maxSeq,
            olderCursor: page.nextCursor,
            hasOlder: page.nextCursor !== null,
            loaded: true,
          }));
          setLoadStatus('ready');
          notify();

          const dirty = latestDirty;
          latestDirty = false;
          if (loadLatestInFlight === entry) loadLatestInFlight = null;

          if (dirty && !isStale(gen)) {
            await ensureCatchUp();
          }
        } catch (err) {
          if (isStale(gen)) return;
          if (isApiError(err) && err.status === 404) {
            onNotFound();
            return;
          }
          setLoadStatus('error');
          notify();
        } finally {
          if (loadLatestInFlight === entry) loadLatestInFlight = null;
        }
      })()
    );

    loadLatestInFlight = entry;
    return entry.promise;
  }

  async function loadOlder(): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked() || isLoadingOlder) return;
    const current = getLog();
    if (!current || !current.loaded || !current.hasOlder || !current.olderCursor) return;

    const cursor = current.olderCursor;
    const controller = new AbortController();
    loadOlderInFlight = controller;
    isLoadingOlder = true;
    olderFailed = false;
    notify();

    await track(
      (async () => {
        try {
          const page = await listMeetingMessages(
            transport,
            meetingId,
            { cursor, limit: PAGE_LIMIT },
            controller.signal
          );
          if (isStale(gen)) return;
          updateLog((prev) => mergeOlder(prev, page.data, page.nextCursor));
          isLoadingOlder = false;
          olderFailed = false;
          notify();
        } catch (err) {
          if (isStale(gen)) return;
          if (isApiError(err) && err.status === 404) {
            onNotFound();
            return;
          }
          isLoadingOlder = false;
          olderFailed = true;
          notify();
        } finally {
          if (loadOlderInFlight === controller) loadOlderInFlight = null;
        }
      })()
    );
  }

  return {
    loadLatest,
    loadOlder,
    abort,
    resetOlderFailed,
    isLoadingLatest: () => loadLatestInFlight !== null,
    markLatestDirty: () => {
      latestDirty = true;
    },
    getOlderState: () => ({ isLoadingOlder, olderFailed }),
  };
}
