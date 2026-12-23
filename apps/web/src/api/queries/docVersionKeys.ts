/**
 * Version history query keys. They sit under `workspace`, so a persona switch drops them with the
 * other Workspace reads, but not under `assets`: a change to a file does not read a history again.
 */
export const docVersionKeys = {
  list: (epoch: number, assetId: string) => ['workspace', epoch, 'doc-versions', assetId, 'list'] as const,
  state: (epoch: number, assetId: string, versionId: string) =>
    ['workspace', epoch, 'doc-versions', assetId, 'state', versionId] as const,
};
