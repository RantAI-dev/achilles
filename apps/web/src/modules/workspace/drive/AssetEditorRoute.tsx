import React from 'react';
import type { WorkspaceAsset } from '../../../types/achilles';
import { LiveDocScreen } from '../docs/LiveDocScreen';
import { LiveSheetScreen } from '../sheets/live/LiveSheetScreen';
import { DocView } from '../views/DocView';
import { FormView } from '../views/FormView';
import { SheetView } from '../views/SheetView';
import { SlideView } from '../views/SlideView';
import type { AssetRights } from './editorAsset';

interface AssetEditorRouteProps {
  asset: WorkspaceAsset;
  rights: AssetRights;
  /** A Doc or Sheet opens its shared screen, which takes its rights from the document socket. */
  liveDoc: boolean;
  liveSheet: boolean;
}

/** Picks the editor for an open file by its kind. Bases are routed by WorkspaceModule itself. */
export const AssetEditorRoute: React.FC<AssetEditorRouteProps> = ({ asset, rights, liveDoc, liveSheet }) => (
  <>
    {asset.type === 'doc' &&
      (liveDoc ? (
        <LiveDocScreen assetId={asset.id} title={asset.title} />
      ) : (
        <DocView asset={asset} canEdit={rights.canEdit} canComment={rights.canComment} />
      ))}
    {asset.type === 'sheet' &&
      (liveSheet ? (
        <LiveSheetScreen assetId={asset.id} title={asset.title} />
      ) : (
        <SheetView asset={asset} canEdit={rights.canEdit} />
      ))}
    {asset.type === 'slide' && <SlideView asset={asset} canEdit={rights.canEdit} />}
    {asset.type === 'form' && <FormView asset={asset} canEdit={rights.canEdit} />}
  </>
);
