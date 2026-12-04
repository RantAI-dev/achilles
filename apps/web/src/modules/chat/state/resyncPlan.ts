import type { QueryClient } from '@tanstack/react-query';
import { listMessages, type Conversation } from '../../../api/clients/chat';
import type { Transport } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { MessageLog } from './messageLog';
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
