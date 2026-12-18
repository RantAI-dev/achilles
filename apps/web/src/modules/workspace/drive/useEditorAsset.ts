import { useMemo } from 'react';
import { isRefused } from '../../../api/errors';
import { useAssetContent } from '../../../store/assetContent';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';
import { useOpenedShareLink } from '../shareLinkOpened';
import { effectiveRights, toEditorAsset, type EditorAsset } from './editorAsset';
import { useAssetRecheckOnReconnect } from './useAssetRecheckOnReconnect';

/**
 * An open file. `canStar` follows the star route, which asks for a normal viewer: a link alone
 * does not star, though an existing star can still be undone.
 */
export type OpenedFile = EditorAsset & { canStar: boolean };

/**
 * The file one id names, read from the server with its prototype content and rights. A share-link
 * file is read from the link's answer when the normal read refuses it (the link raises only the
 * role); when the normal read answers, it wins except a higher link role.
 */
export function useEditorAsset(assetId: string | null | undefined) {
  const { currentUser } = useAchilles();
  const epoch = useSessionEpoch();
  const linkRecord = useOpenedShareLink(epoch, currentUser.id);
  const query = useWorkspaceAsset(assetId, { enabled: Boolean(assetId) });
  useAssetRecheckOnReconnect(assetId);
  const data = query.data;
  // A refused refetch keeps the old `data`, so the refusal is checked first.
  const refused = isRefused(query.error);
  const linkForAsset = linkRecord && assetId && linkRecord.assetId === assetId ? linkRecord : null;
  const content = useAssetContent(assetId);

  const opened = useMemo<OpenedFile | null>(() => {
    if (!assetId) return null;
    const normalResponse = !refused && data ? data : null;
    const normal = normalResponse ? toEditorAsset(normalResponse, content) : null;
    const rights = effectiveRights(normalResponse, linkForAsset);
    if (normal && rights) return { ...normal, rights, canStar: true };
    if (linkForAsset && rights) {
      // Link alone: no Space name from the link's answer when the normal read refused the file.
      const linkEditor = toEditorAsset(linkForAsset.asset, content);
      if (!linkEditor) return null;
      return {
        ...linkEditor,
        rights,
        spaceName: refused ? null : linkEditor.spaceName,
        canStar: linkEditor.asset.starred,
      };
    }
    return null;
  }, [assetId, data, refused, linkForAsset, content]);

  // A link-only file whose kind has no editor: the open view says so rather than "not available".
  // A refused refetch keeps the old `data`, so the refusal counts here too.
  const linkUnsupported = Boolean(
    linkForAsset && (!data || refused) && toEditorAsset(linkForAsset.asset) === null
  );

  // A Drive `file` has no editor: the file view reads it from the normal answer when there is
  // one, else from the link's answer. The link download is named only while the link alone
  // opened it (no normal answer), since the asset download route refuses a link-only viewer.
  const normalResponse = !refused && data ? data : null;
  // While the normal read is pending, a link record waits: a member with normal access must mint once,
  // through the asset route, not first through the link and then again through the asset.
  const awaitingNormal = Boolean(linkForAsset) && query.isPending;
  const fileAsset = awaitingNormal
    ? null
    : normalResponse?.kind === 'file'
      ? normalResponse
      : linkForAsset?.asset.kind === 'file'
        ? linkForAsset.asset
        : null;
  const fileShareLinkId =
    fileAsset !== null && normalResponse === null && linkForAsset ? linkForAsset.linkId : null;

  return { query, opened, loading: Boolean(assetId) && query.isPending, linkUnsupported, fileAsset, fileShareLinkId };
}
