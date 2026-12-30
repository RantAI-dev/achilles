import React from 'react';
import { Button } from '../../../components/ui/button';
import { ProductSurface, useProductMembership } from '../productWork';
import { useProductWorkStore } from '../productWork/store';
import type { WorkDestination, WorkSurface } from '../workSurface';

export const ReleaseRoute: React.FC<{
  releaseId: string;
  surface: WorkSurface;
  open: (destination: WorkDestination) => void;
}> = ({ releaseId, surface, open }) => {
  const workspaces = useProductWorkStore((store) => store.workspaces);
  const membership = useProductMembership(surface.teams);
  const workspace = Object.values(workspaces).find((row) =>
    row.releases.some((release) => release.id === releaseId),
  );
  if (!workspace) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <h1 className="text-base font-semibold text-foreground">Release not available</h1>
        <p className="max-w-sm text-sm text-fg-2">This release may be restricted or no longer exists.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => open({ kind: 'portfolio' })}>
          Open Portfolio
        </Button>
      </div>
    );
  }
  const productId = workspace.productKey.slice('product:'.length);
  return (
    <ProductSurface
      {...surface}
      productId={productId}
      tab="releases"
      inContext={(task, key) => membership(task, key)}
    />
  );
};
