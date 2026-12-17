import { useMemo } from 'react';
import { demoRuntime } from '../../../api/demoRuntime';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';
import { isMissingOnServer, toEditorAsset, type EditorAsset } from './editorAsset';

/** An open file. `remote` is false for a file the Drive created in this session (see the hook). */
export type OpenedFile = EditorAsset & { remote: boolean };

/** What an owner may do with a file. Sharing is off in the open view, so `canShare` is off too. */
const OWNER_RIGHTS = { canEdit: true, canComment: true, canShare: false };

/**
 * The file one id names, read from the server with its prototype content and rights. The New menu
 * still creates files in the Drive state of this session, and the server holds none of them (their
 * ids are not UUIDs), so a missing file the viewer owns is shown from the Drive state. Nothing the
 * viewer does not own is ever shown from there.
 */
export function useEditorAsset(assetId: string | null | undefined) {
  const { currentUser, assets } = useAchilles();
  const query = useWorkspaceAsset(assetId);
  const data = query.data;
  const error = query.error;

  const opened = useMemo<OpenedFile | null>(() => {
    if (!assetId) return null;
    if (data) {
      const editor = toEditorAsset(data, demoRuntime?.workspaceContent?.[assetId]);
      return editor && { ...editor, remote: true };
    }
    if (isMissingOnServer(error)) {
      const own = assets.find((a) => a.id === assetId && a.ownerId === currentUser.id);
      if (own) return { asset: own, rights: OWNER_RIGHTS, remote: false };
    }
    return null;
  }, [assetId, data, error, assets, currentUser.id]);

  return { query, opened };
}
