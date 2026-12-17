import React, { useState } from 'react';
import { Check, FolderInput, Globe, HardDrive, Lock, Users } from 'lucide-react';
import { formatMutationError, formatUserFacingError } from '../../api/errors';
import { useMoveAsset } from '../../api/queries/useWorkspaceAssets';
import { useWorkspaceSpaces } from '../../api/queries/useWorkspaceSpaces';
import { AssetKindIcon } from '../../modules/workspace/drive/driveCells';
import type { AssetActionTarget } from '../../modules/workspace/drive/driveTypes';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';

interface MoveToSpaceDialogProps {
  asset: AssetActionTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Move one file to a Space the viewer may create in, or back to My Drive. The server decides
 * what is allowed; a refused move stays in the dialog with the server's error.
 */
export const MoveToSpaceDialog: React.FC<MoveToSpaceDialogProps> = ({
  asset,
  open,
  onOpenChange,
}) => {
  const spacesQuery = useWorkspaceSpaces();
  const move = useMoveAsset();
  const [error, setError] = useState<string | null>(null);
  const pending = move.isPending;

  const writableSpaces = (spacesQuery.data ?? []).filter((s) => s.access.canCreateAssets);

  const handleMove = async (spaceId: string | null) => {
    if (!asset || pending) return;
    setError(null);
    try {
      await move.mutateAsync({ assetId: asset.id, body: { spaceId } });
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  const rowClass = (isCurrent: boolean) =>
    `w-full flex items-center justify-between gap-2.5 rounded-md px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] ${
      isCurrent ? 'bg-primary/10 text-foreground' : 'text-foreground hover:bg-accent'
    } ${pending ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`;

  return (
    <Dialog open={open && Boolean(asset)} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-sm p-0 overflow-hidden" showCloseButton={false}>
        {asset && (
          <>
            <div className="px-4 py-3.5 border-b border-border flex items-center gap-3 shrink-0">
              <div className="h-8 w-8 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                <FolderInput className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-sm">Move to Space</DialogTitle>
                <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
                  <AssetKindIcon kind={asset.kind} />
                  <DialogDescription className="truncate">{asset.title}</DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="p-2 max-h-72 overflow-y-auto space-y-0.5">
              {spacesQuery.isPending ? (
                <p className="px-3 py-3 text-xs text-muted-foreground text-center">
                  Loading Spaces...
                </p>
              ) : spacesQuery.isError ? (
                <div className="px-3 py-3 text-center space-y-2">
                  <p className="text-xs text-muted-foreground">
                    {formatUserFacingError(spacesQuery.error, 'Could not load Spaces.')}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void spacesQuery.refetch()}
                  >
                    Try again
                  </Button>
                </div>
              ) : (
                <>
                  {writableSpaces.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground text-center">
                      No writable Spaces available for your role.
                    </p>
                  ) : (
                    writableSpaces.map((space) => {
                      const isCurrent = asset.spaceId === space.id;
                      const VisIcon =
                        space.visibility === 'company'
                          ? Globe
                          : space.visibility === 'private'
                            ? Lock
                            : Users;
                      const visLabel =
                        space.visibility === 'company'
                          ? 'Company'
                          : space.visibility === 'private'
                            ? 'Private'
                            : 'Team';

                      return (
                        <button
                          key={space.id}
                          type="button"
                          disabled={pending}
                          onClick={() => void handleMove(space.id)}
                          aria-current={isCurrent || undefined}
                          className={rowClass(isCurrent)}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="h-7 w-7 rounded-md border border-border bg-background flex items-center justify-center shrink-0">
                              <VisIcon className="h-3.5 w-3.5 text-muted-foreground" />
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-medium truncate">{space.name}</p>
                              <p className="text-[11px] text-muted-foreground truncate">{visLabel}</p>
                            </div>
                          </div>
                          {isCurrent && <Check className="h-4 w-4 text-primary shrink-0" />}
                        </button>
                      );
                    })
                  )}

                  <div className="my-1.5 border-t border-border" />

                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void handleMove(null)}
                    aria-current={!asset.spaceId || undefined}
                    className={rowClass(!asset.spaceId)}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="h-7 w-7 rounded-md border border-border bg-background flex items-center justify-center shrink-0">
                        <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">My Drive (No Space)</p>
                        <p className="text-[11px] text-muted-foreground truncate">
                          Unassign from Space
                        </p>
                      </div>
                    </div>
                    {!asset.spaceId && <Check className="h-4 w-4 text-primary shrink-0" />}
                  </button>
                </>
              )}
              {error && (
                <p role="alert" className="px-3 py-2 text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>

            <div className="px-4 py-2.5 bg-muted/35 border-t border-border flex items-center justify-end">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                Close
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
