import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { listMentionCandidates, notifyDocMentions, type MentionScope } from '../clients/docComments';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { docCommentKeys } from './docCommentKeys';
import { useWorkspaceQueryClient, workspaceReadRetry } from './workspaceKeys';

/** A longer list is no help to pick from; typing more narrows it. */
const MAX_LISTED = 50;

/**
 * The people who may be named. A page may be short or empty with a next one, so pages are followed until
 * there is none or the list is full. Null `q` asks nothing.
 */
export function useMentionCandidates(assetId: string, scope: MentionScope, q: string | null) {
  const transport = useFeatureTransport('docs.comments');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const query = useInfiniteQuery(
    {
      queryKey: docCommentKeys.candidates(epoch, assetId, scope, q ?? ''),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listMentionCandidates(transport, assetId, { scope, q: q ?? '', cursor: pageParam }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: q !== null,
      retry: workspaceReadRetry(queryClient),
      networkMode: 'always',
      refetchOnWindowFocus: false,
      gcTime: 30_000,
    },
    queryClient,
  );
  const people = useMemo(() => query.data?.pages.flatMap((page) => page.data) ?? [], [query.data]);
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (q !== null && hasNextPage && !isFetching && !isError && people.length < MAX_LISTED) void fetchNextPage();
  }, [q, hasNextPage, isFetching, isError, people.length, fetchNextPage]);
  return {
    people: q === null ? [] : people,
    loading: q !== null && !isError && (query.isPending || (people.length === 0 && !!hasNextPage)),
  };
}

/** Tells the server about people newly named in the text. */
export function useNotifyMentions(assetId: string): (userIds: string[], key: string) => Promise<void> {
  const transport = useFeatureTransport('docs.comments');
  return useMemo(
    () => (userIds, key) => notifyDocMentions(transport, assetId, userIds, key),
    [transport, assetId],
  );
}
