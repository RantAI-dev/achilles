import { useMemo } from 'react';
import { useAchilles } from '../../../store/AchillesContext';

/**
 * The project links of one asset id, from the context's demo assets. This is the one place the
 * Drive still reads the context's asset list: the server does not hold project links yet, so the
 * badges and the project scope filter of the list come from here (demo only).
 */
export function useAssetProjectLinks(): (assetId: string) => string[] {
  const { assets } = useAchilles();
  const byId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const asset of assets) map.set(asset.id, asset.projectIds ?? []);
    return map;
  }, [assets]);
  return (assetId) => byId.get(assetId) ?? [];
}
