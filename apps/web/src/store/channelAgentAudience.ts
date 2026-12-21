import type { Conversation, Member } from '../api/clients/chat';
import { canViewApproval, canViewAsset, canViewMeeting, canViewProject } from '../lib/permissions';
import type {
  AgentDefinition,
  AiExcludedFolder,
  ApprovalRequest,
  CopilotCitation,
  MeetingRecord,
  TaskItem,
  TaskProject,
  Team,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../types/achilles';
import { canAgentRetrieveServerAsset, serverRetrievalCheck } from './cachedWorkspaceRows';

/**
 * Who may read a channel invocation's answer, and what that answer may say.
 *
 * A channel answer is shared with every current member, so it may use only
 * Workspace files every active member may read. Anything less — an unknown
 * channel, a roster that cannot be read whole, a member with no profile —
 * falls back to the caller's private view alone. Member ids are never
 * silently dropped and partial ("some members can") access never counts.
 */
export type ChannelAudience = { kind: 'shared'; members: UserProfile[] } | { kind: 'private' };

export function resolveChannelAudience(args: {
  isDemoMode: boolean;
  channelId?: string;
  callerId: string;
  conversations: Conversation[] | undefined;
  members: Member[] | undefined;
  users: UserProfile[];
}): ChannelAudience {
  // Door 2 (the real server) has no endpoint that resolves a channel's
  // members and their Workspace rights together, so a channel invocation
  // there is answered to the caller alone, never posted to the channel.
  if (!args.isDemoMode || !args.channelId) return { kind: 'private' };
  const conversation = args.conversations?.find((c) => c.id === args.channelId);
  if (!conversation || !args.members || args.members.length === 0) return { kind: 'private' };
  // A short roster is an unread roster: someone is missing and unnamed.
  if (conversation.memberCount > 0 && args.members.length !== conversation.memberCount) {
    return { kind: 'private' };
  }
  const active: UserProfile[] = [];
  for (const row of args.members) {
    const user = args.users.find((u) => u.id === row.userId);
    if (!user) return { kind: 'private' };
    // Confirmed inactive rows (removed or deactivated members) do not
    // restrict the answer; every active member, guests included, does.
    if (row.isActive && !active.some((u) => u.id === user.id)) active.push(user);
  }
  if (active.length === 0 || !active.some((u) => u.id === args.callerId)) {
    return { kind: 'private' };
  }
  return { kind: 'shared', members: active };
}

/**
 * The exact audience intersection of the caller's allowed assets: an asset
 * stays only when every active channel member may read it and no governance
 * exclusion applies. Rights are judged from the rows already listed, so a
 * Space whose other members' grants no listed row proves is closed to this
 * answer — failing closed is the point.
 */
export function intersectAssetsForChannelAudience(
  callerAllowed: WorkspaceAsset[],
  members: UserProfile[],
  spaces: WorkspaceSpace[],
  teams: Team[],
  aiExcludedFolders: AiExcludedFolder[]
): WorkspaceAsset[] {
  return callerAllowed.filter(
    (asset) =>
      serverRetrievalCheck(asset, spaces, aiExcludedFolders).allowed &&
      members.every((member) => canViewAsset(member, asset, spaces, teams))
  );
}

/** A shared channel answer names only approved files: no folders, no refusals. */
export function buildChannelSharedContent(agent: AgentDefinition, assets: WorkspaceAsset[]): string {
  const headerLine = `**${agent.name}** (\`@${agent.handle}\`) — Grounded response:`;
  const bullets = assets.map((a) => `• **${a.title}**: ${a.description}`);
  return `${headerLine}\n\n${bullets.join('\n')}`;
}

/** The broadly visible channel audit line: a retrieved count, never a refusal. */
export function channelAuditReason(retrievedCount: number): string {
  return `Retrieved ${retrievedCount} asset(s) for the channel audience.`;
}

export interface BlockedAssetHit {
  asset: WorkspaceAsset;
  reason: string;
}

/** The private-surface RBAC notice, moved verbatim from the invocation path. */
export function buildRbacFilterNotice(args: {
  blockedAssets: BlockedAssetHit[];
  suppressedTasksCount: number;
  suppressedMeetingsCount: number;
  suppressedApprovalsCount: number;
  maskBlockedAssetNames: boolean;
  canRevealBlockedAssetTitle: (asset: WorkspaceAsset) => boolean;
  retrievedAssetCount: number;
}): string | undefined {
  const { blockedAssets, maskBlockedAssetNames, canRevealBlockedAssetTitle } = args;
  const groupIntersectionHits = blockedAssets.filter((b) => b.reason.includes('Group Chat Zero-Leak'));
  const confidentialHits = blockedAssets.filter(
    (b) => b.reason.includes('confidential') || b.reason.includes('Governance')
  );
  const viewableConfidentialHits = confidentialHits.filter((c) =>
    canRevealBlockedAssetTitle(c.asset)
  );
  const hiddenConfidentialCount = confidentialHits.length - viewableConfidentialHits.length;

  if (groupIntersectionHits.length > 0) {
    return `${groupIntersectionHits.length} source${groupIntersectionHits.length === 1 ? '' : 's'} suppressed by Group Chat Zero-Leak RBAC intersection.`;
  }
  if (confidentialHits.length > 0) {
    if (maskBlockedAssetNames || viewableConfidentialHits.length === 0) {
      return `${confidentialHits.length} restricted workspace source(s) blocked by Zero-Leak RBAC policy.`;
    }
    if (hiddenConfidentialCount === 0) {
      return `${viewableConfidentialHits.length} restricted doc (${viewableConfidentialHits.map((c) => c.asset.title).join(', ')}) blocked by AI-Excluded confidentiality guardrail.`;
    }
    return `${viewableConfidentialHits.length} restricted doc (${viewableConfidentialHits.map((c) => c.asset.title).join(', ')}) and ${hiddenConfidentialCount} restricted workspace source(s) blocked by Zero-Leak RBAC policy.`;
  }
  const totalSuppressed =
    args.suppressedMeetingsCount + args.suppressedTasksCount + args.suppressedApprovalsCount;
  if (totalSuppressed > 0) {
    return `${totalSuppressed} item${totalSuppressed === 1 ? '' : 's'} omitted by Group Chat Zero-Leak RBAC intersection.`;
  }
  if (blockedAssets.length > 0 && args.retrievedAssetCount === 0) {
    return blockedAssets[0].reason;
  }
  return undefined;
}

/** The private blocked answer, moved verbatim from the invocation path. */
export function buildBlockedContent(args: {
  blockedAssets: BlockedAssetHit[];
  currentUserName: string;
  canRevealBlockedAssetTitle: (asset: WorkspaceAsset) => boolean;
}): string {
  const { blockedAssets, canRevealBlockedAssetTitle } = args;
  const revealableBlocked = blockedAssets.filter((b) => canRevealBlockedAssetTitle(b.asset));
  const hiddenBlockedCount = blockedAssets.length - revealableBlocked.length;
  const blockedNames =
    revealableBlocked.length === 0
      ? blockedAssets.length === 1
        ? 'that restricted workspace source'
        : `${blockedAssets.length} restricted workspace sources`
      : hiddenBlockedCount === 0
        ? revealableBlocked.map((b) => `**${b.asset.title}**`).join(', ')
        : `${revealableBlocked.map((b) => `**${b.asset.title}**`).join(', ')} and ${hiddenBlockedCount} restricted workspace source(s)`;
  return (
    `I cannot retrieve ${blockedNames} under **${args.currentUserName}**’s current permissions.\n\n` +
    `• **Guardrail:** ${blockedAssets[0].reason}\n` +
    `• **Zero-Leak Enforcement:** No restricted content was summarized or leaked into this response.`
  );
}

/** Citation candidates from retrieved items, moved verbatim from the invocation path. */
export function buildAgentCitations(args: {
  allowedAssets: WorkspaceAsset[];
  allowedTasks: TaskItem[];
  allowedMeetings: MeetingRecord[];
  allowedApprovals: ApprovalRequest[];
}): CopilotCitation[] {
  const { allowedAssets, allowedTasks, allowedMeetings, allowedApprovals } = args;
  const citations: CopilotCitation[] = [];
  for (const a of allowedAssets.slice(0, 3)) {
    citations.push({ label: a.title, module: 'workspace', entityId: a.id });
  }
  if (citations.length < 3) {
    for (const t of allowedTasks.slice(0, 2)) {
      if (citations.length >= 4) break;
      citations.push({ label: t.key ?? t.title, module: 'tasks', entityId: t.id });
    }
  }
  if (citations.length < 4 && allowedMeetings[0]) {
    citations.push({
      label: allowedMeetings[0].title,
      module: 'meetings',
      entityId: allowedMeetings[0].id,
    });
  }
  if (citations.length < 4 && allowedApprovals[0]) {
    citations.push({
      label: allowedApprovals[0].code,
      module: 'approvals',
      entityId: allowedApprovals[0].id,
    });
  }
  return citations;
}

/** Defense-in-depth citation filter, moved verbatim from the invocation path. */
export function verifyAgentCitations(
  citations: CopilotCitation[],
  args: {
    agent: AgentDefinition;
    currentUser: UserProfile;
    allowedAssets: WorkspaceAsset[];
    allowedTasks: TaskItem[];
    allowedMeetings: MeetingRecord[];
    allowedApprovals: ApprovalRequest[];
    spaces: WorkspaceSpace[];
    teams: Team[];
    projects: TaskProject[];
    aiExcludedFolders: AiExcludedFolder[];
    isTriageCapableAgent: boolean;
  }
): CopilotCitation[] {
  const {
    agent,
    currentUser,
    allowedAssets,
    allowedTasks,
    allowedMeetings,
    allowedApprovals,
    spaces,
    teams,
    projects,
    aiExcludedFolders,
    isTriageCapableAgent,
  } = args;
  return citations.filter((c) => {
    if (c.module === 'workspace') {
      const asset = allowedAssets.find((a) => a.id === c.entityId);
      if (!asset) return false;
      return canAgentRetrieveServerAsset(agent, currentUser, asset, spaces, teams, projects, aiExcludedFolders)
        .allowed;
    }
    if (c.module === 'tasks') {
      const task = allowedTasks.find((t) => t.id === c.entityId);
      if (!task) return false;
      if (!task.projectId) {
        return (
          currentUser.orgRole !== 'guest' &&
          !agent.allowExternalGuests &&
          agent.visibility !== 'project' &&
          !agent.projectId &&
          (task.status === 'triage'
            ? isTriageCapableAgent
            : task.assigneeId === currentUser.id || task.reporterId === currentUser.id)
        );
      }
      const taskProject = projects.find((p) => p.id === task.projectId);
      return Boolean(
        taskProject && taskProject.status !== 'archived' && canViewProject(currentUser, taskProject, teams)
      );
    }
    if (c.module === 'approvals') {
      if (currentUser.orgRole === 'guest') return false;
      const apr = allowedApprovals.find((a) => a.id === c.entityId);
      return Boolean(apr && canViewApproval(currentUser, apr));
    }
    if (c.module === 'meetings') {
      const mtg = allowedMeetings.find((m) => m.id === c.entityId);
      return Boolean(mtg && canViewMeeting(currentUser, mtg));
    }
    return true;
  });
}
