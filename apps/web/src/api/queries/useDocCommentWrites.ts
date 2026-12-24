import { useMemo } from 'react';
import {
  docComments,
  slideComments,
  type CommentClient,
  type CreateDocCommentRequest,
  type PatchDocCommentRequest,
} from '../clients/docComments';
import { useFeatureTransport } from '../RuntimeProvider';

function writesHook<Thread, NewThread>(client: CommentClient<Thread, NewThread>) {
  return function useWrites(assetId: string) {
    const transport = useFeatureTransport(`${client.family}.comments`);
    return useMemo(
      () => ({
        createThread: (body: NewThread, key: string) => client.createThread(transport, assetId, body, key),
        reply: (threadId: string, body: CreateDocCommentRequest, key: string) =>
          client.createComment(transport, assetId, threadId, body, key),
        edit: (commentId: string, body: PatchDocCommentRequest) =>
          client.editComment(transport, assetId, commentId, body),
        remove: (commentId: string) => client.deleteComment(transport, assetId, commentId),
        resolve: (threadId: string, isResolved: boolean) =>
          client.setResolved(transport, assetId, threadId, isResolved),
      }),
      [transport, assetId],
    );
  };
}

/** The writes of one document's comments. A key makes a repeated create write nothing new. */
export const useCommentWrites = writesHook(docComments);
/** The same writes for a deck. */
export const useSlideCommentWrites = writesHook(slideComments);

export type CommentWrites = ReturnType<typeof useCommentWrites>;
