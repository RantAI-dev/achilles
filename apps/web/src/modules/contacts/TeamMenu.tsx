import React from 'react';
import { BookOpen, Settings2 } from 'lucide-react';
import { useWorkspaceSpaces } from '../../api/queries/useWorkspaceSpaces';
import { FLOAT_BUTTON } from '../../components/layout/phone/PhoneTitleBar';
import { PageMoreMenu } from '../../components/layout/PageHeader';
import { MenuItem } from '../../components/ui/menu';
import { canManageTeam } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { useOpenSpace } from '../../store/useOpenSpace';
import type { Team } from '../../types/achilles';

/** A team's ⋯ in the page header: open its Space, manage the team. Nothing shows when neither applies. */
export const TeamMenu: React.FC<{ team: Team; onManage: () => void; float?: boolean }> = ({ team, onManage, float }) => {
  const { currentUser } = useAchilles();
  const openSpace = useOpenSpace();
  // The server lists only the Spaces this person may open, and nothing without the workspace capability.
  const { data: spaces = [] } = useWorkspaceSpaces({ enabled: !!team.defaultSpaceId });
  const space = team.defaultSpaceId ? spaces.find((s) => s.id === team.defaultSpaceId) ?? null : null;
  const canManage = canManageTeam(currentUser, team);
  if (!space && !canManage) return null;

  return (
    <PageMoreMenu label={`${team.name} actions`} triggerClassName={float ? `${FLOAT_BUTTON} text-foreground` : undefined}>
      {space && (
        <MenuItem onClick={() => openSpace(space.id)}>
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
