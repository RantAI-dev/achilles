import React from 'react';
import type { WorkspaceAsset } from '../../../types/achilles';
import { DocView } from '../views/DocView';
import { FormView } from '../views/FormView';
import { SheetView } from '../views/SheetView';
import { SlideView } from '../views/SlideView';
import type { AssetRights } from './editorAsset';

interface AssetEditorRouteProps {
  asset: WorkspaceAsset;
  rights: AssetRights;
}

/** Picks the editor for an open file by its kind. Bases are routed by WorkspaceModule itself. */
export const AssetEditorRoute: React.FC<AssetEditorRouteProps> = ({ asset, rights }) => (
  <>
    {asset.type === 'doc' && (
      <DocView asset={asset} canEdit={rights.canEdit} canComment={rights.canComment} />
    )}
    {asset.type === 'sheet' && <SheetView asset={asset} canEdit={rights.canEdit} />}
    {asset.type === 'slide' && <SlideView asset={asset} canEdit={rights.canEdit} />}
    {asset.type === 'form' && <FormView asset={asset} canEdit={rights.canEdit} />}
  </>
);
