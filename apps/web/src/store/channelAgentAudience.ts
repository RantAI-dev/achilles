import { demoRuntime } from '../api/demoRuntime';
import { canViewApproval, canViewMeeting, canViewProject } from '../lib/permissions';
import type {
  AgentAuditEntry,
  AgentAuditOutcome,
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
 * Door 1 resolves the audience against the live demo store through the
 * sanctioned demoRuntime door — never a cached roster — and Door 2 (the real
 * server, or an api-only build with no demo runtime) has no endpoint that
 * resolves channel members and their Workspace rights together, so a channel
 * invocation there is always answered to the caller alone.
 */
export function liveChannelSharedAssetIds(args: {
  isDemoMode: boolean;
  channelId?: string;
  callerId: string;
  candidateAssetIds: string[];
}): string[] | null {
  if (!args.isDemoMode || !args.channelId || !demoRuntime?.resolveChannelWorkspaceIntersection) {
    return null;
  }
  const resolved = demoRuntime.resolveChannelWorkspaceIntersection(
    args.channelId,
    args.callerId,
    args.candidateAssetIds
  );
  return resolved.kind === 'shared' && resolved.assetIds.length > 0 ? resolved.assetIds : null;
}

/**
 * The caller's allowed assets that are also in the live audience intersection,
 * with the governance exclusion check applied on top of the live result.
 */
export function intersectAssetsForChannelAudience(
  callerAllowed: WorkspaceAsset[],
  sharedAssetIds: readonly string[],
  spaces: WorkspaceSpace[],
  aiExcludedFolders: AiExcludedFolder[]
): WorkspaceAsset[] {
  const ids = new Set(sharedAssetIds);
  return callerAllowed.filter(
    (asset) => ids.has(asset.id) && serverRetrievalCheck(asset, spaces, aiExcludedFolders).allowed
  );
}

export interface ChannelAuditFields {
  outcome: AgentAuditOutcome;
  reason: string;
  prompt: string;
  retrievedAssetIds: string[];
}

export const REDACTED_CHANNEL_SHARED_PROMPT = '[Channel request]';
export const REDACTED_CHANNEL_PRIVATE_PROMPT = '[Channel request answered privately]';

/**
 * The broadly visible audit fields for a channel invocation. Shared: only the
 * posted intersection ids, an allowed outcome, and a redacted prompt so a
 * caller's prompt naming a refused file never leaks to audit viewers. Private
 * fallback: nothing caller-scoped at all — no retrieved ids, no filtered
 * outcome, and no raw prompt.
 */
export function channelAuditFields(args: {
  deliverShared: boolean;
  sharedAssetIds: string[];
  callerRetrievedAssetIds: string[];
  prompt: string;
}): ChannelAuditFields {
  void args.prompt;
  if (args.deliverShared) {
    return {
      outcome: 'allowed',
      reason: channelAuditReason(args.sharedAssetIds.length),
      prompt: REDACTED_CHANNEL_SHARED_PROMPT,
      retrievedAssetIds: [...args.sharedAssetIds],
    };
  }
  void args.callerRetrievedAssetIds;
  return {
    outcome: 'blocked',
    reason: 'Answered privately to caller.',
    prompt: REDACTED_CHANNEL_PRIVATE_PROMPT,
    retrievedAssetIds: [],
  };
}

const DIRTY_REASON_WORDING =
  /suppressed|withheld|blocked|refused|confidential|restricted|excluded|omitted|zero-leak/i;

function isVerifiedCleanChannelAudit(entry: AgentAuditEntry): boolean {
  if (entry.channelAudienceVerified !== true) return false;
  if ((entry.blockedAssetIds?.length ?? 0) > 0) return false;
  if (DIRTY_REASON_WORDING.test(entry.reason)) return false;
  if (entry.outcome === 'allowed') {
    return entry.prompt === REDACTED_CHANNEL_SHARED_PROMPT;
  }
  if (entry.outcome === 'blocked') {
    return (
      (entry.retrievedAssetIds?.length ?? 0) === 0 &&
      (entry.prompt === REDACTED_CHANNEL_PRIVATE_PROMPT ||
        entry.prompt === REDACTED_CHANNEL_SHARED_PROMPT)
    );
  }
  return false;
}

/**
 * Sanitizes persisted channel audit entries on hydration: any legacy channel
 * row lacking the explicit `channelAudienceVerified` marker (or failing the
 * clean-row invariants) is redacted completely so legacy caller-only ids or
 * raw prompts can never leak. Non-channel entries are returned untouched.
 */
export function sanitizeChannelAuditLogs(entries: AgentAuditEntry[]): AgentAuditEntry[] {
  return entries.map((entry) => {
    if (!entry.channelId) return entry;
    if (isVerifiedCleanChannelAudit(entry)) return entry;
    return {
      ...entry,
      outcome: 'blocked',
      prompt: REDACTED_CHANNEL_SHARED_PROMPT,
      reason: 'No sources retrieved for the channel audience.',
      retrievedAssetIds: [],
      blockedAssetIds: [],
      channelAudienceVerified: true,
    };
  });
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
