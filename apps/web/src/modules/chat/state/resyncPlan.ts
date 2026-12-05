import type { QueryClient } from '@tanstack/react-query';
import { listMessages, type Conversation } from '../../../api/clients/chat';
import type { Transport } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import { type MessageLog, mergeNewer } from './messageLog';
import { mergeRefresh } from './messagePatches';
import { pinsQueryKey, threadQueryKey } from './threadLog';

export interface ResyncPlanInput {
  openConversationId: string | null;
  openThreadRootId: string | null;
  pinsOpen: boolean;
  loadedConversationIds: readonly string[];
}

export interface ResyncPlan {
  refetchLatest: string | null;
  refetchThread: string | null;
  refetchPins: string | null;
  unload: string[];
}

/**
 * Decides what a reconnect (`ready` or `resync`) refetches vs unloads so reaction, pin, and thread
 * updates that happened offline are reconciled without refetching every inactive room.
 */
export function planResync(input: ResyncPlanInput): ResyncPlan {
  const { openConversationId, openThreadRootId, pinsOpen, loadedConversationIds } = input;
  return {
    refetchLatest: openConversationId,
    refetchThread: openConversationId !== null && openThreadRootId !== null ? openThreadRootId : null,
    refetchPins: openConversationId !== null && pinsOpen ? openConversationId : null,
    unload: loadedConversationIds.filter((id) => id !== openConversationId),
  };
}

/**
 * The newest seq the reader has seen: the loaded run, or the newest visible message. W2-13 holes
 * mean the loaded run can stop short of the newest visible message.
 */
export function readableSeq(log: MessageLog | undefined, conv: Conversation | undefined): number {
  return Math.max(log?.loadedSeq ?? 0, conv?.lastMessage?.seq ?? 0);
}

export async function executeResyncPlan(opts: {
  navTarget: Omit<ResyncPlanInput, 'loadedConversationIds'>;
  convs: readonly Conversation[];
  transport: Transport;
  queryClient: QueryClient;
  epoch: number;
  pageLimit: number;
  isStopped: () => boolean;
  getLog: (id: string) => MessageLog | undefined;
  updateLog: (id: string, updater: (prev: MessageLog) => MessageLog) => MessageLog;
  hasLoadLatestInFlight: (id: string) => boolean;
  markLatestDirty: (id: string) => void;
  ensureCatchUp: (id: string) => Promise<void>;
}): Promise<void> {
  const {
    navTarget,
    convs,
    transport,
    queryClient,
    epoch,
    pageLimit,
    isStopped,
    getLog,
    updateLog,
    hasLoadLatestInFlight,
    markLatestDirty,
    ensureCatchUp,
  } = opts;

  const loadedConversationIds = queryClient
    .getQueriesData<MessageLog>({ queryKey: ['chat', epoch, 'messages'] })
    .filter(([, log]) => log?.loaded)
    .map(([key]) => key[3] as string);

  const plan = planResync({ ...navTarget, loadedConversationIds });

  for (const id of plan.unload) {
    updateLog(id, (prev) => (prev.loaded ? { ...prev, loaded: false } : prev));
    void queryClient.invalidateQueries({
      queryKey: chatKeys.messages(epoch, id),
      refetchType: 'none',
    });
  }

  const tasks: Promise<void>[] = [];
  if (plan.refetchLatest) {
    const openId = plan.refetchLatest;
    const openLog = getLog(openId);
    const openConv = convs.find((c) => c.id === openId);
    if (openLog?.loaded) {
      tasks.push(
        (async () => {
          const page = await listMessages(transport, openId, { limit: pageLimit });
          if (isStopped()) return;
          const merged = updateLog(openId, (prev) => mergeRefresh(prev, page.data, page.nextCursor));
          if (openConv && openConv.lastSeq > merged.loadedSeq) {
            await ensureCatchUp(openId);
          }
        })()
      );
    } else if (hasLoadLatestInFlight(openId) && openConv && openConv.lastSeq > 0) {
      markLatestDirty(openId);
    }
  }
  if (plan.refetchLatest && plan.refetchThread) {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: threadQueryKey(epoch, plan.refetchLatest, plan.refetchThread),
      })
    );
  }
  if (plan.refetchPins) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: pinsQueryKey(epoch, plan.refetchPins) })
    );
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

export async function catchUpLoadedConversations(opts: {
  convs: readonly Conversation[];
  getLog: (id: string) => MessageLog | undefined;
  hasLoadLatestInFlight: (id: string) => boolean;
  markLatestDirty: (id: string) => void;
  ensureCatchUp: (id: string) => Promise<void>;
}): Promise<void> {
  const catchUps: Promise<void>[] = [];
  for (const conv of opts.convs) {
    const log = opts.getLog(conv.id);
    if (log?.loaded) {
      if (conv.lastSeq > log.loadedSeq) {
        catchUps.push(opts.ensureCatchUp(conv.id));
      }
    } else if (opts.hasLoadLatestInFlight(conv.id) && conv.lastSeq > 0) {
      opts.markLatestDirty(conv.id);
    }
  }
  if (catchUps.length > 0) {
    await Promise.all(catchUps);
  }
}

export async function runAfterSeqCatchUp(opts: {
  id: string;
  limit: number;
  transport: Transport;
  isStopped: () => boolean;
  getLog: (id: string) => MessageLog | undefined;
  updateLog: (id: string, updater: (prev: MessageLog) => MessageLog) => MessageLog;
  /** The conversation's `lastSeq` as the list knows it now. */
  lastSeqOf: (id: string) => number;
}): Promise<void> {
  const current = opts.getLog(opts.id);
  // Catch-up pages a loaded log forward; an unloaded log holds sends until its page is loaded.
  if (!current || !current.loaded) return;
  let cursor: string | undefined;
  const afterSeq = current.loadedSeq;
  // W2-13: hidden replies leave holes in seq, so loadedSeq can stop short of lastSeq for good. The
  // snapshot is the seq this run has fully fetched; a lastSeq that grows mid-run is left for the next run.
  const snapshotSeq = opts.lastSeqOf(opts.id);

  for (;;) {
    if (opts.isStopped()) return;
    const page = await listMessages(
      opts.transport,
      opts.id,
      cursor !== undefined ? { cursor, limit: opts.limit } : { afterSeq, limit: opts.limit }
    );
    if (opts.isStopped()) return;
    if (page.data.length > 0) {
      opts.updateLog(opts.id, (prev) => mergeNewer(prev, page.data));
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  opts.updateLog(opts.id, (prev) =>
    prev.loadedSeq < snapshotSeq ? { ...prev, loadedSeq: snapshotSeq } : prev
  );
}
