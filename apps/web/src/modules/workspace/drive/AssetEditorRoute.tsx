import React from 'react';
import type { WorkspaceAsset } from '../../../types/achilles';
import { DocView } from '../views/DocView';
import { FormView } from '../views/FormView';
import { SheetView } from '../views/SheetView';
import { SlideView } from '../views/SlideView';

interface AssetEditorRouteProps {
  asset: WorkspaceAsset;
  canEdit: boolean;
}

/** Picks the editor for an open file by its kind. Bases are routed by WorkspaceModule itself. */
export const AssetEditorRoute: React.FC<AssetEditorRouteProps> = ({ asset, canEdit }) => (
  <>
    {asset.type === 'doc' && <DocView asset={asset} canEdit={canEdit} />}
    {asset.type === 'sheet' && <SheetView asset={asset} canEdit={canEdit} />}
    {asset.type === 'slide' && <SlideView asset={asset} canEdit={canEdit} />}
    {asset.type === 'form' && <FormView asset={asset} canEdit={canEdit} />}
  </>
);
