import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import type { ContextKey, WorkTeams } from '../../workTeams/contract';
import type { WorkSurface } from '../../workSurface';
import type { ProductKey, ProductWorkspaceState } from '../model/types';

export interface TabBase {
  productKey: ProductKey;
  productName: string;
  archived: boolean;
  canManage: boolean;
  workspace: ProductWorkspaceState;
  viewerId: string;
  teams: WorkTeams;
  items: TaskItem[];
  projects: TaskProject[];
  users: UserProfile[];
  currentUser: UserProfile;
  getUser: (id: string) => UserProfile;
  addTask: (input: {
    title: string;
    issueType?: TaskItem['issueType'];
    dueDate?: string;
    startDate?: string;
    priority?: TaskItem['priority'];
    status?: TaskItem['status'];
    projectId?: string;
    assigneeId?: string | null;
    notes?: string;
    sourceType?: TaskItem['sourceType'];
    sourceLabel?: string;
    sourceModule?: TaskItem['sourceModule'];
    sourceEntityId?: string;
  }) => string;
  open: WorkSurface['open'];
  /** Latest store workspace for every product context, keyed viewerId::key. */
  workspaces: Record<string, ProductWorkspaceState>;
  /** Current visible items in a product, for attribution and counts. */
  membership: (task: TaskItem, key: ContextKey) => boolean;
  today: string;
  clock: string;
}

export type TaskDestination = Parameters<WorkSurface['open']>[0];
