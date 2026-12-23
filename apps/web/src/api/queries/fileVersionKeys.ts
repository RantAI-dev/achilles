/**
 * File version history query keys. They sit under `workspace`, so a persona switch drops them with
 * the other Workspace reads, but not under `assets`: a rename or a move does not read a history again.
 */
export const fileVersionKeys = {
  all: (epoch: number) => ['workspace', epoch, 'file-versions'] as const,
  list: (epoch: number, assetId: string) => ['workspace', epoch, 'file-versions', assetId, 'list'] as const,
};
