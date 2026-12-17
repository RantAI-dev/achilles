import { useMemo } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import type { AssetResponse } from '../../api/clients/workspace';
import { useAssetProjectLinks } from '../workspace/drive/projectLinks';

/**
 * Home's recent files from the server, narrowed to the active project scope where tasks may
 * be shown. `hiddenCount` counts the loaded files the scope left out, so its line stays true.
 */
export function useHomeRecentFiles(scopeProjectId: string | null, enabled = true) {
  const { canAccess } = useAccess();
  const projectIdsFor = useAssetProjectLinks();
  const scopeId = canAccess('tasks') ? scopeProjectId : null;
  const query = useRecentWorkspaceAssets({}, { enabled });

  const files: AssetResponse[] = useMemo(
    () =>
      scopeId
        ? query.assets.filter((a) => projectIdsFor(a.id).includes(scopeId))
        : query.assets,
    [query.assets, projectIdsFor, scopeId]
  );

  return {
    files,
    loadedCount: query.assets.length,
    hiddenCount: scopeId ? query.assets.length - files.length : 0,
    scopeId,
    isPending: enabled && canAccess('workspace') && query.isPending,
    isFetching: query.isFetching,
    error: query.error,
    hasPartialError: query.hasPartialError,
    refetch: query.refetch,
  };
}
