import type { WorkItemDetail, WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject, WorkTeamSummary } from '../../../../api/clients/work/contexts';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';

export type CopilotWriteActionId =
  | 'work.createTask'
  | 'work.assignTask'
  | 'work.moveTask'
  | 'work.completeTask';

export type CopilotReadActionId =
  | 'work.showBlockers'
  | 'work.openProject'
  | 'work.openProduct'
  | 'work.openTeam'
  | 'work.openTeams'
  | 'work.openCalendar'
  | 'work.openDashboard'
  | 'work.openRequests';

export type CopilotActionId = CopilotWriteActionId | CopilotReadActionId;

export interface CreateTaskDraft {
  title: string;
  projectId: string | null;
  assigneeId: string;
  dueOn: string | null;
  priority: string;
}

export interface AssignTaskDraft {
  taskId: string;
  assigneeId: string;
}

export interface MoveTaskDraft {
  taskId: string;
  projectId: string | null;
  teamId: string | null;
}

export interface CompleteTaskDraft {
  taskId: string;
}

export type CopilotPreviewStatus =
  | 'open'
  | 'confirming'
  | 'confirmed'
  | 'cancelled'
  | 'stale'
  | 'refused';

export interface CopilotPreviewBinding {
  previewId: string;
  commandId: string;
  actorId: string;
  orgId: string;
  scopeKey: string;
  createdAt: number;
  expiresAt: number;
}

export interface CopilotPreviewResult {
  itemId: string;
  key: string;
  title: string;
  summary: string;
}

interface CopilotPreviewBase extends CopilotPreviewBinding {
  status: CopilotPreviewStatus;
  error?: string;
  validationError?: string;
  result?: CopilotPreviewResult;
}

export interface CreateTaskPreview extends CopilotPreviewBase {
  actionId: 'work.createTask';
  draft: CreateTaskDraft;
  destination: {
    projectName: string;
    projectVersion: number | null;
    assigneeName: string;
    scopeNote: string;
  };
}

export interface AssignTaskPreview extends CopilotPreviewBase {
  actionId: 'work.assignTask';
  draft: AssignTaskDraft;
  target: {
    itemId: string;
    version: number;
    key: string;
    title: string;
    projectId: string | null;
    projectName: string;
    currentAssigneeId: string | null;
    currentAssigneeName: string;
  };
}

export interface MoveTaskPreview extends CopilotPreviewBase {
  actionId: 'work.moveTask';
  draft: MoveTaskDraft;
  target: {
    itemId: string;
    version: number;
    key: string;
    title: string;
    projectId: string | null;
    projectName: string;
    teamId: string | null;
  };
  destination: {
    projectName: string;
    projectVersion: number | null;
  };
}

export interface CompleteTaskPreview extends CopilotPreviewBase {
  actionId: 'work.completeTask';
  draft: CompleteTaskDraft;
  target: {
    itemId: string;
    version: number;
    key: string;
    title: string;
    category: string;
    typeKey: string;
  };
}

export type CopilotPreview =
  | CreateTaskPreview
  | AssignTaskPreview
  | MoveTaskPreview
  | CompleteTaskPreview;

export interface CopilotEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  tone?: 'error' | 'info';
  preview?: CopilotPreview;
}

export interface CopilotRefs {
  projects: WorkProject[];
  products: WorkProduct[];
  teams: WorkTeamSummary[];
  directory: DirectoryEntryResponse[];
  items: WorkItemSummary[];
}

export interface CopilotRefFailures {
  projects: boolean;
  products: boolean;
  teams: boolean;
  directory: boolean;
  items: boolean;
}

export const EMPTY_REFS: CopilotRefs = {
  projects: [],
  products: [],
  teams: [],
  directory: [],
  items: [],
};

export const NO_REF_FAILURES: CopilotRefFailures = {
  projects: false,
  products: false,
  teams: false,
  directory: false,
  items: false,
};

export interface CopilotActor {
  id: string;
  name: string;
  email?: string;
  orgRole: string;
}

export interface CopilotBindingInput {
  actorId: string;
  orgId: string;
  scopeKey: string;
}

export interface CopilotPreviewMeta {
  previewId: string;
  commandId: string;
  createdAt: number;
  expiresAt: number;
}

export type ExtractedTaskDetail = Pick<
  WorkItemDetail,
  | 'id'
  | 'key'
  | 'title'
  | 'version'
  | 'projectId'
  | 'teamId'
  | 'assigneeId'
  | 'reporterId'
  | 'category'
  | 'typeKey'
  | 'isArchived'
  | 'isBlocked'
  | 'hasRestrictedBlockers'
  | 'parentId'
  | 'childIds'
  | 'blockedByIds'
  | 'capabilities'
>;
