import React from 'react';
import { Database, MessageSquare } from 'lucide-react';
import { useConversations } from '../chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import { isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import { Button } from '../../components/ui/button';
import type { RequestView } from './requestsTypes';

/**
 * Cross-module links for an approval-backed request. Reads the archive Base from the server:
 * the approval's named Base by id, else the first Base the server lists. A refused read leaves
 * the restricted state, matching the sidebar card.
 */
export const ApprovalLinks: React.FC<{ request: RequestView }> = ({ request }) => {
  const approval = request.approval;
  const { navigateToEntity, openWorkspaceAsset } = useAchilles();
  const { data: conversations = [] } = useConversations();
  const activeChatId = approval?.chatChannelId;
  const canViewActiveChat = Boolean(
    activeChatId && conversations.some((c) => c.id === activeChatId)
  );
  const archiveQuery = useWorkspaceAsset(approval?.archiveBaseId ?? null, {
    enabled: Boolean(approval?.archiveBaseId),
  });
  const firstBaseQuery = useRecentWorkspaceAssets(
    { kind: ['base'] },
    { enabled: Boolean(approval) && !approval?.archiveBaseId }
  );
  const archiveBaseAsset = approval?.archiveBaseId
    ? archiveQuery.data && !isRefused(archiveQuery.error)
      ? archiveQuery.data
      : undefined
    : firstBaseQuery.assets[0];
  const canViewArchiveBase = Boolean(archiveBaseAsset);

  if (!approval || (!canViewActiveChat && !canViewArchiveBase)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      {canViewActiveChat && activeChatId && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => navigateToEntity('chat', activeChatId)}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          View Synced Chat Card
        </Button>
      )}
      {canViewArchiveBase && archiveBaseAsset && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => openWorkspaceAsset(archiveBaseAsset.id)}
        >
          <Database className="h-3.5 w-3.5" />
          Open Base Archive Record
        </Button>
      )}
    </div>
  );
};
