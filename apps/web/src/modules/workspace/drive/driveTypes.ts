// The per-asset actions the drive's rows, grid cards, and open-asset header share. Each one hands
// the asset id to WorkspaceModule's state or to the store.
export interface DriveAssetActions {
  open: (assetId: string) => void;
  toggleStar: (assetId: string) => void;
  share: (assetId: string) => void;
  linkToProject: (assetId: string) => void;
  moveToSpace: (assetId: string) => void;
}
