import type { TaskIssueType, TaskItem, TaskProject, Team, UserProfile } from '../../../../types/achilles';
import type { DeliverySurfaceProps } from '../../workSurface';
import type { HealthResult } from '../health';
import type { ProjectAccess } from '../permissions';
import type { DeliveryTab, ProjectDeliveryState } from '../types';

/** What the Add work form starts with; an empty object opens it blank. */
export interface AddWorkDefaults {
  parentId?: string;
  teamId?: string;
  issueType?: TaskIssueType;
}

export interface ProjectTabProps {
  props: DeliverySurfaceProps;
  project: TaskProject;
  scopedItems: TaskItem[];
  allItems: TaskItem[];
  delivery: ProjectDeliveryState;
  access: ProjectAccess;
  current: UserProfile;
  users: UserProfile[];
  orgTeams: Team[];
  personaKey: string;
  today: string;
  health: HealthResult;
  commit: (update: (current: ProjectDeliveryState) => ProjectDeliveryState) => void;
  onNavigateTab: (tab: DeliveryTab) => void;
  onClassic?: () => void;
  addWork: AddWorkDefaults | null;
  onAddWork: (defaults: AddWorkDefaults | null) => void;
}

export function displayTeamName(
  item: TaskItem,
  delivery: ProjectDeliveryState,
  orgTeams: Team[]
): string {
  const meta = delivery.itemMeta[item.id];
  if (meta?.teamLabel) return meta.teamLabel;
  const teamId = meta?.teamId ?? (item as TaskItem & { teamId?: string }).teamId;
  if (teamId) return orgTeams.find((team) => team.id === teamId)?.name ?? teamId;
  return 'Unassigned';
}

export function itemLabel(item: TaskItem): string {
  return item.key ? `${item.key} · ${item.title}` : item.title;
}
