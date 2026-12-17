import React, { useEffect } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import { useWorkspaceGrants } from '../../api/queries/useWorkspaceGrants';
import { useWorkspaceShareLinks } from '../../api/queries/useWorkspaceShareLinks';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { ShareAssetLinks } from './ShareAssetLinks';
import { ShareAssetPeople } from './ShareAssetPeople';

interface ShareAssetDialogProps {
  /** The file to share, by its server id; the dialog reads the file and its lists itself. */
  assetId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Share one file: who has access, and the links that let people open it. The Workspace
 * module owns the open state, as it does for Move and Rename; this dialog only reads.
 * A refusal on the people list (the sharer's rights changed while it was open) replaces
 * both lists with one sentence; any other failure offers Try again. A list that was read stays
 * when a later read fails, so a link just made is not lost with it.
 */
export const ShareAssetDialog: React.FC<ShareAssetDialogProps> = ({
  assetId,
  open,
  onOpenChange,
}) => {
  const { organization } = useAchilles();
  const { canAccess } = useAccess();

  const assetQuery = useWorkspaceAsset(assetId, { enabled: open });
  const grantsQuery = useWorkspaceGrants(assetId, { enabled: open });
  const linksQuery = useWorkspaceShareLinks(assetId, { enabled: open });

  // Both lists are read in full: keep asking for the next page until none is left. Never during
  // another read of the list, which asking would cut off, and never after a failed one: Try again does.
  const refused = [assetQuery, grantsQuery, linksQuery].some((query) => isRefused(query.error));
  const readOn = open && !refused && assetQuery.isSuccess && !assetQuery.data.trashedAt;
  const loadAllGrants =
    readOn && grantsQuery.hasNextPage && !grantsQuery.isFetching && !grantsQuery.isError;
  useEffect(() => {
    if (loadAllGrants) void grantsQuery.fetchNextPage();
  }, [loadAllGrants, grantsQuery.data]);
  const loadAllLinks =
    readOn && linksQuery.hasNextPage && !linksQuery.isFetching && !linksQuery.isError;
  useEffect(() => {
    if (loadAllLinks) void linksQuery.fetchNextPage();
  }, [loadAllLinks, linksQuery.data]);

  if (!canAccess('workspace')) return null;

  const asset = assetQuery.data;
  const grants = grantsQuery.data?.pages.flatMap((page) => page.data) ?? [];
  const links = linksQuery.data?.pages.flatMap((page) => page.data) ?? [];
  const failed = [assetQuery, grantsQuery, linksQuery].some((query) => query.isError && !query.data);
  const stale = !failed && (assetQuery.isError || grantsQuery.isError || linksQuery.isError);
  const loading = assetQuery.isPending || grantsQuery.isPending || linksQuery.isPending;
  const more = !stale && (grantsQuery.hasNextPage || linksQuery.hasNextPage);
  const close = () => onOpenChange(false);
  const retry = () => {
    void assetQuery.refetch();
    void grantsQuery.refetch();
    void linksQuery.refetch();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-3rem)] flex flex-col overflow-hidden p-0"
      >
        <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <DialogTitle className="truncate">
              {asset ? <>Share &ldquo;{asset.title}&rdquo;</> : 'Share file'}
            </DialogTitle>
            <DialogDescription>People and links for this file</DialogDescription>
          </div>
          <DialogClose />
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {refused ? (
            <p className="text-sm text-foreground">
              You no longer have permission to share this file.
            </p>
          ) : failed ? (
            <div className="space-y-3">
              <p className="text-sm text-foreground">
                This file&apos;s sharing could not be loaded.
              </p>
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Try again
              </Button>
            </div>
          ) : loading || !asset ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading…
            </p>
          ) : asset.trashedAt ? (
            <p className="text-sm text-foreground">
              This file is in the trash, so its sharing cannot be changed.
            </p>
          ) : (
            <>
              {stale && (
                <div className="flex flex-wrap items-center gap-2">
                  <p role="alert" className="text-xs text-destructive font-medium">
                    These lists may be out of date or incomplete.
                  </p>
                  <Button type="button" variant="outline" size="sm" onClick={retry}>
                    Try again
                  </Button>
                </div>
              )}
              {more && (
                <p role="status" className="text-xs text-muted-foreground">
                  Loading more…
                </p>
              )}
              {asset.space && (
                <p className="text-xs text-muted-foreground">
                  Everyone who can open {asset.space.name} can open this file.
                </p>
              )}
              <ShareAssetPeople
                key={`people-${asset.id}`}
                assetId={asset.id}
                assetTitle={asset.title}
                inSpace={Boolean(asset.space)}
                owner={asset.owner}
                accessRole={asset.access.role}
                grants={grants}
                onLeft={close}
              />
              <ShareAssetLinks
                key={`links-${asset.id}`}
                assetId={asset.id}
                accessRole={asset.access.role}
                links={links}
                orgName={organization.name}
              />
            </>
          )}
        </div>

        <div className="px-5 py-3 bg-muted/40 border-t border-border flex justify-end shrink-0">
          <Button type="button" variant="default" size="sm" onClick={close}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
