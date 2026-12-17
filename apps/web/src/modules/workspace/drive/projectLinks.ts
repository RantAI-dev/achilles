import { useMemo } from 'react';
import { useAllAssetContent } from '../../../store/assetContent';

/**
 * The project links of one asset id, from the prototype content store: the server does not hold
 * project links yet, so the badges and the project scope filter of the list come from here.
 */
export function useAssetProjectLinks(): (assetId: string) => string[] {
  const all = useAllAssetContent();
  return useMemo(() => (assetId: string) => all[assetId]?.projectIds ?? [], [all]);
}
