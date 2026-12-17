import { useMemo } from 'react';
import { demoRuntime } from '../../../api/demoRuntime';
import { isRefused } from '../../../api/errors';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';
import { isServerAssetId, toEditorAsset, type EditorAsset } from './editorAsset';

/** An open file. `remote` is false for a file the Drive created in this session (see the hook). */
export type OpenedFile = EditorAsset & { remote: boolean };

/** What an owner may do with a file of this session. The server does not hold it, so it cannot be shared. */
const OWNER_RIGHTS = { canEdit: true, canComment: true, canShare: false, canMove: true };

/**
 * The file one id names, read from the server with its prototype content and rights. The Base template
 * dialog, Home, the command palette and BaseView's intake form still create files in the Drive state of
 * this session, so a file with such an id is read from there, for its owner only, and the server is not
 * asked.
 */
export function useEditorAsset(assetId: string | null | undefined) {
  const { currentUser, assets, spaces } = useAchilles();
  const onServer = Boolean(assetId) && isServerAssetId(assetId!);
  const query = useWorkspaceAsset(assetId, { enabled: onServer });
  const data = query.data;
  // A refused refetch keeps the old `data`, so the refusal is checked first.
  const refused = isRefused(query.error);

  const opened = useMemo<OpenedFile | null>(() => {
    if (!assetId || refused) return null;
    if (!onServer) {
      const own = assets.find((a) => a.id === assetId && a.ownerId === currentUser.id);
      const spaceName = spaces.find((s) => s.id === own?.spaceId)?.name ?? null;
      return own
        ? { asset: own, rights: OWNER_RIGHTS, spaceName, ownerName: currentUser.name, remote: false }
        : null;
    }
    const editor = data ? toEditorAsset(data, demoRuntime?.workspaceContent?.[assetId]) : null;
    return editor && { ...editor, remote: true };
  }, [assetId, onServer, data, refused, assets, spaces, currentUser]);

  return { query, opened, loading: onServer && query.isPending };
}
