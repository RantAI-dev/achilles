import { useMutation } from '@tanstack/react-query';
import {
  removeMember,
  setMemberRole,
  transferOwnership,
  type Member,
  type MemberRoleChange,
} from '../../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';

/**
 * Group-member mutations for one channel. Each refetches the member list on success; the caller
 * decides the toast text, since it knows the person's name.
 */
function useMemberMutation<TVars, TResult>(
  conversationId: string,
  run: (vars: TVars) => Promise<TResult>
) {
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  return useMutation<TResult, Error, TVars>(
    {
      mutationFn: run,
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: chatKeys.members(epoch, conversationId) });
      },
    },
    queryClient
  );
}

export function useRemoveMember(conversationId: string) {
  const transport = useFeatureTransport('chat');
  return useMemberMutation<string, void>(conversationId, (userId) =>
    removeMember(transport, conversationId, userId)
  );
}

export function useSetMemberRole(conversationId: string) {
  const transport = useFeatureTransport('chat');
  return useMemberMutation<{ userId: string; role: MemberRoleChange }, Member>(
    conversationId,
    ({ userId, role }) => setMemberRole(transport, conversationId, userId, role)
  );
}

export function useTransferOwnership(conversationId: string) {
  const transport = useFeatureTransport('chat');
  return useMemberMutation<string, void>(conversationId, (userId) =>
    transferOwnership(transport, conversationId, userId)
  );
}
