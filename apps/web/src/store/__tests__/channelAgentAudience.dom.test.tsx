import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import type { Conversation, Member } from '../../api/clients/chat';
import type { AssetResponse, SpaceResponse } from '../../api/clients/workspace';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { demoRuntime } from '../../api/demoRuntime';
import { useWorkspaceQueryClient, workspaceKeys } from '../../api/queries/workspaceKeys';
import { RuntimeProvider, useSessionEpoch } from '../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import { clearPersistedWorkspace } from '../../data/persistence';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import type { WorkspaceDataSource } from '../../data/dataSource';
import type { AgentAuditEntry } from '../../types/achilles';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { resetAllStores } from '../resetRegistry';

const AT = '2026-01-01T00:00:00.000Z';
const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const MAYA = '784de967-6af3-5f40-9bb5-287dd2f528e8';
const TAYLOR = 'fa369b35-6fe9-5689-bddb-96773dfb0a6c';
const HANDBOOK_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const PILOT_SPACE = '4140ff2f-b509-52b5-ace3-81d443f38abd';
const GUIDE = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const PILOT = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const PILOT_TITLE = 'Northstar Enterprise Pilot Scope & SAML Guide';
const GUIDE_TITLE = 'Team Onboarding Guide';
const UNKNOWN_CHANNEL = '00000000-0000-4000-8000-000000000099';

const apiDataSource: WorkspaceDataSource = {
  ...seedWorkspaceDataSource,
  id: 'channel-audience-api',
  mode: 'api',
};

function spaceRow(patch: Partial<SpaceResponse>): SpaceResponse {
  return {
    id: HANDBOOK_SPACE,
    name: 'Company handbook',
    description: '',
    visibility: 'company',
    defaultAccess: 'view',
    teamId: null,
    icon: 'book',
    createdAt: AT,
    updatedAt: AT,
    access: { role: 'viewer', canManage: false, canCreateAssets: false },
    ...patch,
  };
}

function assetRow(patch: Partial<AssetResponse>): AssetResponse {
  const row: AssetResponse = {
    id: GUIDE,
    kind: 'doc',
    title: GUIDE_TITLE,
    owner: { id: 'cfee272a-fb45-51e4-ae97-94771712ebae', displayName: 'Chris Walker' },
    space: { id: HANDBOOK_SPACE, name: 'Company handbook' },
    aiExcluded: false,
    spaceScope: 'visible_space',
    isStarred: false,
    createdAt: AT,
    updatedAt: AT,
    access: { role: 'viewer', canRename: false, canMove: false, canShare: false, canDuplicate: true },
    ...patch,
  };
  if (patch.spaceScope === undefined) {
    row.spaceScope = row.space ? 'visible_space' : 'hidden_space';
  }
  return row;
}

let ctx!: ReturnType<typeof useAchilles>;
let client!: QueryClient;
let chatClient!: QueryClient;
let epoch = 0;
let postedBodies: string[] = [];
let channelCounter = 0;

function Probe() {
  ctx = useAchilles();
  client = useWorkspaceQueryClient();
  chatClient = useChatQueryClient();
  epoch = useSessionEpoch();
  return null;
}

function mount(
  dataSource: WorkspaceDataSource = seedWorkspaceDataSource,
  postChannelId?: string,
  failPost = false
) {
  postedBodies = [];
  const routes: Record<string, (body: unknown) => Response> = {};
  if (postChannelId) {
    routes[`POST /v1/conversations/${postChannelId}/messages`] = (body) => {
      if (failPost) return new Response(JSON.stringify({ error: { code: 'internal_error', message: 'fail' } }), { status: 503 });
      postedBodies.push((body as { body?: string })?.body ?? '');
      return Response.json({});
    };
  }
  const { runtime } = scriptedRuntime(routes, { migrated: ['workspace', 'chat'] });
  runtime.setCapabilities(['workspace', 'chat']);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['workspace', 'chat']} migrated={['workspace', 'chat']}>
          <AchillesProvider dataSource={dataSource}>
            <Probe />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function seedWorkspace() {
  act(() => {
    client.setQueryData(workspaceKeys.spaces(epoch), [
      spaceRow({}),
      spaceRow({
        id: PILOT_SPACE,
        name: 'Enterprise Pilot (External)',
        visibility: 'private',
        access: { role: 'member', canManage: false, canCreateAssets: false },
      }),
    ]);
    client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
      pages: [
        {
          data: [
            assetRow({}),
            assetRow({
              id: PILOT,
              title: PILOT_TITLE,
              owner: { id: ALEX, displayName: 'Alex Morgan' },
              space: { id: PILOT_SPACE, name: 'Enterprise Pilot (External)' },
            }),
          ],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    });
  });
}

/** Creates the channel in the LIVE demo store (the door the fix must read). */
async function createLiveChannel(otherMemberIds: string[]): Promise<string> {
  if (!demoRuntime) throw new Error('demoRuntime missing in test build');
  channelCounter += 1;
  demoRuntime.fetch.setActingUser(ALEX);
  const res = await demoRuntime.fetch('/v1/conversations', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': `audience-test-${channelCounter}`,
    },
    body: JSON.stringify({
      kind: 'channel',
      name: `Audience test ${channelCounter}`,
      memberIds: otherMemberIds,
    }),
  });
  expect(res.status).toBe(201);
  const conv = (await res.json()) as { id: string };
  return conv.id;
}

function memberRow(userId: string): Member {
  return {
    userId,
    displayName: userId,
    isActive: true,
    isExternal: false,
    isGuest: false,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    role: 'member',
  };
}

function conversationRow(id: string, memberCount: number): Conversation {
  return {
    id,
    kind: 'channel',
    name: 'Stale cache',
    description: '',
    peer: null,
    hasExternalGuests: false,
    isExternal: false,
    createdBy: ALEX,
    memberCount,
    lastSeq: 0,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    unreadCount: 0,
    lastMessageAt: null,
    lastMessage: null,
    archivedAt: null,
    archivedBy: null,
    historyVisibleToNewMembers: true,
    activeCall: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

function createBoundAgent() {
  let created: ReturnType<typeof ctx.createAgent>;
  act(() => {
    created = ctx.createAgent({
      name: 'Channel Helper',
      visibility: 'organization',
      instructions: 'Answer from bound sources only.',
      knowledgeSpaceIds: [HANDBOOK_SPACE, PILOT_SPACE],
      knowledgeAssetIds: [GUIDE, PILOT],
      allowedTools: ['search_workspace'],
    });
  });
  expect(created?.knowledgeSpaceIds).toEqual([HANDBOOK_SPACE, PILOT_SPACE]);
  return created!;
}

function invokeInChannel(agentId: string, channelId: string) {
  act(() =>
    ctx.invokeAgentPrompt({
      agentId,
      prompt: 'Summarize the onboarding guide and the pilot scope',
      surface: 'chat-group',
      channelId,
    })
  );
}

function channelAudit(channelId: string) {
  return ctx.agentAuditLogs.find((e) => e.channelId === channelId);
}

function playgroundReply(agentId: string) {
  const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${agentId}`] ?? [];
  return messages[messages.length - 1];
}

async function flushPosts() {
  await act(async () => {
    await tick(20);
  });
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  demoRuntime?.fetch.reset();
  await tick(10);
});

describe('channel agent audience over the live demo store', () => {
  it('shares a private-Space file when every live member has live access', async () => {
    const channelId = await createLiveChannel([JORDAN]);
    mount(seedWorkspaceDataSource, channelId);
    seedWorkspace();
    const agent = createBoundAgent();
    invokeInChannel(agent.id, channelId);
    await flushPosts();
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(GUIDE_TITLE);
    expect(postedBodies[0]).toContain(PILOT_TITLE);
    expect(playgroundReply(agent.id)?.content).toBeUndefined();
    const audit = channelAudit(channelId);
    expect(audit?.outcome).toBe('allowed');
    expect(audit?.retrievedAssetIds).toEqual([GUIDE, PILOT]);
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).toBe('Retrieved 2 asset(s) for the channel audience.');
    expect(audit?.prompt).toBe('[Channel request]');
  });

  it('a stale React Query roster cannot widen the live audience', async () => {
    const channelId = await createLiveChannel([MAYA]);
    mount(seedWorkspaceDataSource, channelId);
    seedWorkspace();
    // Stale cache claims Alex is alone in the channel.
    act(() => {
      chatClient.setQueryData(chatKeys.conversations(epoch), [conversationRow(channelId, 1)]);
      chatClient.setQueryData(chatKeys.members(epoch, channelId), [memberRow(ALEX)]);
    });
    const agent = createBoundAgent();
    invokeInChannel(agent.id, channelId);
    await flushPosts();
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(GUIDE_TITLE);
    expect(postedBodies[0]).not.toContain(PILOT_TITLE);
    expect(postedBodies[0]).not.toContain(PILOT);
    const audit = channelAudit(channelId);
    expect(audit?.retrievedAssetIds).toEqual([GUIDE]);
    expect(audit?.reason).toBe('Retrieved 1 asset(s) for the channel audience.');
    expect(audit?.prompt).toBe('[Channel request]');
  });

  it("a guest member's live direct grant counts, and the company file does not", async () => {
    const channelId = await createLiveChannel([TAYLOR]);
    mount(seedWorkspaceDataSource, channelId);
    seedWorkspace();
    const agent = createBoundAgent();
    invokeInChannel(agent.id, channelId);
    await flushPosts();
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(PILOT_TITLE);
    expect(postedBodies[0]).not.toContain(GUIDE_TITLE);
    const audit = channelAudit(channelId);
    expect(audit?.outcome).toBe('allowed');
    expect(audit?.retrievedAssetIds).toEqual([PILOT]);
    expect(playgroundReply(agent.id)?.content).toBeUndefined();
  });

  it('private fallback records a blocked, redacted audit row with no retrieved ids or prompt', async () => {
    mount(seedWorkspaceDataSource, UNKNOWN_CHANNEL);
    seedWorkspace();
    const agent = createBoundAgent();
    invokeInChannel(agent.id, UNKNOWN_CHANNEL);
    await flushPosts();
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(GUIDE_TITLE);
    expect(playgroundReply(agent.id)?.content).toContain(PILOT_TITLE);
    const audit = channelAudit(UNKNOWN_CHANNEL);
    expect(audit?.outcome).toBe('blocked');
    expect(audit?.retrievedAssetIds).toEqual([]);
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).toBe('Answered privately to caller.');
    expect(audit?.prompt).toBe('[Channel request answered privately]');
  });

  it('never publishes to a channel on the API door and redacts the audit row', async () => {
    const channelId = await createLiveChannel([JORDAN]);
    mount(apiDataSource, channelId);
    seedWorkspace();
    const agent = createBoundAgent();
    invokeInChannel(agent.id, channelId);
    await flushPosts();
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(GUIDE_TITLE);
    expect(playgroundReply(agent.id)?.content).toContain(PILOT_TITLE);
    // The private reply retrieved both files (valid explicit AI metadata), not an exclusion list.
    expect(playgroundReply(agent.id)?.content).not.toContain('Excluded');
    const audit = channelAudit(channelId);
    expect(audit?.outcome).toBe('blocked');
    expect(audit?.retrievedAssetIds).toEqual([]);
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).toBe('Answered privately to caller.');
    expect(audit?.prompt).toBe('[Channel request answered privately]');
  });

  it('sanitizes persisted channel audit entries on hydration', async () => {
    clearPersistedWorkspace();
    const dirtyChannel: AgentAuditEntry = {
      id: 'aaud-dirty',
      agentId: 'agent-1',
      agentName: 'Bug & Sprint Triage',
      invokedByUserId: JORDAN,
      surface: 'chat-group',
      channelId: '6a88a4ca-4c60-5e81-9089-5dd04144f953',
      prompt: '@sprint-triage Which blockers?',
      outcome: 'filtered',
      reason: `Suppressed 1 doc (${PILOT_TITLE}) via confidential blocked intersection.`,
      retrievedAssetIds: [],
      blockedAssetIds: [PILOT],
      timestamp: '09:38:44',
    };
    const privateEntry: AgentAuditEntry = {
      ...dirtyChannel,
      id: 'aaud-private',
      surface: 'agents-playground',
      channelId: undefined,
      outcome: 'filtered',
      reason: 'HR doc blocked by confidentiality guardrail.',
      retrievedAssetIds: [GUIDE],
      blockedAssetIds: [PILOT],
    };
    const dirtySource: WorkspaceDataSource = {
      ...seedWorkspaceDataSource,
      id: 'channel-audience-hydration',
      loadInitialSnapshot: () => ({
        ...seedWorkspaceDataSource.loadInitialSnapshot(),
        agentAuditLogs: [dirtyChannel, privateEntry],
      }),
    };
    mount(dirtySource);
    await flushPosts();
    const channel = ctx.agentAuditLogs.find((e) => e.id === 'aaud-dirty');
    expect(channel?.blockedAssetIds).toEqual([]);
    expect(channel?.retrievedAssetIds).toEqual([]);
    expect(channel?.outcome).toBe('blocked');
    expect(channel?.prompt).toBe('[Channel request]');
    expect(channel?.reason).not.toContain(PILOT_TITLE);
    expect(channel?.reason.toLowerCase()).not.toContain('suppressed');
    expect(channel?.reason.toLowerCase()).not.toContain('confidential');
    const priv = ctx.agentAuditLogs.find((e) => e.id === 'aaud-private');
    expect(priv?.outcome).toBe('filtered');
    expect(priv?.blockedAssetIds).toEqual([PILOT]);
  });

  it('records a private-fallback blocked audit when channel sendMessage fails', async () => {
    const channelId = await createLiveChannel([JORDAN]);
    mount(seedWorkspaceDataSource, channelId, true);
    seedWorkspace();
    const agent = createBoundAgent();
    invokeInChannel(agent.id, channelId);
    await flushPosts();
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(GUIDE_TITLE);
    const audit = channelAudit(channelId);
    expect(audit?.outcome).toBe('blocked');
    expect(audit?.retrievedAssetIds).toEqual([]);
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).toBe('Answered privately to caller.');
    expect(audit?.prompt).toBe('[Channel request answered privately]');
  });
});
