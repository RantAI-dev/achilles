import { useMemo } from 'react';
import {
  createCommentThread,
  createThreadComment,
  deleteDocComment,
  editDocComment,
  setCommentThreadResolved,
  type CreateCommentThreadRequest,
  type CreateDocCommentRequest,
  type PatchDocCommentRequest,
} from '../clients/docComments';
import { useFeatureTransport } from '../RuntimeProvider';

/** The writes of one document's comments. A key makes a repeated create write nothing new. */
export function useCommentWrites(assetId: string) {
  const transport = useFeatureTransport('docs.comments');
  return useMemo(
    () => ({
      createThread: (body: CreateCommentThreadRequest, key: string) =>
        createCommentThread(transport, assetId, body, key),
      reply: (threadId: string, body: CreateDocCommentRequest, key: string) =>
        createThreadComment(transport, assetId, threadId, body, key),
      edit: (commentId: string, body: PatchDocCommentRequest) => editDocComment(transport, assetId, commentId, body),
      remove: (commentId: string) => deleteDocComment(transport, assetId, commentId),
      resolve: (threadId: string, isResolved: boolean) =>
        setCommentThreadResolved(transport, assetId, threadId, isResolved),
    }),
    [transport, assetId],
  );
}

export type CommentWrites = ReturnType<typeof useCommentWrites>;
