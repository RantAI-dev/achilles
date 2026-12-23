/**
 * Comment query keys of one document. They sit under `workspace`, so a persona switch drops them with
 * the other Workspace reads.
 */
const all = (epoch: number, assetId: string) => ['workspace', epoch, 'doc-comments', assetId] as const;

export const docCommentKeys = {
  all,
  lists: (epoch: number, assetId: string) => [...all(epoch, assetId), 'list'] as const,
  list: (epoch: number, assetId: string, status: 'open' | 'resolved') =>
    [...all(epoch, assetId), 'list', status] as const,
  thread: (epoch: number, assetId: string, threadId: string) => [...all(epoch, assetId), 'thread', threadId] as const,
  comments: (epoch: number, assetId: string, threadId: string) =>
    [...all(epoch, assetId), 'comments', threadId] as const,
  candidates: (epoch: number, assetId: string, scope: string, q: string) =>
    [...all(epoch, assetId), 'candidates', scope, q] as const,
};
