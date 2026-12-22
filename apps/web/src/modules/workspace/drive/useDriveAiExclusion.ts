import { useRef, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { useUpdateAssetAiExclusion } from '../../../api/queries/useWorkspaceAssets';
import { useAchilles } from '../../../store/AchillesContext';

/**
 * The Drive's AI-exclusion toggle: one PATCH per asset at a time, so a second click on
 * the old flag cannot send the same value twice while the first is still pending. The
 * pending ids let a menu disable its item; a refusal toasts the server's message. A
 * success refreshes every asset read inside the mutation hook, so pills and open files
 * follow the server's answer instead of an optimistic flip.
 */
export function useDriveAiExclusion() {
  const { showToast } = useAchilles();
  const updateAiExclusion = useUpdateAssetAiExclusion();
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(new Set<string>());

  const toggleAiExclusion = (asset: { id: string; aiExcluded: boolean }) => {
    if (inFlight.current.has(asset.id)) return;
    inFlight.current.add(asset.id);
    setPendingIds((prev) => new Set(prev).add(asset.id));
    void updateAiExclusion
      .mutateAsync({ assetId: asset.id, body: { aiExcluded: !asset.aiExcluded } })
      .catch((err) => showToast('Could not update AI exclusion', formatMutationError(err), 'info'))
      .finally(() => {
        inFlight.current.delete(asset.id);
        setPendingIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      });
  };

  return { toggleAiExclusion, pendingIds };
}
