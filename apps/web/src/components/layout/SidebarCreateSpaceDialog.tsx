import React from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { CreateSpaceDialog } from '../overlays/CreateSpaceDialog';

/** New Space from the Workspace menu: the space it creates opens right away. */
export const SidebarCreateSpaceDialog: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { currentUser, setSelectedSpaceId, setDriveSection, setActiveAssetId } = useAchilles();
  return (
    <CreateSpaceDialog
      // Another person starts with an empty form, not with the last one's members.
      key={currentUser.id}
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
