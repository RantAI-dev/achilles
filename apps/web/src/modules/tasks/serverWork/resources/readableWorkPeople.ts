import { useQuery } from '@tanstack/react-query';
import type { Transport } from '../../../../api/http';
import { createWorkItemsClient } from '../../../../api/clients/work/items';
import { formatMutationError } from '../../../../api/errors';
import {
  resolveWorkRecipients,
  shareAssetWithWorkPeople,
  type ShareOutcome,
  type WorkPeopleTarget,
  type WorkPerson,
} from '../../attachments/workPeople';
import { useServerNavigation, useWorkQueryClient } from '../navigation';

/**
 * The given people who can open the item now. Somebody stays its reporter or watcher after losing
 * access to it, so a file on the item must not be shared with them for that alone.
 */
async function readableWorkPeople(
  transport: Transport,
  itemId: string,
  people: readonly WorkPerson[],
  signal?: AbortSignal,
): Promise<WorkPerson[]> {
  const items = createWorkItemsClient(transport);
  const canRead = await Promise.all(
    people.map(async (person) => {
      let cursor: string | undefined;
      do {
        const page = await items.listWorkItemMentionCandidates(
          itemId,
          { q: person.name, limit: 100, cursor },
          signal,
        );
        if (page.data.some((candidate) => candidate.id === person.id)) return true;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return false;
    }),
  );
  return people.filter((_, index) => canRead[index]);
}

/** Who a file attached to this item would be shared with, and what to say until that is known. */
export function useReadableWorkPeople(
  transport: Transport,
  itemId: string,
  itemVersion: number,
  people: readonly WorkPerson[],
  enabled: boolean,
): { people: readonly WorkPerson[]; note: string | undefined } {
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const query = useQuery(
    {
      queryKey: ['work', scope, 'share-people', itemId, itemVersion, people.map((person) => person.id)],
      queryFn: ({ signal }) => readableWorkPeople(transport, itemId, people, signal),
      enabled: enabled && people.length > 0,
      staleTime: 0,
      retry: false,
    },
    queryClient,
  );
  if (people.length === 0) return { people, note: undefined };
  if (query.isError) {
    return {
      people: [],
      note: 'Could not check who can open this work. It is checked again when the file is linked.',
    };
  }
  return query.data
    ? { people: query.data, note: undefined }
    : { people: [], note: 'Checking who can open this work…' };
}

/** Shares the file with the people on the item who can still open the item, checked now. */
export async function shareWithReadableWorkPeople(options: {
  tasksTransport: Transport;
  workspaceTransport: Transport;
  itemId: string;
  assetId: string;
  ownerId: string;
  target: WorkPeopleTarget;
  people: readonly WorkPerson[];
  excludeIds: readonly string[];
  allowedRecipientIds?: readonly string[];
}): Promise<ShareOutcome> {
  const allowed = options.allowedRecipientIds ? new Set(options.allowedRecipientIds) : null;
  const onItem = resolveWorkRecipients(options.target, options.people, options.excludeIds).filter(
    (person) => !allowed || allowed.has(person.id),
  );
  if (onItem.length === 0) return { shared: [], keptExisting: [], failed: [] };
  let recipients: WorkPerson[];
  try {
    recipients = await readableWorkPeople(options.tasksTransport, options.itemId, onItem);
  } catch (err) {
    const reason = formatMutationError(err);
    return {
      shared: [],
      keptExisting: [],
      failed: onItem.map((person) => ({ name: person.name, reason })),
    };
  }
  return shareAssetWithWorkPeople(
    options.workspaceTransport,
    options.assetId,
    options.ownerId,
    recipients,
  );
}
