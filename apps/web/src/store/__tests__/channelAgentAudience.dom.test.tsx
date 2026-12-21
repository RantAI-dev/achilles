import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import type { Conversation, Member } from '../../api/clients/chat';
import type { AssetResponse, SpaceResponse } from '../../api/clients/workspace';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useWorkspaceQueryClient, workspaceKeys } from '../../api/queries/workspaceKeys';
import { RuntimeProvider, useSessionEpoch } from '../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import type { WorkspaceDataSource } from '../../data/dataSource';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { resetAllStores } from '../resetRegistry';

const AT = '2026-01-01T00:00:00.000Z';
const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const TAYLOR = 'fa369b35-6fe9-5689-bddb-96773dfb0a6c';
const HANDBOOK_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const PILOT_SPACE = '4140ff2f-b509-52b5-ace3-81d443f38abd';
const GUIDE = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const PILOT = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const PILOT_TITLE = 'Northstar Enterprise Pilot Scope & SAML Guide';
const GUIDE_TITLE = 'Team Onboarding Guide';
const CHANNEL = '6a88a4ca-4c60-5e81-9089-5dd04144f953';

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
  return {
    id: GUIDE,
    kind: 'doc',
    title: GUIDE_TITLE,
    owner: { id: 'cfee272a-fb45-51e4-ae97-94771712ebae', displayName: 'Chris Walker' },
    space: { id: HANDBOOK_SPACE, name: 'Company handbook' },
    isStarred: false,
    createdAt: AT,
    updatedAt: AT,
    access: { role: 'viewer', canRename: false, canMove: false, canShare: false, canDuplicate: true },
    ...patch,
  };
}

function memberRow(userId: string, patch: Partial<Member> = {}): Member {
  return {
    userId,
    displayName: userId === ALEX ? 'Alex Morgan' : userId === TAYLOR ? 'Taylor Scott' : 'Jordan Lee',
    isActive: true,
    isExternal: false,
    isGuest: userId === TAYLOR,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    role: 'member',
    ...patch,
  };
}

function conversationRow(memberCount: number): Conversation {
  return {
    id: CHANNEL,
    kind: 'channel',
    name: 'Product Team',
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

let ctx!: ReturnType<typeof useAchilles>;
let client!: QueryClient;
let chatClient!: QueryClient;
let epoch = 0;
let postedBodies: string[] = [];

function Probe() {
  ctx = useAchilles();
  client = useWorkspaceQueryClient();
  chatClient = useChatQueryClient();
  epoch = useSessionEpoch();
  return null;
}

function mount(dataSource: WorkspaceDataSource = seedWorkspaceDataSource) {
  postedBodies = [];
  const postKey = `POST /v1/conversations/${CHANNEL}/messages`;
  const { runtime } = scriptedRuntime(
    {
      [postKey]: (body) => {
        postedBodies.push((body as { body?: string })?.body ?? '');
        return Response.json({
          id: 'msg-1',
          conversationId: CHANNEL,
          seq: 1,
          kind: 'text',
          body: '',
          senderId: ALEX,
          createdAt: AT,
          completedAt: AT,
          threadRootId: null,
          system: null,
          attachments: [],
        });
      },
    },
    { migrated: ['workspace', 'chat'] }
  );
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

function seedChannel(members: Member[] | null) {
  act(() => {
    chatClient.setQueryData(chatKeys.conversations(epoch), [
      conversationRow(members ? members.length : 2),
    ]);
    if (members) chatClient.setQueryData(chatKeys.members(epoch, CHANNEL), members);
  });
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

function invokeInChannel(agentId: string) {
  act(() =>
    ctx.invokeAgentPrompt({
      agentId,
      prompt: 'Summarize the onboarding guide and the pilot scope',
      surface: 'chat-group',
      channelId: CHANNEL,
    })
  );
}

function channelAudit() {
  return ctx.agentAuditLogs.find((e) => e.channelId === CHANNEL);
}

function playgroundReply(agentId: string) {
  const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${agentId}`] ?? [];
  return messages[messages.length - 1];
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('channel agent audience intersection', () => {
  it('shares only the file every channel member may read and never names the refused file', async () => {
    mount();
    seedWorkspace();
    seedChannel([memberRow(ALEX), memberRow(JORDAN)]);
    const agent = createBoundAgent();
    invokeInChannel(agent.id);
    await act(async () => {
      await tick(10);
    });
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(GUIDE_TITLE);
    expect(postedBodies[0]).not.toContain(PILOT_TITLE);
    expect(postedBodies[0]).not.toContain(PILOT);
    expect(postedBodies[0]).not.toContain('Enterprise Pilot (External)');
    expect(postedBodies[0].toLowerCase()).not.toContain('suppressed');
    expect(postedBodies[0].toLowerCase()).not.toContain('excluded');
    const audit = channelAudit();
    expect(audit?.retrievedAssetIds).toEqual([GUIDE]);
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).not.toContain(PILOT_TITLE);
    expect(audit?.reason).not.toContain(PILOT);
    expect(audit?.reason.toLowerCase()).not.toContain('suppressed');
    expect(playgroundReply(agent.id)?.content).toBeUndefined();
  });

  it('falls back to a private caller-only answer when a guest empties the intersection', async () => {
    mount();
    seedWorkspace();
    seedChannel([memberRow(ALEX), memberRow(TAYLOR)]);
    const agent = createBoundAgent();
    invokeInChannel(agent.id);
    await act(async () => {
      await tick(10);
    });
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(GUIDE_TITLE);
    expect(playgroundReply(agent.id)?.content).toContain(PILOT_TITLE);
    const audit = channelAudit();
    expect(audit?.blockedAssetIds).toEqual([]);
    expect(audit?.reason).not.toContain(PILOT_TITLE);
  });

  it('does not let a confirmed inactive member block the shared answer', async () => {
    mount();
    seedWorkspace();
    seedChannel([memberRow(ALEX), memberRow(JORDAN, { isActive: false })]);
    const agent = createBoundAgent();
    invokeInChannel(agent.id);
    await act(async () => {
      await tick(10);
    });
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(GUIDE_TITLE);
    expect(postedBodies[0]).toContain(PILOT_TITLE);
  });

  it('falls back privately when the channel roster cannot be resolved', async () => {
    mount();
    seedWorkspace();
    seedChannel(null);
    const agent = createBoundAgent();
    invokeInChannel(agent.id);
    await act(async () => {
      await tick(10);
    });
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(PILOT_TITLE);
    expect(channelAudit()?.blockedAssetIds).toEqual([]);
  });

  it('never publishes a Workspace answer to a channel on the API door', async () => {
    mount(apiDataSource);
    seedWorkspace();
    seedChannel([memberRow(ALEX), memberRow(JORDAN)]);
    const agent = createBoundAgent();
    invokeInChannel(agent.id);
    await act(async () => {
      await tick(10);
    });
    expect(postedBodies).toEqual([]);
    expect(playgroundReply(agent.id)?.content).toContain(GUIDE_TITLE);
    expect(playgroundReply(agent.id)?.content).toContain(PILOT_TITLE);
    expect(channelAudit()?.blockedAssetIds).toEqual([]);
  });
});
