import React from 'react';
import { BookOpen, Settings2 } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { PageMoreMenu } from '../../components/layout/PageHeader';
import { MenuItem } from '../../components/ui/menu';
import { canManageTeam, canViewSpace } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import type { Team } from '../../types/achilles';

/** A team's ⋯ in the page header: open its Space, manage the team. Nothing shows when neither applies. */
export const TeamMenu: React.FC<{ team: Team; onManage: () => void }> = ({ team, onManage }) => {
  const { currentUser, teams, spaces, setSelectedSpaceId, setDriveSection, setActiveAssetId, setActiveModule } = useAchilles();
  const { canAccess } = useAccess();
  const space = team.defaultSpaceId ? spaces.find((s) => s.id === team.defaultSpaceId) ?? null : null;
  const showSpace = !!space && canAccess('workspace') && canViewSpace(currentUser, space, teams);
  const canManage = canManageTeam(currentUser, team);
  if (!showSpace && !canManage) return null;

  return (
    <PageMoreMenu label={`${team.name} actions`}>
      {showSpace && space && (
        <MenuItem
          onClick={() => {
            setSelectedSpaceId(space.id);
            setDriveSection('wiki');
            setActiveAssetId(null);
            setActiveModule('workspace');
          }}
        >
          <BookOpen className="h-4 w-4" />
          Open {space.name}
        </MenuItem>
      )}
      {canManage && (
        <MenuItem onClick={onManage}>
          <Settings2 className="h-4 w-4" />
          Manage team
        </MenuItem>
      )}
    </PageMoreMenu>
  );
};
