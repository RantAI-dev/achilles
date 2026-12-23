// The demo door's workspace: every seed list copied, so a reset starts from clean fixtures.
// Only src/demo/ and the demo build reach this file (docs/cutover.md).
import type { WorkspaceDataSource, WorkspaceSnapshot } from '../data/dataSource';
import {
  CURRENT_USER_ID,
  INITIAL_TEAMS,
  SEED_AGENTS,
  SEED_AGENT_AUDIT_LOGS,
  SEED_AI_EXCLUDED_FOLDERS,
  SEED_APPROVALS,
  SEED_AUDIT_LOGS,
  SEED_BASE_ACCOUNTS,
  SEED_BASE_APPS,
  SEED_BASE_AUTOMATIONS,
  SEED_BASE_MILESTONES,
  SEED_BASE_RECORDS,
  SEED_BASE_TEMPLATES,
  SEED_COPILOT_SESSIONS,
  SEED_EMAILS,
  SEED_MEETINGS,
  SEED_ORGANIZATION,
  SEED_PROJECTS,
  SEED_SPRINTS,
  SEED_TASKS,
  SEED_USERS,
} from '../data/seedData';
import { withWorkStructure } from './seedWorkStructure';

export const seedWorkspaceDataSource: WorkspaceDataSource = {
  id: 'seed-demo',
  mode: 'demo',
  loadInitialSnapshot: (): WorkspaceSnapshot => ({
    organization: {
      ...SEED_ORGANIZATION,
      calendarSettings: {
        ...SEED_ORGANIZATION.calendarSettings,
        workingDays: [...SEED_ORGANIZATION.calendarSettings.workingDays],
        holidays: SEED_ORGANIZATION.calendarSettings.holidays.map((h) => ({ ...h })),
      },
    },
    users: SEED_USERS.map((u) => ({ ...u })),
    teams: INITIAL_TEAMS.map((t) => ({ ...t, memberIds: [...t.memberIds] })),
    projects: SEED_PROJECTS.map((p) => ({ ...p, memberIds: [...p.memberIds] })),
    sprints: SEED_SPRINTS.map((s) => ({ ...s })),
    baseRecords: SEED_BASE_RECORDS.map((r) => ({ ...r })),
    baseAccounts: SEED_BASE_ACCOUNTS.map((a) => ({ ...a })),
    baseMilestones: SEED_BASE_MILESTONES.map((m) => ({ ...m })),
    baseCustomTables: [],
    baseApps: SEED_BASE_APPS.map((app) => ({
      ...app,
      sourceTables: [...app.sourceTables],
      promptHistory: [...app.promptHistory],
      widgets: { ...app.widgets },
    })),
    baseAutomations: SEED_BASE_AUTOMATIONS.map((rule) => ({ ...rule })),
    baseTemplates: SEED_BASE_TEMPLATES.map((tpl) => ({
      ...tpl,
      records: tpl.records.map((rec) => ({ ...rec })),
    })),
    emails: SEED_EMAILS.map((e) => ({
      ...e,
      labels: e.labels ? [...e.labels] : undefined,
      threadReplies: e.threadReplies ? e.threadReplies.map((r) => ({ ...r })) : undefined,
    })),
    meetings: SEED_MEETINGS.map((m) => ({
      ...m,
      participantIds: [...m.participantIds],
      transcript: m.transcript.map((t) => ({ ...t })),
      keyDecisions: [...m.keyDecisions],
      actionItems: m.actionItems.map((ai) => ({ ...ai })),
    })),
    tasks: withWorkStructure(SEED_TASKS).map((t) => ({
      ...t,
      labels: t.labels ? [...t.labels] : undefined,
      subtasks: t.subtasks ? t.subtasks.map((s) => ({ ...s })) : undefined,
      comments: t.comments ? t.comments.map((c) => ({ ...c })) : undefined,
      activityLog: t.activityLog ? t.activityLog.map((a) => ({ ...a })) : undefined,
    })),
    approvals: SEED_APPROVALS.map((apr) => ({
      ...apr,
      chain: apr.chain.map((step) => ({ ...step })),
    })),
    agents: SEED_AGENTS.map((ag) => ({
      ...ag,
      starterPrompts: [...ag.starterPrompts],
      knowledgeSpaceIds: [...ag.knowledgeSpaceIds],
      knowledgeProjectIds: [...ag.knowledgeProjectIds],
      knowledgeAssetIds: [...ag.knowledgeAssetIds],
      allowedTools: [...ag.allowedTools],
    })),
    agentAuditLogs: SEED_AGENT_AUDIT_LOGS.map((log) => ({
      ...log,
      retrievedAssetIds: [...log.retrievedAssetIds],
      blockedAssetIds: [...log.blockedAssetIds],
    })),
    auditLogs: SEED_AUDIT_LOGS.map((l) => ({ ...l })),
    aiExcludedFolders: SEED_AI_EXCLUDED_FOLDERS.map((f) => ({ ...f })),
    copilotSessions: SEED_COPILOT_SESSIONS.map((s) => ({
      ...s,
      messages: s.messages.map((m) => ({ ...m })),
    })),
    defaultUserId: CURRENT_USER_ID,
  }),
};
