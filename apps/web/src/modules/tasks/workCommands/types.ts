import type { CopilotCitation, ModuleId, TaskItem, TaskPriority, TaskProject, Team, UserProfile } from '../../../types/achilles';
import type { ResourceRef } from '../connectedWork/types';

/** A source surface in Chat or Meetings that can own Work links. */
export interface WorkSource {
  ref: ResourceRef;
  /** Stable key including partType/partId, matching connectedWorkStore.resourceRefKey. */
  key: string;
  /** Safe origin label stored on the work item; never contains message bodies or notes. */
  label: string;
  /** Readable label shown inside the source UI and dialogs. */
  title: string;
  moduleLabel: string;
  kindLabel: string;
}

export interface WorkBacklinkItem {
  id: string;
  key?: string;
  title: string;
}

export interface WorkBacklinkRow {
  item: WorkBacklinkItem | TaskItem;
  relation: 'origin' | 'reference';
  linkId?: string;
  canUnlink: boolean;
}

export interface WorkTaskDraft {
  title: string;
  /** null is an explicit No project choice and must beat the active project scope. */
  projectId: string | null;
  assigneeId: string | null;
  dueDate: string | null;
  priority: TaskPriority;
}

export interface WorkProjectOption {
  id: string;
  name: string;
  key?: string;
  visibility?: string;
}

export interface WorkAssigneeOption {
  id: string;
  name: string;
}

export interface WorkLinkCandidate {
  id: string;
  key?: string;
  title: string;
  projectLabel: string;
  stateLabel: string;
}

export interface SourceCreateResult {
  ok: boolean;
  itemId?: string;
  existing?: boolean;
  error?: string;
}

export interface WorkCommandDraft extends WorkTaskDraft {
  issueType: 'task' | 'bug' | 'story';
}

export type WorkCommandActionId =
  | 'work.createTask'
  | 'work.moveTask'
  | 'work.assignTask'
  | 'work.completeTask'
  | 'work.showBlockers'
  | 'work.openCalendar'
  | 'work.openDashboard'
  | 'work.openRequests'
  | 'work.openTeams';

export interface WorkCommandPreviewField {
  label: string;
  value: string;
}

export interface WorkCommandPreview {
  previewId: string;
  commandId: string;
  inputHash?: string;
  actionId: WorkCommandActionId;
  actorId: string;
  orgId: string;
  createdAt: number;
  expiresAt: number;
  label: string;
  title: string;
  description: string;
  fields: WorkCommandPreviewField[];
  scopeNote: string;
  scopeChanging: boolean;
  destructive: boolean;
  draft: WorkCommandDraft | null;
  targetTaskId?: string;
  targetTaskSnapshot?: {
    title: string;
    projectId: string | null;
    assigneeId: string | null;
    status: TaskItem['status'];
  };
  targetProjectId?: string | null;
  targetAssigneeId?: string;
}

export interface WorkCommandResultInfo {
  itemId: string;
  title: string;
  href: string;
}

export interface WorkCommandEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  citations?: CopilotCitation[];
  preview?: WorkCommandPreview;
  previewStatus?: 'open' | 'confirming' | 'confirmed' | 'cancelled' | 'stale';
  result?: WorkCommandResultInfo;
  error?: string;
  /** For preview editing: current draft/patch fields. */
  editableDraft?: WorkCommandDraft | null;
  editableProjectId?: string | null;
  editableAssigneeId?: string;
}

export interface WorkCommandEnv {
  actor: UserProfile;
  orgId: string;
  tasks: readonly TaskItem[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  users: readonly UserProfile[];
  activeProjectScope: string | null;
  tasksAccessible: boolean;
  /** Only true on the demo/hybrid local door; server doors have no capture endpoints yet. */
  localWorkAvailable: boolean;
  todayIso: string;
  navigate?: (module: ModuleId, entityId?: string) => void;
}

export interface WorkCommandUiHandlers {
  addTask: (input: {
    title: string;
    issueType?: WorkCommandDraft['issueType'];
    dueDate?: string;
    priority?: TaskPriority;
    status?: TaskItem['status'];
    projectId?: string;
    assigneeId?: string | null;
    reporterId?: string;
    sourceType?: TaskItem['sourceType'];
    sourceLabel?: string;
    sourceModule?: ModuleId;
    sourceEntityId?: string;
  }) => string;
  updateTask: (taskId: string, patch: Partial<Omit<TaskItem, 'id'>>) => boolean;
  notify: (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void;
}

export interface WorkCommandParseResult {
  actionId: WorkCommandActionId;
  input: Record<string, unknown>;
  /** When the prompt needs a clarification instead of executing. */
  clarification?: string;
}
