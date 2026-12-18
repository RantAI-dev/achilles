import type { TaskItem, Team, UserProfile } from '../../../types/achilles';

export type ContextKey = `project:${string}` | `product:${string}`;
export interface WorkContext {
  budgetAccess?: 'read' | 'manage';
  key: ContextKey;
  name: string;
  canManage: boolean;
  archived: boolean;
}
export interface Participation {
  context: ContextKey;
  teamId: string;
  responsibility: string;
  contactId: string;
  roles: Record<string, string>;
}
export interface Contributor {
  context: ContextKey;
  userId: string;
  role: string;
}
export type TeamPage =
  | { kind: 'roster'; context: ContextKey }
  | { kind: 'team'; teamId: string; tab: 'work' | 'members' | 'contexts' | 'intake' | 'calendar'; openOnly?: boolean }
  | null;

export interface WorkTeams {
  enabled: boolean;
  contexts: WorkContext[];
  links: Participation[];
  contributors: Contributor[];
  myTeams: Team[];
  pinnedIds: string[];
  focus: ContextKey | null;
  page: TeamPage;
  setFocus: (key: ContextKey | null) => void;
  navigate: (page: TeamPage) => void;
  togglePin: (teamId: string) => void;
  work: (teamId: string, context: ContextKey | null, openOnly?: boolean) => TaskItem[];
  involved: (context: ContextKey) => Team[];
  // A failed write returns a displayable explanation. Null means committed.
  saveLink: (value: Participation, mode: 'create' | 'edit') => string | null;
  removeLink: (context: ContextKey, teamId: string) => string | null;
  savePerson: (value: Contributor, mode: 'create' | 'edit') => string | null;
  removePerson: (context: ContextKey, userId: string) => string | null;
  assign: (taskId: string, teamId: string | null) => string | null;
  createProduct: (name: string, projectIds: string[]) => ContextKey | null;
  productProjects: (key: ContextKey) => string[];
  updateProductProjects: (key: ContextKey, projectIds: string[]) => string | null;
  membershipConflict: (teamId: string, nextIds: string[]) => boolean;
}
export type LinkCheck = (value: Participation, team: Team, users: UserProfile[]) => string | null;
