import React from 'react';
import {
  BookOpen,
  Briefcase,
  Layers,
  Lock,
  Megaphone,
  Users,
} from 'lucide-react';
import type { WorkspaceSpace } from '../../types/achilles';

export const SPACE_ICON_OPTIONS: ReadonlyArray<{
  value: WorkspaceSpace['icon'];
  label: string;
  Icon: React.FC<{ className?: string }>;
}> = [
  { value: 'book', label: 'Handbook', Icon: BookOpen },
  { value: 'layers', label: 'Workspace', Icon: Layers },
  { value: 'briefcase', label: 'Operations', Icon: Briefcase },
  { value: 'megaphone', label: 'Announcements', Icon: Megaphone },
  { value: 'users', label: 'Team', Icon: Users },
  { value: 'lock', label: 'Private', Icon: Lock },
];

export function getSpaceIconComponent(
  icon: WorkspaceSpace['icon']
): React.FC<{ className?: string }> {
  return SPACE_ICON_OPTIONS.find((opt) => opt.value === icon)?.Icon ?? Layers;
}

export const SpaceIcon: React.FC<{
  icon: WorkspaceSpace['icon'];
  className?: string;
}> = ({ icon, className }) => {
  const Icon = getSpaceIconComponent(icon);
  return <Icon className={className} />;
};
