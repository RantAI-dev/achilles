import React from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { CreateSpaceDialog } from '../overlays/CreateSpaceDialog';

/** New Space from the Workspace menu: the space it creates opens right away. */
export const SidebarCreateSpaceDialog: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { setSelectedSpaceId, setDriveSection, setActiveAssetId } = useAchilles();
  return (
    <CreateSpaceDialog
      open={open}
      onOpenChange={onOpenChange}
      onCreated={(created) => {
        setSelectedSpaceId(created.id);
        setDriveSection('wiki');
        setActiveAssetId(null);
      }}
    />
  );
};
