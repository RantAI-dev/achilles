import { describe, expect, it } from 'bun:test';
import orgFixture from '../../demo/fixtures/org.json';
import teamsFixture from '../../demo/fixtures/teams.json';
import usersFixture from '../../demo/fixtures/users.json';
import type { ModuleId } from '../../types/achilles';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import type { WorkspaceSnapshot } from '../dataSource';
import { PERSISTENCE_SCHEMA_VERSION } from '../persistence';
import { CURRENT_USER_ID, INITIAL_TEAMS, SEED_ORGANIZATION, SEED_USERS } from '../seedData';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTERNAL_GUEST_EMAIL = 'taylor@northstar.test';
const INTENTIONAL_EXTERNAL_DEPT_ID = 'a6f7c0b2-ae93-500d-a452-e5d50e7d4ac5';

function assertUuid(value: string | undefined, label: string) {
  expect(value, `${label} should be defined`).toBeDefined();
  expect(UUID_RE.test(value ?? ''), `${label} (${value}) should be a valid UUID`).toBe(true);
}

function assertRef(value: string | undefined, targetIds: Set<string>, label: string) {
  if (!value) return;
  if (!targetIds.has(value)) {
    throw new Error(`Broken reference at ${label}: ${value}`);
  }
}

function assertSnapshotReferentialIntegrity(snap: WorkspaceSnapshot) {
  const userIds = new Set(snap.users.map((u) => u.id));
  const deptIds = new Set(snap.departments.map((d) => d.id));
  const teamIds = new Set(snap.teams.map((t) => t.id));
  const spaceIds = new Set(snap.spaces.map((s) => s.id));
  const assetIds = new Set(snap.assets.map((a) => a.id));
  const baseAssetIds = new Set(snap.assets.filter((a) => a.type === 'base').map((a) => a.id));
  const channelIds = new Set(snap.channels.map((c) => c.id));
  const approvalIds = new Set(snap.approvals.map((a) => a.id));
  const roomIds = new Set(snap.meetingRooms.map((r) => r.id));
  const meetingIds = new Set(snap.meetings.map((m) => m.id));
  const projectIds = new Set(snap.projects.map((p) => p.id));
  const sprintIds = new Set(snap.sprints.map((s) => s.id));
  const taskIds = new Set(snap.tasks.map((t) => t.id));
  const epicIds = new Set(snap.tasks.filter((t) => t.issueType === 'epic').map((t) => t.id));
  const baseAccountIds = new Set(snap.baseAccounts.map((a) => a.id));
  const baseRecordIds = new Set(snap.baseRecords.map((r) => r.id));
  const emailIds = new Set(snap.emails.map((e) => e.id));
  const agentIds = new Set(snap.agents.map((a) => a.id));

  const moduleTargetIds: Partial<Record<ModuleId, Set<string>>> = {
    tasks: taskIds,
    workspace: assetIds,
    approvals: approvalIds,
    meetings: meetingIds,
    chat: channelIds,
    mail: emailIds,
  };

  assertRef(snap.defaultUserId, userIds, 'defaultUserId');

  for (const u of snap.users) {
    if (
      u.orgRole === 'guest' &&
      u.email === EXTERNAL_GUEST_EMAIL &&
      u.departmentId === INTENTIONAL_EXTERNAL_DEPT_ID
    ) {
      // Intentional exception: Taylor Scott's external departmentId has no org-chart department row.
    } else {
      assertRef(u.departmentId, deptIds, `user(${u.name}).departmentId`);
    }
    assertRef(u.managerId, userIds, `user(${u.name}).managerId`);
  }

  for (const d of snap.departments) {
    assertRef(d.headId, userIds, `department(${d.name}).headId`);
    assertRef(d.parentId, deptIds, `department(${d.name}).parentId`);
  }

  for (const g of snap.groups) {
    for (const m of g.memberIds) assertRef(m, userIds, `group(${g.name}).memberIds`);
  }

  for (const t of snap.teams) {
    assertRef(t.leadId, userIds, `team(${t.name}).leadId`);
    for (const m of t.memberIds) assertRef(m, userIds, `team(${t.name}).memberIds`);
    assertRef(t.defaultSpaceId, spaceIds, `team(${t.name}).defaultSpaceId`);
  }

  for (const s of snap.spaces) {
    assertRef(s.teamId, teamIds, `space(${s.name}).teamId`);
    for (const m of s.managerIds) assertRef(m, userIds, `space(${s.name}).managerIds`);
    for (const m of s.memberIds ?? []) assertRef(m, userIds, `space(${s.name}).memberIds`);
  }

  for (const a of snap.assets) {
    assertRef(a.ownerId, userIds, `asset(${a.title}).ownerId`);
    assertRef(a.spaceId, spaceIds, `asset(${a.title}).spaceId`);
    assertRef(a.backingBaseId, baseAssetIds, `asset(${a.title}).backingBaseId`);
    assertRef(a.embeddedBaseId, baseAssetIds, `asset(${a.title}).embeddedBaseId`);
    for (const p of a.projectIds ?? []) assertRef(p, projectIds, `asset(${a.title}).projectIds`);
  }

  for (const ch of snap.channels) {
    for (const uid of Object.keys(ch.unreadByUser)) assertRef(uid, userIds, `channel(${ch.name}).unreadByUser`);
    for (const m of ch.memberIds) assertRef(m, userIds, `channel(${ch.name}).memberIds`);
    assertRef(ch.dmUserId, userIds, `channel(${ch.name}).dmUserId`);
    assertRef(ch.pinnedAssetId, assetIds, `channel(${ch.name}).pinnedAssetId`);
    for (const ag of ch.agentIds ?? []) assertRef(ag, agentIds, `channel(${ch.name}).agentIds`);
    assertRef(ch.agentDmId, agentIds, `channel(${ch.name}).agentDmId`);
  }

  for (const msg of snap.messages) {
    assertRef(msg.channelId, channelIds, `message(${msg.id}).channelId`);
    assertRef(msg.senderId, userIds, `message(${msg.id}).senderId`);
    assertRef(msg.senderAgentId, agentIds, `message(${msg.id}).senderAgentId`);
    assertRef(msg.approvalId, approvalIds, `message(${msg.id}).approvalId`);
    assertRef(msg.convertedTaskId, taskIds, `message(${msg.id}).convertedTaskId`);
    if (msg.linkPreview) assertRef(msg.linkPreview.assetId, assetIds, `message(${msg.id}).linkPreview.assetId`);
    for (const cit of msg.citations ?? []) {
      if (cit.entityId) {
        const set = moduleTargetIds[cit.module];
        if (!set) throw new Error(`Unsupported citation module ${cit.module}`);
        assertRef(cit.entityId, set, `message(${msg.id}).citation.entityId`);
      }
    }
    if (msg.proposedAction?.payload) {
      const p = msg.proposedAction.payload;
      assertRef(p.roomId, roomIds, `message(${msg.id}).proposedAction.payload.roomId`);
      assertRef(p.approvalId, approvalIds, `message(${msg.id}).proposedAction.payload.approvalId`);
      assertRef(p.projectId, projectIds, `message(${msg.id}).proposedAction.payload.projectId`);
      for (const a of p.attendeeIds ?? []) assertRef(a, userIds, `message(${msg.id}).proposedAction.payload.attendeeIds`);
    }
  }

  for (const apr of snap.approvals) {
    assertRef(apr.requesterId, userIds, `approval(${apr.code}).requesterId`);
    assertRef(apr.chatChannelId, channelIds, `approval(${apr.code}).chatChannelId`);
    assertRef(apr.baseRecordId, baseRecordIds, `approval(${apr.code}).baseRecordId`);
    assertRef(apr.archiveBaseId, baseAssetIds, `approval(${apr.code}).archiveBaseId`);
    for (const step of apr.chain) assertRef(step.approverId, userIds, `approval(${apr.code}).chain.approverId`);
  }

  for (const ev of snap.calendarEvents) {
    assertRef(ev.roomId, roomIds, `calendarEvent(${ev.title}).roomId`);
    assertRef(ev.meetingId, meetingIds, `calendarEvent(${ev.title}).meetingId`);
    assertRef(ev.agendaDocId, assetIds, `calendarEvent(${ev.title}).agendaDocId`);
    for (const att of ev.attendeeIds) assertRef(att, userIds, `calendarEvent(${ev.title}).attendeeIds`);
  }

  for (const mtg of snap.meetings) {
    assertRef(mtg.hostId, userIds, `meeting(${mtg.title}).hostId`);
    for (const p of mtg.participantIds) assertRef(p, userIds, `meeting(${mtg.title}).participantIds`);
    assertRef(mtg.linkedAssetId, assetIds, `meeting(${mtg.title}).linkedAssetId`);
    assertRef(mtg.projectId, projectIds, `meeting(${mtg.title}).projectId`);
    for (const tr of mtg.transcript) assertRef(tr.speakerId, userIds, `meeting(${mtg.title}).transcript.speakerId`);
    for (const ai of mtg.actionItems) {
      assertRef(ai.assigneeId, userIds, `meeting(${mtg.title}).actionItem.assigneeId`);
      assertRef(ai.pushedTaskId, taskIds, `meeting(${mtg.title}).actionItem.pushedTaskId`);
    }
  }

  for (const proj of snap.projects) {
    assertRef(proj.leadId, userIds, `project(${proj.name}).leadId`);
    for (const m of proj.memberIds) assertRef(m, userIds, `project(${proj.name}).memberIds`);
    assertRef(proj.ownerTeamId, teamIds, `project(${proj.name}).ownerTeamId`);
    assertRef(proj.defaultSpaceId, spaceIds, `project(${proj.name}).defaultSpaceId`);
  }

  for (const spr of snap.sprints) {
    assertRef(spr.projectId, projectIds, `sprint(${spr.name}).projectId`);
  }

  for (const t of snap.tasks) {
    assertRef(t.assigneeId, userIds, `task(${t.title}).assigneeId`);
    assertRef(t.reporterId, userIds, `task(${t.title}).reporterId`);
    assertRef(t.projectId, projectIds, `task(${t.title}).projectId`);
    assertRef(t.sprintId, sprintIds, `task(${t.title}).sprintId`);
    assertRef(t.epicId, epicIds, `task(${t.title}).epicId`);
    if (t.sourceEntityId) {
      const set = moduleTargetIds[t.sourceModule];
      if (!set) throw new Error(`Unsupported task sourceModule ${t.sourceModule}`);
      assertRef(t.sourceEntityId, set, `task(${t.title}).sourceEntityId`);
    }
    assertRef(t.triagedById, userIds, `task(${t.title}).triagedById`);
    for (const cmt of t.comments ?? []) assertRef(cmt.authorId, userIds, `task(${t.title}).comment.authorId`);
    for (const act of t.activityLog ?? []) assertRef(act.actorId, userIds, `task(${t.title}).activityLog.actorId`);
  }

  for (const acc of snap.baseAccounts) {
    assertRef(acc.baseAssetId, baseAssetIds, `baseAccount(${acc.name}).baseAssetId`);
    assertRef(acc.ownerId, userIds, `baseAccount(${acc.name}).ownerId`);
  }

  for (const rec of snap.baseRecords) {
    assertRef(rec.tableId, baseAssetIds, `baseRecord(${rec.title}).tableId`);
    assertRef(rec.accountId, baseAccountIds, `baseRecord(${rec.title}).accountId`);
    assertRef(rec.ownerId, userIds, `baseRecord(${rec.title}).ownerId`);
  }

  for (const ms of snap.baseMilestones) {
    assertRef(ms.baseAssetId, baseAssetIds, `baseMilestone(${ms.title}).baseAssetId`);
    assertRef(ms.recordId, baseRecordIds, `baseMilestone(${ms.title}).recordId`);
    assertRef(ms.ownerId, userIds, `baseMilestone(${ms.title}).ownerId`);
  }

  for (const app of snap.baseApps) {
    assertRef(app.baseAssetId, baseAssetIds, `baseApp(${app.name}).baseAssetId`);
  }

  for (const rule of snap.baseAutomations) {
    assertRef(rule.baseAssetId, baseAssetIds, `baseAutomation(${rule.name}).baseAssetId`);
    assertRef(rule.targetChannelId, channelIds, `baseAutomation(${rule.name}).targetChannelId`);
  }

  for (const aud of snap.auditLogs) {
    assertRef(aud.actorId, userIds, `auditLog(${aud.id}).actorId`);
  }

  for (const cs of snap.copilotSessions) {
    assertRef(cs.projectId, projectIds, `copilotSession(${cs.title}).projectId`);
    assertRef(cs.ownerId, userIds, `copilotSession(${cs.title}).ownerId`);
    assertRef(cs.agentId ?? undefined, agentIds, `copilotSession(${cs.title}).agentId`);
    for (const m of cs.messages) {
      assertRef(m.agentId, agentIds, `copilotMessage(${m.id}).agentId`);
      for (const cit of m.citations ?? []) {
        if (cit.entityId) {
          const set = moduleTargetIds[cit.module];
          if (!set) throw new Error(`Unsupported citation module ${cit.module}`);
          assertRef(cit.entityId, set, `copilotMessage(${m.id}).citation.entityId`);
        }
      }
      if (m.actionProposal?.payload) {
        const p = m.actionProposal.payload;
        assertRef(p.roomId, roomIds, `copilotMessage(${m.id}).actionProposal.payload.roomId`);
        assertRef(p.approvalId, approvalIds, `copilotMessage(${m.id}).actionProposal.payload.approvalId`);
        assertRef(p.projectId, projectIds, `copilotMessage(${m.id}).actionProposal.payload.projectId`);
        for (const a of p.attendeeIds ?? []) {
          assertRef(a, userIds, `copilotMessage(${m.id}).actionProposal.payload.attendeeIds`);
        }
      }
    }
  }

  for (const n of snap.notifications) {
    assertRef(n.actorId, userIds, `notification(${n.title}).actorId`);
    assertRef(n.recipientId, userIds, `notification(${n.title}).recipientId`);
    if (n.targetEntityId) {
      const set = moduleTargetIds[n.targetModule];
      if (!set) throw new Error(`Unsupported notification targetModule ${n.targetModule}`);
      assertRef(n.targetEntityId, set, `notification(${n.title}).targetEntityId`);
    }
  }

  for (const e of snap.emails) {
    assertRef(e.ownerId, userIds, `email(${e.subject}).ownerId`);
    assertRef(e.convertedTaskId, taskIds, `email(${e.subject}).convertedTaskId`);
  }

  for (const ag of snap.agents) {
    assertRef(ag.ownerId, userIds, `agent(${ag.name}).ownerId`);
    assertRef(ag.ownerTeamId, teamIds, `agent(${ag.name}).ownerTeamId`);
    assertRef(ag.projectId, projectIds, `agent(${ag.name}).projectId`);
    for (const s of ag.knowledgeSpaceIds) assertRef(s, spaceIds, `agent(${ag.name}).knowledgeSpaceIds`);
    for (const p of ag.knowledgeProjectIds) assertRef(p, projectIds, `agent(${ag.name}).knowledgeProjectIds`);
    for (const a of ag.knowledgeAssetIds) assertRef(a, assetIds, `agent(${ag.name}).knowledgeAssetIds`);
  }

  for (const aaud of snap.agentAuditLogs) {
    assertRef(aaud.agentId, agentIds, `agentAuditLog(${aaud.id}).agentId`);
    assertRef(aaud.agentOwnerId, userIds, `agentAuditLog(${aaud.id}).agentOwnerId`);
    assertRef(aaud.agentOwnerTeamId, teamIds, `agentAuditLog(${aaud.id}).agentOwnerTeamId`);
    assertRef(aaud.invokedByUserId, userIds, `agentAuditLog(${aaud.id}).invokedByUserId`);
    assertRef(aaud.channelId, channelIds, `agentAuditLog(${aaud.id}).channelId`);
    for (const a of aaud.retrievedAssetIds) assertRef(a, assetIds, `agentAuditLog(${aaud.id}).retrievedAssetIds`);
    for (const a of aaud.blockedAssetIds) assertRef(a, assetIds, `agentAuditLog(${aaud.id}).blockedAssetIds`);
  }

  for (const tpl of snap.baseTemplates) {
    for (const rec of tpl.records) {
      assertRef(rec.ownerId, userIds, `baseTemplate(${tpl.id}).record.ownerId`);
    }
  }
}

describe('seedData UUIDs and fixtures', () => {
  it('uses valid deterministic UUIDs for every seeded entity and preserves BaseTemplateId literals', () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();

    assertUuid(snap.organization.id, 'organization.id');
    for (const h of snap.organization.calendarSettings.holidays) {
      assertUuid(h.id, `holiday ${h.name}`);
    }
    assertUuid(snap.defaultUserId, 'defaultUserId');

    for (const u of snap.users) {
      assertUuid(u.id, `user ${u.name}`);
      assertUuid(u.departmentId, `user ${u.name} departmentId`);
      if (u.managerId) assertUuid(u.managerId, `user ${u.name} managerId`);
    }

    for (const d of snap.departments) {
      assertUuid(d.id, `department ${d.name}`);
      assertUuid(d.headId, `department ${d.name} headId`);
      if (d.parentId) assertUuid(d.parentId, `department ${d.name} parentId`);
    }

    for (const g of snap.groups) {
      assertUuid(g.id, `group ${g.name}`);
      for (const m of g.memberIds) assertUuid(m, `group ${g.name} memberId`);
    }

    for (const t of snap.teams) {
      assertUuid(t.id, `team ${t.name}`);
      assertUuid(t.leadId, `team ${t.name} leadId`);
      for (const m of t.memberIds) assertUuid(m, `team ${t.name} memberId`);
      if (t.defaultSpaceId) assertUuid(t.defaultSpaceId, `team ${t.name} defaultSpaceId`);
    }

    for (const s of snap.spaces) {
      assertUuid(s.id, `space ${s.name}`);
      if (s.teamId) assertUuid(s.teamId, `space ${s.name} teamId`);
      for (const m of s.managerIds) assertUuid(m, `space ${s.name} managerId`);
      for (const m of s.memberIds ?? []) assertUuid(m, `space ${s.name} memberId`);
    }

    for (const c of snap.externalContacts) {
      assertUuid(c.id, `externalContact ${c.name}`);
    }

    for (const a of snap.assets) {
      assertUuid(a.id, `asset ${a.title}`);
      assertUuid(a.ownerId, `asset ${a.title} ownerId`);
      if (a.spaceId) assertUuid(a.spaceId, `asset ${a.title} spaceId`);
      if (a.embeddedBaseId) assertUuid(a.embeddedBaseId, `asset ${a.title} embeddedBaseId`);
      if (a.backingBaseId) assertUuid(a.backingBaseId, `asset ${a.title} backingBaseId`);
      for (const p of a.projectIds ?? []) assertUuid(p, `asset ${a.title} projectId`);
    }

    for (const ch of snap.channels) {
      assertUuid(ch.id, `channel ${ch.name}`);
      for (const uid of Object.keys(ch.unreadByUser)) assertUuid(uid, `channel ${ch.name} unreadByUser key`);
      for (const m of ch.memberIds) assertUuid(m, `channel ${ch.name} memberId`);
      if (ch.dmUserId) assertUuid(ch.dmUserId, `channel ${ch.name} dmUserId`);
      if (ch.pinnedAssetId) assertUuid(ch.pinnedAssetId, `channel ${ch.name} pinnedAssetId`);
      if (ch.agentDmId) assertUuid(ch.agentDmId, `channel ${ch.name} agentDmId`);
      for (const ag of ch.agentIds ?? []) assertUuid(ag, `channel ${ch.name} agentId`);
    }

    for (const msg of snap.messages) {
      assertUuid(msg.id, 'message.id');
      assertUuid(msg.channelId, 'message.channelId');
      assertUuid(msg.senderId, 'message.senderId');
      if (msg.senderAgentId) assertUuid(msg.senderAgentId, 'message.senderAgentId');
      if (msg.approvalId) assertUuid(msg.approvalId, 'message.approvalId');
      if (msg.convertedTaskId) assertUuid(msg.convertedTaskId, 'message.convertedTaskId');
      if (msg.linkPreview) assertUuid(msg.linkPreview.assetId, 'message.linkPreview.assetId');
      for (const cit of msg.citations ?? []) {
        if (cit.entityId) assertUuid(cit.entityId, 'message.citation.entityId');
      }
    }

    for (const apr of snap.approvals) {
      assertUuid(apr.id, `approval ${apr.code}`);
      assertUuid(apr.requesterId, `approval ${apr.code} requesterId`);
      assertUuid(apr.chatChannelId, `approval ${apr.code} chatChannelId`);
      if (apr.baseRecordId) assertUuid(apr.baseRecordId, `approval ${apr.code} baseRecordId`);
      if (apr.archiveBaseId) assertUuid(apr.archiveBaseId, `approval ${apr.code} archiveBaseId`);
      for (const step of apr.chain) assertUuid(step.approverId, `approval ${apr.code} step.approverId`);
    }

    for (const room of snap.meetingRooms) assertUuid(room.id, `room ${room.name}`);
    for (const ev of snap.calendarEvents) {
      assertUuid(ev.id, `event ${ev.title}`);
      if (ev.roomId) assertUuid(ev.roomId, `event ${ev.title} roomId`);
      if (ev.meetingId) assertUuid(ev.meetingId, `event ${ev.title} meetingId`);
      if (ev.agendaDocId) assertUuid(ev.agendaDocId, `event ${ev.title} agendaDocId`);
      for (const att of ev.attendeeIds) assertUuid(att, `event ${ev.title} attendeeId`);
    }

    for (const mtg of snap.meetings) {
      assertUuid(mtg.id, `meeting ${mtg.title}`);
      assertUuid(mtg.hostId, `meeting ${mtg.title} hostId`);
      for (const p of mtg.participantIds) assertUuid(p, `meeting ${mtg.title} participantId`);
      if (mtg.linkedAssetId) assertUuid(mtg.linkedAssetId, `meeting ${mtg.title} linkedAssetId`);
      if (mtg.projectId) assertUuid(mtg.projectId, `meeting ${mtg.title} projectId`);
      for (const tr of mtg.transcript) {
        assertUuid(tr.id, 'transcript.id');
        assertUuid(tr.speakerId, 'transcript.speakerId');
      }
      for (const ai of mtg.actionItems) {
        assertUuid(ai.id, 'actionItem.id');
        assertUuid(ai.assigneeId, 'actionItem.assigneeId');
        if (ai.pushedTaskId) assertUuid(ai.pushedTaskId, 'actionItem.pushedTaskId');
      }
    }

    for (const proj of snap.projects) {
      assertUuid(proj.id, `project ${proj.name}`);
      assertUuid(proj.leadId, `project ${proj.name} leadId`);
      for (const m of proj.memberIds) assertUuid(m, `project ${proj.name} memberId`);
      if (proj.ownerTeamId) assertUuid(proj.ownerTeamId, `project ${proj.name} ownerTeamId`);
      if (proj.defaultSpaceId) assertUuid(proj.defaultSpaceId, `project ${proj.name} defaultSpaceId`);
    }

    for (const spr of snap.sprints) {
      assertUuid(spr.id, `sprint ${spr.name}`);
      assertUuid(spr.projectId, `sprint ${spr.name} projectId`);
    }

    for (const t of snap.tasks) {
      assertUuid(t.id, `task ${t.title}`);
      if (t.assigneeId) assertUuid(t.assigneeId, `task ${t.title} assigneeId`);
      if (t.reporterId) assertUuid(t.reporterId, `task ${t.title} reporterId`);
      if (t.projectId) assertUuid(t.projectId, `task ${t.title} projectId`);
      if (t.sprintId) assertUuid(t.sprintId, `task ${t.title} sprintId`);
      if (t.epicId) assertUuid(t.epicId, `task ${t.title} epicId`);
      if (t.sourceEntityId) assertUuid(t.sourceEntityId, `task ${t.title} sourceEntityId`);
      if (t.triagedById) assertUuid(t.triagedById, `task ${t.title} triagedById`);
      for (const sub of t.subtasks ?? []) assertUuid(sub.id, 'subtask.id');
      for (const cmt of t.comments ?? []) {
        assertUuid(cmt.id, 'comment.id');
        assertUuid(cmt.authorId, 'comment.authorId');
      }
      for (const act of t.activityLog ?? []) {
        assertUuid(act.id, 'activity.id');
        assertUuid(act.actorId, 'activity.actorId');
      }
    }

    for (const acc of snap.baseAccounts) {
      assertUuid(acc.id, `account ${acc.name}`);
      assertUuid(acc.baseAssetId, `account ${acc.name} baseAssetId`);
      assertUuid(acc.ownerId, `account ${acc.name} ownerId`);
    }
    for (const rec of snap.baseRecords) {
      assertUuid(rec.id, `record ${rec.title}`);
      assertUuid(rec.tableId, `record ${rec.title} tableId`);
      assertUuid(rec.ownerId, `record ${rec.title} ownerId`);
      if (rec.accountId) assertUuid(rec.accountId, `record ${rec.title} accountId`);
    }
    for (const ms of snap.baseMilestones) {
      assertUuid(ms.id, `milestone ${ms.title}`);
      assertUuid(ms.baseAssetId, `milestone ${ms.title} baseAssetId`);
      assertUuid(ms.recordId, `milestone ${ms.title} recordId`);
      assertUuid(ms.ownerId, `milestone ${ms.title} ownerId`);
    }
    for (const app of snap.baseApps) {
      assertUuid(app.id, `app ${app.name}`);
      assertUuid(app.baseAssetId, `app ${app.name} baseAssetId`);
    }
    for (const rule of snap.baseAutomations) {
      assertUuid(rule.id, `rule ${rule.name}`);
      assertUuid(rule.baseAssetId, `rule ${rule.name} baseAssetId`);
      if (rule.targetChannelId) assertUuid(rule.targetChannelId, `rule ${rule.name} targetChannelId`);
    }

    for (const folder of snap.aiExcludedFolders) assertUuid(folder.id, `folder ${folder.name}`);
    for (const aud of snap.auditLogs) {
      assertUuid(aud.id, 'auditLog.id');
      assertUuid(aud.actorId, 'auditLog.actorId');
    }

    for (const cs of snap.copilotSessions) {
      assertUuid(cs.id, `copilotSession ${cs.title}`);
      if (cs.projectId) assertUuid(cs.projectId, 'copilotSession.projectId');
      if (cs.ownerId) assertUuid(cs.ownerId, 'copilotSession.ownerId');
      if (cs.agentId) assertUuid(cs.agentId, 'copilotSession.agentId');
      for (const m of cs.messages) {
        assertUuid(m.id, 'copilotMessage.id');
        if (m.agentId) assertUuid(m.agentId, 'copilotMessage.agentId');
        for (const cit of m.citations ?? []) {
          if (cit.entityId) assertUuid(cit.entityId, 'copilotMessage.citation.entityId');
        }
      }
    }

    for (const n of snap.notifications) {
      assertUuid(n.id, `notification ${n.title}`);
      assertUuid(n.actorId, 'notification.actorId');
      if (n.recipientId) assertUuid(n.recipientId, 'notification.recipientId');
      if (n.targetEntityId) assertUuid(n.targetEntityId, 'notification.targetEntityId');
    }

    for (const e of snap.emails) {
      assertUuid(e.id, `email ${e.subject}`);
      if (e.ownerId) assertUuid(e.ownerId, 'email.ownerId');
      if (e.convertedTaskId) assertUuid(e.convertedTaskId, 'email.convertedTaskId');
      for (const rep of e.threadReplies ?? []) assertUuid(rep.id, 'email.reply.id');
    }

    for (const ag of snap.agents) {
      assertUuid(ag.id, `agent ${ag.name}`);
      assertUuid(ag.ownerId, 'agent.ownerId');
      if (ag.ownerTeamId) assertUuid(ag.ownerTeamId, 'agent.ownerTeamId');
      if (ag.projectId) assertUuid(ag.projectId, 'agent.projectId');
      for (const s of ag.knowledgeSpaceIds) assertUuid(s, 'agent.knowledgeSpaceId');
      for (const p of ag.knowledgeProjectIds) assertUuid(p, 'agent.knowledgeProjectId');
      for (const a of ag.knowledgeAssetIds) assertUuid(a, 'agent.knowledgeAssetId');
    }

    for (const aaud of snap.agentAuditLogs) {
      assertUuid(aaud.id, 'agentAuditLog.id');
      assertUuid(aaud.agentId, 'agentAuditLog.agentId');
      if (aaud.agentOwnerId) assertUuid(aaud.agentOwnerId, 'agentAuditLog.agentOwnerId');
      if (aaud.agentOwnerTeamId) assertUuid(aaud.agentOwnerTeamId, 'agentAuditLog.agentOwnerTeamId');
      assertUuid(aaud.invokedByUserId, 'agentAuditLog.invokedByUserId');
      if (aaud.channelId) assertUuid(aaud.channelId, 'agentAuditLog.channelId');
      for (const a of aaud.retrievedAssetIds) assertUuid(a, 'agentAuditLog.retrievedAssetId');
      for (const a of aaud.blockedAssetIds) assertUuid(a, 'agentAuditLog.blockedAssetId');
    }

    // BaseTemplateId literals must remain unchanged.
    expect(snap.baseTemplates.map((t) => t.id)).toEqual(['blank', 'project', 'crm', 'issues']);
    for (const tpl of snap.baseTemplates) {
      for (const rec of tpl.records) {
        if (rec.ownerId) assertUuid(rec.ownerId, `template ${tpl.id} record ownerId`);
      }
    }
  });

  it('resolves every entity reference in the seed snapshot to an existing entity of the right kind', () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    assertSnapshotReferentialIntegrity(snap);
  });

  it('rejects a snapshot with a broken entity reference', () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const broken: WorkspaceSnapshot = {
      ...snap,
      teams: [{ ...snap.teams[0], leadId: '00000000-0000-5000-8000-000000000000' }, ...snap.teams.slice(1)],
    };
    expect(() => assertSnapshotReferentialIntegrity(broken)).toThrow(
      /Broken reference at team\(Product & Design\)\.leadId/
    );
  });

  it('derives org, users, and teams from shared JSON fixtures and bumps persistence version', () => {
    expect(SEED_ORGANIZATION.id).toBe(orgFixture.id);
    expect(SEED_ORGANIZATION.name).toBe(orgFixture.name);
    expect(SEED_USERS).toEqual(usersFixture as typeof SEED_USERS);
    expect(INITIAL_TEAMS).toEqual(teamsFixture as typeof INITIAL_TEAMS);
    expect(CURRENT_USER_ID).toBe(SEED_USERS[0].id);
    expect(PERSISTENCE_SCHEMA_VERSION).toBe(2);
  });
});
