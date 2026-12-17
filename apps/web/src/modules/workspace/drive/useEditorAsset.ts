import { useCallback, useMemo, useRef } from 'react';
import { demoRuntime } from '../../../api/demoRuntime';
import { isRefused } from '../../../api/errors';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceAsset } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';
import {
  clearOpenedShareLink,
  getOpenedShareLink,
  setRevokedShareLinkNotice,
  useOpenedShareLink,
  useShareLinkRevokedFrames,
} from '../shareLinkOpened';
import { assetRights, isServerAssetId, toEditorAsset, type EditorAsset } from './editorAsset';

/**
 * An open file. `remote` is false for a file the Drive created in this session (see the hook).
 * `viaLink` is true when a share link opened it; `canStar` follows the star route, which asks
 * for a normal viewer — a link alone does not star, though an existing star can still be undone.
 */
export type OpenedFile = EditorAsset & { remote: boolean; viaLink: boolean; canStar: boolean };

/** What an owner may do with a file of this session. The server does not hold it, so it cannot be shared. */
const OWNER_RIGHTS = { canEdit: true, canComment: true, canShare: false, canMove: true };

const ROLE_RANK: Record<string, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };

/**
 * The file one id names, read from the server with its prototype content and rights. The Base template
 * dialog, Home, the command palette and BaseView's intake form still create files in the Drive state of
 * this session, so a file with such an id is read from there, for its owner only, and the server is not
 * asked.
 *
 * A file a share link opened in this session is read from that answer when the normal read refuses
 * it: the link raises only the role, so Move and Share stay off for a link-only viewer. When the
 * normal read answers, it wins for everything except a higher role from the link.
 */
export function useEditorAsset(assetId: string | null | undefined) {
  const { currentUser, assets, spaces, setActiveAssetId } = useAchilles();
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
        ? { asset: own, rights: OWNER_RIGHTS, spaceName, ownerName: currentUser.name, remote: false, viaLink: false, canStar: true }
        : null;
    }
    const content = demoRuntime?.workspaceContent?.[assetId];
    const normal = !refused && data ? toEditorAsset(data, content) : null;
    const linkEditor = linkForAsset ? toEditorAsset(linkForAsset.asset, content) : null;
    if (normal && linkForAsset && data) {
      // The normal read wins; only a higher role from the link is kept.
      const linkRole = linkForAsset.asset.access.role;
      const rights =
        (ROLE_RANK[linkRole] ?? 0) > (ROLE_RANK[data.access.role] ?? 0)
          ? assetRights({ ...data.access, role: linkRole })
          : normal.rights;
      return { ...normal, rights, remote: true, viaLink: true, canStar: true };
    }
    if (normal) return { ...normal, remote: true, viaLink: false, canStar: true };
    if (linkEditor) {
      return {
        ...linkEditor,
        rights: { ...linkEditor.rights, canMove: false, canShare: false },
        remote: true,
        viaLink: true,
        canStar: linkEditor.asset.starred,
      };
    }
    return null;
  }, [assetId, onServer, data, refused, assets, spaces, currentUser, linkForAsset]);

  // A link-only file whose kind has no editor: the open view says so rather than "not available".
  const linkUnsupported = Boolean(
    linkForAsset && !data && toEditorAsset(linkForAsset.asset) === null
  );

  // A revocation frame for the open file's link closes a link-only file and leaves a notice;
  // with a normal read to stand on, only the link's raised role falls away.
  const latestRef = useRef({ assetId, epoch, userId: currentUser.id, linkOnly: false });
  latestRef.current = {
    assetId,
    epoch,
    userId: currentUser.id,
    linkOnly: Boolean(linkForAsset && (refused || !data)),
  };
  useShareLinkRevokedFrames(
    useCallback(
      (frame) => {
        const record = getOpenedShareLink();
        const latest = latestRef.current;
        if (
          !record ||
          record.linkId !== frame.shareLinkId ||
          record.assetId !== frame.assetId ||
          record.assetId !== latest.assetId ||
          record.epoch !== latest.epoch ||
          record.userId !== latest.userId
        ) {
          return;
        }
        clearOpenedShareLink();
        if (latest.linkOnly) {
          setRevokedShareLinkNotice({ assetId: record.assetId, title: record.asset.title });
          setActiveAssetId(null);
        }
      },
      [setActiveAssetId]
    )
  );

  return { query, opened, loading: onServer && query.isPending, linkUnsupported };
}
