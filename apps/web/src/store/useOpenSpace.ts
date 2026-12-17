import { useCallback } from 'react';
import { useAchilles } from './AchillesContext';

/** Opens a Space in Workspace on its Drive wiki section: the one jump every team screen shares. */
export function useOpenSpace() {
  const { setSelectedSpaceId, setDriveSection, setActiveAssetId, setActiveModule } = useAchilles();
  return useCallback(
    (spaceId: string) => {
      setSelectedSpaceId(spaceId);
      setDriveSection('wiki');
      setActiveAssetId(null);
      setActiveModule('workspace');
    },
    [setSelectedSpaceId, setDriveSection, setActiveAssetId, setActiveModule]
  );
}
