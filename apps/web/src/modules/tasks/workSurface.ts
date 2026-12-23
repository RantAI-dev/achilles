import type { TaskItem, TaskProject } from '../../types/achilles';
import type { ContextKey, WorkTeams } from './workTeams/contract';

export type WorkDestination =
  | { kind: 'all' | 'portfolio' }
  | { kind: 'product' | 'project'; id: string; tab?: string }
  | { kind: 'item'; id: string }
  | { kind: 'teams' | 'docs' | 'calendar' | 'dashboard'; context: ContextKey }
  | { kind: 'requests' };

export interface WorkSurface {
  teams: WorkTeams;
  /** Visible rows only, including archives. No focus applied. */
  items: TaskItem[];
  projects: TaskProject[];
  open: (destination: WorkDestination) => void;
  /** Union of direct, feature and selected/all project links, after ACL. */
  inContext: (task: TaskItem, key: ContextKey) => boolean;
}
export interface ProductSurfaceProps extends WorkSurface {
  productId: string;
  tab?: string;
}
export interface DeliverySurfaceProps extends WorkSurface {
  projectId?: string;
  tab?: string;
}
export interface ItemSurfaceProps extends WorkSurface {
  item: TaskItem;
}
