import type { WorkspaceAsset } from './achilles';

/**
 * The prototype content of one Workspace asset: the fields the server does not hold yet. The demo
 * door keeps them in `demo/fixtures/workspace-content.json`, keyed by asset id.
 */
export type WorkspaceAssetContent = Partial<
  Pick<
    WorkspaceAsset,
    | 'folder'
    | 'description'
    | 'aiExcluded'
    | 'sheetCells'
    | 'templateKind'
    | 'backingBaseId'
    | 'embeddedBaseId'
    | 'projectIds'
  >
>;
