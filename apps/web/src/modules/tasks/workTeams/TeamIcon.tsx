import React from 'react';
import { EntityIcon, EntityTile } from '../../../components/appearance/EntityIcon';
import { useAchilles } from '../../../store/AchillesContext';
import { findTeamLook, teamVisual } from './teamVisual';

interface TeamIconProps {
  name: string;
  /** Finds the icon people picked; without it the team is found by a name only one team has. */
  id?: string;
  className?: string;
}

function useTeamVisual({ name, id }: TeamIconProps) {
  const { teams } = useAchilles();
  return teamVisual(name, findTeamLook(teams, name, id));
}

/** The same icon on its tint, for rows and page headers that name the team. */
export const TeamTile: React.FC<TeamIconProps> = (props) => <EntityTile visual={useTeamVisual(props)} className={props.className} />;

/** The team's icon in its own colour, the same one its work shows in a list. */
export const TeamIcon: React.FC<TeamIconProps> = (props) => <EntityIcon visual={useTeamVisual(props)} className={props.className} />;
