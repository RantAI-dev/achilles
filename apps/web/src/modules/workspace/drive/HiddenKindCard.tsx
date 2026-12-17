import React from 'react';
import type { WorkspaceAsset } from '../../../types/achilles';
import { AssetKindIcon, ModifiedLabel, placeLabel } from './driveCells';

interface HiddenKindCardProps {
  asset: WorkspaceAsset;
  /** The owner's display name, when the directory has one. */
  ownerName: string | null;
  /** The Space's name, or null for a file in no visible Space. */
  spaceName: string | null;
  currentUserId: string;
}

/** What an open file shows when its kind's editor is not available here: who owns it, where it lives, and when it last changed. */
export const HiddenKindCard: React.FC<HiddenKindCardProps> = ({
  asset,
  ownerName,
  spaceName,
  currentUserId,
}) => (
  <div className="flex-1 overflow-y-auto px-4 py-8 sm:px-6">
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card px-6 py-8 text-center">
      <AssetKindIcon kind={asset.type} />
      <h2 className="min-w-0 text-base font-semibold tracking-tight text-foreground">{asset.title}</h2>
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>
          Owner · <span className="text-foreground">{ownerName ?? 'Unknown owner'}</span>
        </p>
        <p>
          {spaceName ?? placeLabel(asset.ownerId, currentUserId)} · Last changed{' '}
          <ModifiedLabel updatedAt={asset.updatedAt} className="tabular-nums" />
        </p>
      </div>
      <p className="text-sm text-muted-foreground">{"This file can't be opened here yet."}</p>
    </div>
  </div>
);
