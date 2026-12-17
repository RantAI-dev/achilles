import { useMemo } from 'react';
import { demoRuntime } from '../../../api/demoRuntime';
import { isRefused } from '../../../api/errors';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';
import { useOpenedShareLink } from '../shareLinkOpened';
import { assetRights, isServerAssetId, toEditorAsset, type EditorAsset } from './editorAsset';

/**
 * An open file. `remote` is false for a file the Drive created in this session (see the hook).
 * `canStar` follows the star route, which asks for a normal viewer: a link alone does not star,
 * though an existing star can still be undone.
 */
export type OpenedFile = EditorAsset & { remote: boolean; canStar: boolean };

/** What an owner may do with a file of this session. The server does not hold it, so it cannot be shared. */
const OWNER_RIGHTS = { canEdit: true, canComment: true, canShare: false, canMove: true };

const ROLE_RANK: Record<string, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };

/**
 * The file one id names, read from the server with its prototype content and rights. A file with
 * a non-server id was made in this session's Drive state and is read from there, for its owner
 * only. A share-link file is read from the link's answer when the normal read refuses it (the
 * link raises only the role); when the normal read answers, it wins except a higher link role.
 */
export function useEditorAsset(assetId: string | null | undefined) {
  const { currentUser, assets, spaces } = useAchilles();
  const epoch = useSessionEpoch();
  const linkRecord = useOpenedShareLink(epoch, currentUser.id);
  const onServer = Boolean(assetId) && isServerAssetId(assetId!);
  const query = useWorkspaceAsset(assetId, { enabled: onServer });
  const data = query.data;
  // A refused refetch keeps the old `data`, so the refusal is checked first.
  const refused = isRefused(query.error);
  const linkForAsset = linkRecord && assetId && linkRecord.assetId === assetId ? linkRecord : null;

  const opened = useMemo<OpenedFile | null>(() => {
    if (!assetId) return null;
    if (!onServer) {
      const own = assets.find((a) => a.id === assetId && a.ownerId === currentUser.id);
      const spaceName = spaces.find((s) => s.id === own?.spaceId)?.name ?? null;
      return own
        ? { asset: own, rights: OWNER_RIGHTS, spaceName, ownerName: currentUser.name, remote: false, canStar: true }
        : null;
    }
    const content = demoRuntime?.workspaceContent?.[assetId];
    const normal = !refused && data ? toEditorAsset(data, content) : null;
    const linkEditor = linkForAsset ? toEditorAsset(linkForAsset.asset, content) : null;
    if (normal && linkForAsset && data) {
      // A trashed file takes nothing from the link; the normal read's rights stand as they are.
      if (data.trashedAt) return { ...normal, remote: true, canStar: true };
      // The normal read wins; only the link's own higher role is kept, never its answer's role.
      // Share and Move always come from the normal read.
      const linkRole = linkForAsset.linkRole;
      const rights =
        (ROLE_RANK[linkRole] ?? 0) > (ROLE_RANK[data.access.role] ?? 0)
          ? {
              ...assetRights({ ...data.access, role: linkRole }),
              canShare: normal.rights.canShare,
              canMove: normal.rights.canMove,
            }
          : normal.rights;
      return { ...normal, rights, remote: true, canStar: true };
    }
    if (normal) return { ...normal, remote: true, canStar: true };
    if (linkEditor && linkForAsset) {
      // Link alone: rights from the link's own role, with no Move or Share, and when the normal
      // read refused the file, no Space name from the link's answer either.
      return {
        ...linkEditor,
        rights: assetRights({
          ...linkForAsset.asset.access,
          role: linkForAsset.linkRole,
          canShare: false,
          canMove: false,
        }),
        spaceName: refused ? null : linkEditor.spaceName,
        remote: true,
        canStar: linkEditor.asset.starred,
      };
    }
    return null;
  }, [assetId, onServer, data, refused, assets, spaces, currentUser, linkForAsset]);

  // A link-only file whose kind has no editor: the open view says so rather than "not available".
  // A refused refetch keeps the old `data`, so the refusal counts here too.
  const linkUnsupported = Boolean(
    linkForAsset && (!data || refused) && toEditorAsset(linkForAsset.asset) === null
  );

  return { query, opened, loading: onServer && query.isPending, linkUnsupported };
}
