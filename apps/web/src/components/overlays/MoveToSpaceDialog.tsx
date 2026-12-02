import React, { useMemo } from 'react';
import { Check, FolderInput, Globe, HardDrive, Lock, Users } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { WorkspaceAsset } from '../../types/achilles';
import { canEditInSpace, canManageSpace } from '../../lib/permissions';
import { AssetIcon } from '../ui/AssetBadge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';

interface MoveToSpaceDialogProps {
  asset: WorkspaceAsset | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const MoveToSpaceDialog: React.FC<MoveToSpaceDialogProps> = ({
  asset,
  open,
  onOpenChange,
}) => {
  const { currentUser, spaces, teams, moveAssetToSpace } = useAchilles();

  const writableSpaces = useMemo(
    () => spaces.filter((space) => canEditInSpace(currentUser, space, teams)),
    [spaces, currentUser, teams]
  );

  const sourceSpace = useMemo(
    () => (asset?.spaceId ? spaces.find((s) => s.id === asset.spaceId) ?? null : null),
    [asset?.spaceId, spaces]
  );

  const canRemoveFromSpace = useMemo(() => {
    if (!asset || !asset.spaceId) return true;
    if (asset.ownerId === currentUser.id) return true;
    return Boolean(sourceSpace && canManageSpace(currentUser, sourceSpace, teams));
  }, [asset, currentUser, sourceSpace, teams]);

  const handleMove = (targetSpaceId: string | null) => {
    if (!asset) return;
    moveAssetToSpace(asset.id, targetSpaceId);
    onOpenChange(false);
  };

  return (
    <Dialog open={open && Boolean(asset)} onOpenChange={onOpenChange}>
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
                  <AssetIcon type={asset.type} size="sm" />
                  <DialogDescription className="truncate">{asset.title}</DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="p-2 max-h-72 overflow-y-auto space-y-0.5">
              {writableSpaces.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground text-center">
                  No writable Spaces available for your role.
                </p>
              ) : (
                writableSpaces.map((space) => {
                  const isCurrent = asset.spaceId === space.id;
                  const ownerTeam = space.teamId
                    ? teams.find((t) => t.id === space.teamId)
                    : undefined;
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
                        : ownerTeam
                          ? `Team · @${ownerTeam.handle}`
                          : 'Team';

                  return (
                    <button
                      key={space.id}
                      type="button"
                      onClick={() => handleMove(space.id)}
                      className={`w-full flex items-center justify-between gap-2.5 rounded-md px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                        isCurrent
                          ? 'bg-primary/10 text-foreground'
                          : 'hover:bg-accent text-foreground'
                      }`}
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
                disabled={!canRemoveFromSpace}
                onClick={() => handleMove(null)}
                className={`w-full flex items-center justify-between gap-2.5 rounded-md px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                  !canRemoveFromSpace
                    ? 'opacity-50 cursor-not-allowed text-muted-foreground'
                    : !asset.spaceId
                      ? 'bg-primary/10 text-foreground cursor-pointer active:scale-[0.985]'
                      : 'hover:bg-accent text-foreground cursor-pointer active:scale-[0.985]'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-7 w-7 rounded-md border border-border bg-background flex items-center justify-center shrink-0">
                    <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">My Drive (No Space)</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {canRemoveFromSpace
                        ? 'Unassign from Space'
                        : 'Owner or Space Manager required'}
                    </p>
                  </div>
                </div>
                {!asset.spaceId && <Check className="h-4 w-4 text-primary shrink-0" />}
              </button>
            </div>

            <div className="px-4 py-2.5 bg-muted/35 border-t border-border flex items-center justify-end">
              <Button
                type="button"
                variant="ghost"
                size="sm"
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
