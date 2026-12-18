import {
  canTriageProject,
  canViewApproval,
  canViewEmail,
  canViewMeeting,
  canViewProject,
} from '../lib/permissions';
import { serverRetrievalCheck } from './cachedWorkspaceRows';
import type { Conversation } from '../api/clients/chat';
import type {
  AiExcludedFolder,
  ApprovalRequest,
  BaseRecord,
  BaseTemplateDefinition,
  CopilotCitation,
  CopilotMessage,
  EmailMessage,
  MeetingRecord,
  TaskItem,
  TaskProject,
  Team,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../types/achilles';
import type { NavSnapshot } from './types';

let uniqueIdCounter = 0;

export function createUniqueId(prefix: string): string {
  uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${Date.now()}-${uniqueIdCounter}-${rand}`;
}

export function nowTimeStr(): string {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function buildTemplateRecords(
  templateDef: BaseTemplateDefinition | undefined,
  tableId: string,
  fallbackOwnerId: string,
  validUserIds: Set<string>
): BaseRecord[] {
  const ts = `${Date.now()}-${(uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000)}`;
  if (!templateDef || templateDef.records.length === 0) {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Sample Item 1',
        ownerId: fallbackOwnerId,
        department: 'Product',
        stage: 'Backlog',
        priority: 'P1',
        budget: 0,
        targetDate: '2026-12-10',
        notes: 'Click to edit details, assign owners, or run Copilot AI Fill.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  return templateDef.records.map((rec, idx) => ({
    id: `rec-${ts}-${idx + 1}`,
    tableId,
    title: rec.title,
    ownerId: rec.ownerId && validUserIds.has(rec.ownerId) ? rec.ownerId : fallbackOwnerId,
    department: rec.department,
    stage: rec.stage,
    priority: rec.priority,
    budget: rec.budget,
    targetDate: rec.targetDate,
    notes: rec.notes,
    aiFieldSummary: rec.aiFieldSummary,
    aiFilled: rec.aiFilled,
    ...(typeof rec.score === 'number' ? { score: rec.score } : {}),
  }));
}

export const MAX_NAV_HISTORY = 50;

export function snapshotsEqual(a: NavSnapshot, b: NavSnapshot): boolean {
  return (
    a.appMode === b.appMode &&
    a.docsTab === b.docsTab &&
    a.activeModule === b.activeModule &&
    a.homeInConversation === b.homeInConversation &&
    a.activeAssetId === b.activeAssetId &&
    a.selectedSpaceId === b.selectedSpaceId &&
    a.driveSection === b.driveSection &&
    a.taskScope === b.taskScope &&
    a.activeProjectId === b.activeProjectId &&
    a.activeProjectScope === b.activeProjectScope &&
    a.adminTab === b.adminTab &&
    a.contactsTab === b.contactsTab &&
    a.activeAgentId === b.activeAgentId &&
    a.activeAgentsView === b.activeAgentsView &&
    a.activeAgentDetailTab === b.activeAgentDetailTab
  );
}

export function normalizeTeamHandle(raw: string, fallbackName?: string): string {
  const clean = (val: string) =>
    val
      .trim()
      .toLowerCase()
      .replace(/^@+/, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24);
  return clean(raw) || (fallbackName ? clean(fallbackName) : '') || 'team';
}

export function buildUniqueAgentHandle(
  rawHandle: string | undefined,
  cleanName: string,
  existingHandles: Set<string>
): string {
  const rawSlug =
    (rawHandle || cleanName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'custom-agent';
  let handle = rawSlug;
  let suffix = 2;
  while (existingHandles.has(handle)) {
    handle = `${rawSlug}-${suffix}`;
    suffix += 1;
  }
  return handle;
}

export function buildCopilotRefusalMessage(
  reason: 'no_space_access' | 'confidential_excluded' | 'folder_excluded',
  userName: string
): CopilotMessage {
  const reasonDetail =
    reason === 'confidential_excluded'
      ? 'This file is marked confidential and isn’t available to Copilot.'
      : reason === 'folder_excluded'
        ? 'This folder is excluded from Copilot search in your organization settings.'
        : `You don’t have access to those files under **${userName}**’s workspace permissions.`;
  return {
    id: createUniqueId('cp-a'),
    role: 'assistant',
    timestamp: nowTimeStr(),
    content: `**Access Restricted**\n\n${reasonDetail}\n\nTry asking about files in Spaces or projects you belong to.`,
    citations: [],
  };
}

export interface CopilotCitationContext {
  currentUser: UserProfile;
  scopedProject: TaskProject | undefined;
  assets: WorkspaceAsset[];
  spaces: WorkspaceSpace[];
  teams: Team[];
  aiExcludedFolders: AiExcludedFolder[];
  tasks: TaskItem[];
  projects: TaskProject[];
  emails: EmailMessage[];
  approvals: ApprovalRequest[];
  meetings: MeetingRecord[];
  conversations: Conversation[];
}

export function filterCopilotCitations(
  candidates: CopilotCitation[],
  ctx: CopilotCitationContext
): CopilotCitation[] {
  const {
    currentUser,
    scopedProject,
    assets,
    spaces,
    teams,
    aiExcludedFolders,
    tasks,
    projects,
    emails,
    approvals,
    meetings,
    conversations,
  } = ctx;
  return candidates.filter((c) => {
    if (c.module === 'workspace') {
      if (!c.entityId) return false;
      const asset = assets.find((a) => a.id === c.entityId);
      if (!asset) return false;
      if (scopedProject && !asset.projectIds?.includes(scopedProject.id)) return false;
      return serverRetrievalCheck(asset, spaces, aiExcludedFolders).allowed;
    }
    if (c.module === 'tasks') {
      if (!c.entityId) return true;
      const task = tasks.find((t) => t.id === c.entityId);
      if (!task) return false;
      if (scopedProject && task.projectId !== scopedProject.id) return false;
      if (task.projectId) {
        const proj = projects.find((p) => p.id === task.projectId);
        return Boolean(
          proj && proj.status !== 'archived' && canViewProject(currentUser, proj, teams)
        );
      }
      return (
        task.assigneeId === currentUser.id ||
        task.reporterId === currentUser.id ||
        canTriageProject(currentUser, undefined, teams)
      );
    }
    if (c.module === 'chat') {
      if (!c.entityId) return false;
      // The conversations cache only holds conversations the user belongs to, so membership is the
      // id being present in it (the chat slice moved to the W1-7 client cache).
      return conversations.some((conv) => conv.id === c.entityId);
    }
    if (c.module === 'mail') {
      if (!c.entityId) return false;
      const email = emails.find((e) => e.id === c.entityId);
      return Boolean(email && canViewEmail(currentUser, email));
    }
    if (c.module === 'approvals') {
      if (!c.entityId) {
        return approvals.some((a) => canViewApproval(currentUser, a));
      }
      const approval = approvals.find((a) => a.id === c.entityId);
      return Boolean(approval && canViewApproval(currentUser, approval));
    }
    if (c.module === 'meetings') {
      if (!c.entityId) return false;
      const meeting = meetings.find((m) => m.id === c.entityId);
      return Boolean(meeting && canViewMeeting(currentUser, meeting));
    }
    return true;
  });
}
