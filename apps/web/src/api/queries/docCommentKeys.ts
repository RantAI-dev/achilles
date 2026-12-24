import type { CommentFamily } from '../clients/docComments';

/**
 * Comment query keys of one document or deck. They sit under `workspace`, so a persona switch drops
 * them with the other Workspace reads. Each family has a name of its own, so the two never meet.
 */
function keys(domain: 'doc-comments' | 'slide-comments') {
  const all = (epoch: number, assetId: string) => ['workspace', epoch, domain, assetId] as const;
  return {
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
}

export const docCommentKeys = keys('doc-comments');

export const commentKeys: Record<CommentFamily, ReturnType<typeof keys>> = {
  docs: docCommentKeys,
  slides: keys('slide-comments'),
};
