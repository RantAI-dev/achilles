import { describe, expect, it } from 'bun:test';
import orgFixture from '../../demo/fixtures/org.json';
import teamsFixture from '../../demo/fixtures/teams.json';
import usersFixture from '../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../dataSource';
import { PERSISTENCE_SCHEMA_VERSION } from '../persistence';
import { CURRENT_USER_ID, INITIAL_TEAMS, SEED_ORGANIZATION, SEED_USERS } from '../seedData';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function assertUuid(value: string | undefined, label: string) {
  expect(value, `${label} should be defined`).toBeDefined();
  expect(UUID_RE.test(value ?? ''), `${label} (${value}) should be a valid UUID`).toBe(true);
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

  it('derives org, users, and teams from shared JSON fixtures and bumps persistence version', () => {
    expect(SEED_ORGANIZATION.id).toBe(orgFixture.id);
    expect(SEED_ORGANIZATION.name).toBe(orgFixture.name);
    expect(SEED_USERS).toEqual(usersFixture as typeof SEED_USERS);
    expect(INITIAL_TEAMS).toEqual(teamsFixture as typeof INITIAL_TEAMS);
    expect(CURRENT_USER_ID).toBe(SEED_USERS[0].id);
    expect(PERSISTENCE_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
  });
});
