import { describe, expect, it } from 'bun:test';
import { resolveChannelWorkspaceIntersection } from '../../demo/channelWorkspaceIntersection';
import type { ConversationMemberRecord } from '../../demo/chatStore';
import { DemoStore } from '../../demo/store';
import type { AgentAuditEntry } from '../../types/achilles';
import {
  channelAuditFields,
  liveChannelSharedAssetIds,
  sanitizeChannelAuditLogs,
} from '../channelAgentAudience';

const AT = '2026-01-01T00:00:00.000Z';
const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const MAYA = '784de967-6af3-5f40-9bb5-287dd2f528e8';
const TAYLOR = 'fa369b35-6fe9-5689-bddb-96773dfb0a6c';
const GUIDE = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const PILOT = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const FIXTURE_CHANNEL = '6a88a4ca-4c60-5e81-9089-5dd04144f953';
const ENG_TEAM = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const ENG_ASSET = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';

function memberRow(orgId: string, userId: string, order: number): ConversationMemberRecord {
  return { orgId, userId, lastReadSeq: 0, joinedOrder: order, role: 'member', hiddenThroughSeq: 0 };
}

function storeWithChannel(memberIds: string[], patch: { isExternal?: boolean; archivedAt?: string | null } = {}) {
  const store = new DemoStore();
  const base = store.chat.conversations.get(FIXTURE_CHANNEL)!;
  const orgId = base.orgId!;
  const conv = {
    ...base,
    id: 'test-channel',
    isExternal: patch.isExternal ?? false,
    archivedAt: patch.archivedAt ?? null,
    dissolvedAt: null,
    members: memberIds.map((userId, i) => memberRow(orgId, userId, i)),
  };
  store.chat.conversations.set(conv.id, conv);
  return { store, orgId, channelId: conv.id };
}

describe('live demo channel intersection', () => {
  it('includes a private-Space file when every live member has live access', () => {
    const { store, channelId } = storeWithChannel([ALEX, JORDAN]);
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE, PILOT])).toEqual({
      kind: 'shared',
      assetIds: [GUIDE, PILOT],
    });
  });

  it('a newly added live member immediately restricts the intersection', () => {
    const { store, channelId } = storeWithChannel([ALEX, JORDAN, MAYA]);
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE, PILOT])).toEqual({
      kind: 'shared',
      assetIds: [GUIDE],
    });
  });

  it('a demoted guest gains nothing from ownership or team membership', () => {
    const { store, orgId, channelId } = storeWithChannel([ALEX, TAYLOR]);
    const taylorMembership = store.memberships.find((m) => m.userId === TAYLOR && m.orgId === orgId);
    expect(taylorMembership).toBeDefined();
    taylorMembership!.role = 'guest';
    const pilotAsset = store.workspace.assets.get(PILOT)!;
    store.workspace.assets.set('asset-guest-owned', {
      ...pilotAsset,
      id: 'asset-guest-owned',
      title: 'Taylor draft',
      ownerId: TAYLOR,
    });
    const engAsset = store.workspace.assets.get(ENG_ASSET)!;
    store.workspace.assets.set('asset-guest-team', {
      ...engAsset,
      id: 'asset-guest-team',
      title: 'Taylor team doc',
      ownerId: TAYLOR,
    });
    if (!store.teamMembers.some((m) => m.userId === TAYLOR && m.teamId === ENG_TEAM)) {
      store.teamMembers.push({ id: 'tm-taylor-eng', orgId, teamId: ENG_TEAM, userId: TAYLOR, addedAt: AT });
    }
    expect(
      resolveChannelWorkspaceIntersection(store, channelId, ALEX, [
        GUIDE,
        PILOT,
        'asset-guest-owned',
        'asset-guest-team',
      ])
    ).toEqual({ kind: 'shared', assetIds: [PILOT] });
  });

  it('external conversations and external members fail closed', () => {
    const externalConv = storeWithChannel([ALEX, JORDAN], { isExternal: true });
    expect(
      resolveChannelWorkspaceIntersection(externalConv.store, externalConv.channelId, ALEX, [GUIDE])
    ).toEqual({ kind: 'private' });
    const { store, orgId, channelId } = storeWithChannel([ALEX]);
    const conv = store.chat.conversations.get(channelId)!;
    conv.members.push(memberRow('other-org-id', JORDAN, 1));
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE])).toEqual({
      kind: 'private',
    });
    expect(orgId).toBeTruthy();
  });

  it('a confirmed inactive member with no user profile does not force private fallback', () => {
    const { store, orgId, channelId } = storeWithChannel([ALEX, JORDAN, 'user-ghost']);
    store.memberships.push({
      id: 'm-ghost',
      orgId,
      userId: 'user-ghost',
      role: 'member',
      managerId: null,
      deactivatedAt: AT,
      createdAt: AT,
      updatedAt: AT,
      createdSeq: 9999,
    });
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE, PILOT])).toEqual({
      kind: 'shared',
      assetIds: [GUIDE, PILOT],
    });
  });

  it('an active member with no user profile fails closed', () => {
    const { store, orgId, channelId } = storeWithChannel([ALEX, 'user-ghost']);
    store.memberships.push({
      id: 'm-ghost-active',
      orgId,
      userId: 'user-ghost',
      role: 'member',
      managerId: null,
      deactivatedAt: null,
      createdAt: AT,
      updatedAt: AT,
      createdSeq: 9999,
    });
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE])).toEqual({
      kind: 'private',
    });
  });

  it('a deactivated real member is skipped, not restrictive', () => {
    const { store, orgId, channelId } = storeWithChannel([ALEX, JORDAN]);
    const jordanMembership = store.memberships.find((m) => m.userId === JORDAN && m.orgId === orgId)!;
    jordanMembership.deactivatedAt = AT;
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE, PILOT])).toEqual({
      kind: 'shared',
      assetIds: [GUIDE, PILOT],
    });
  });

  it('unknown, archived, non-member-caller and trashed-only cases are private', () => {
    const { store, channelId } = storeWithChannel([ALEX, JORDAN]);
    expect(resolveChannelWorkspaceIntersection(store, 'no-such-channel', ALEX, [GUIDE])).toEqual({
      kind: 'private',
    });
    expect(resolveChannelWorkspaceIntersection(store, channelId, MAYA, [GUIDE])).toEqual({
      kind: 'private',
    });
    const archived = storeWithChannel([ALEX, JORDAN], { archivedAt: AT });
    expect(
      resolveChannelWorkspaceIntersection(archived.store, archived.channelId, ALEX, [GUIDE])
    ).toEqual({ kind: 'private' });
    const guide = store.workspace.assets.get(GUIDE)!;
    store.workspace.assets.set(GUIDE, { ...guide, trashedAt: AT });
    expect(resolveChannelWorkspaceIntersection(store, channelId, ALEX, [GUIDE])).toEqual({
      kind: 'private',
    });
  });
});

describe('Door 2 gate', () => {
  it('is always private without the demo door', () => {
    expect(
      liveChannelSharedAssetIds({
        isDemoMode: false,
        channelId: FIXTURE_CHANNEL,
        callerId: ALEX,
        candidateAssetIds: [GUIDE],
      })
    ).toBeNull();
    expect(
      liveChannelSharedAssetIds({
        isDemoMode: true,
        channelId: undefined,
        callerId: ALEX,
        candidateAssetIds: [GUIDE],
      })
    ).toBeNull();
  });
});

describe('channelAuditFields', () => {
  it('shared entries record only posted ids with an allowed outcome and redacted prompt', () => {
    expect(
      channelAuditFields({
        deliverShared: true,
        sharedAssetIds: [GUIDE],
        callerRetrievedAssetIds: [GUIDE, PILOT],
        prompt: 'Summarize both including the secret pilot',
      })
    ).toEqual({
      outcome: 'allowed',
      reason: 'Retrieved 1 asset(s) for the channel audience.',
      prompt: '[Channel request]',
      retrievedAssetIds: [GUIDE],
    });
  });

  it('private fallback entries record nothing caller-scoped', () => {
    expect(
      channelAuditFields({
        deliverShared: false,
        sharedAssetIds: [],
        callerRetrievedAssetIds: [GUIDE, PILOT],
        prompt: 'Summarize the pilot scope',
      })
    ).toEqual({
      outcome: 'blocked',
      reason: 'Answered privately to caller.',
      prompt: '[Channel request answered privately]',
      retrievedAssetIds: [],
    });
  });
});

describe('sanitizeChannelAuditLogs', () => {
  const base: AgentAuditEntry = {
    id: 'a1',
    agentId: 'agent-1',
    agentName: 'Helper',
    invokedByUserId: ALEX,
    surface: 'chat-group',
    channelId: FIXTURE_CHANNEL,
    prompt: 'Summarize secret pilot doc',
    outcome: 'filtered',
    reason: 'Suppressed 2 docs via confidential blocked intersection.',
    retrievedAssetIds: [],
    blockedAssetIds: [PILOT],
    timestamp: '09:00:00',
  };

  it('redacts legacy channel entries whose shared delivery cannot be established', () => {
    const [blocked] = sanitizeChannelAuditLogs([base]);
    expect(blocked.outcome).toBe('blocked');
    expect(blocked.prompt).toBe('[Channel request]');
    expect(blocked.retrievedAssetIds).toEqual([]);
    expect(blocked.blockedAssetIds).toEqual([]);
    expect(blocked.reason).toBe('No sources retrieved for the channel audience.');

    // Legacy private fallback or filtered row with caller-only retrieved ids is redacted, not relabeled allowed.
    const [legacyWithIds] = sanitizeChannelAuditLogs([
      {
        ...base,
        id: 'a2',
        outcome: 'allowed',
        reason: 'Retrieved 2 asset(s) for the channel audience.',
        retrievedAssetIds: [GUIDE, PILOT],
        blockedAssetIds: [],
      },
    ]);
    expect(legacyWithIds.outcome).toBe('blocked');
    expect(legacyWithIds.prompt).toBe('[Channel request]');
    expect(legacyWithIds.retrievedAssetIds).toEqual([]);
    expect(legacyWithIds.blockedAssetIds).toEqual([]);
    expect(legacyWithIds.reason).toBe('No sources retrieved for the channel audience.');
    // Legacy row whose raw prompt happens to match '[Channel request]' (without
    // channelAudienceVerified) is still redacted and never preserved as allowed.
    const [legacyCoincidentPrompt] = sanitizeChannelAuditLogs([
      {
        ...base,
        id: 'a3',
        outcome: 'allowed',
        prompt: '[Channel request]',
        reason: 'Retrieved 1 asset(s) for the channel audience.',
        retrievedAssetIds: [GUIDE],
        blockedAssetIds: [],
      },
    ]);
    expect(legacyCoincidentPrompt.outcome).toBe('blocked');
    expect(legacyCoincidentPrompt.retrievedAssetIds).toEqual([]);
    expect(legacyCoincidentPrompt.blockedAssetIds).toEqual([]);
    expect(legacyCoincidentPrompt.channelAudienceVerified).toBe(true);
  });

  it('leaves non-channel entries untouched and preserves verified clean channel entries', () => {
    const [priv] = sanitizeChannelAuditLogs([
      { ...base, channelId: undefined, surface: 'agents-playground' },
    ]);
    expect(priv).toEqual({ ...base, channelId: undefined, surface: 'agents-playground' });

    const [cleanShared] = sanitizeChannelAuditLogs([
      {
        ...base,
        outcome: 'allowed',
        prompt: '[Channel request]',
        reason: 'Retrieved 1 asset(s) for the channel audience.',
        retrievedAssetIds: [GUIDE],
        blockedAssetIds: [],
        channelAudienceVerified: true,
      },
    ]);
    expect(cleanShared.outcome).toBe('allowed');
    expect(cleanShared.prompt).toBe('[Channel request]');
    expect(cleanShared.retrievedAssetIds).toEqual([GUIDE]);
    expect(cleanShared.blockedAssetIds).toEqual([]);
  });
});
