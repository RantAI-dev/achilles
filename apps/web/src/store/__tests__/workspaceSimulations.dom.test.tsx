import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import type { AssetResponse, SpaceResponse } from '../../api/clients/workspace';
import { useWorkspaceQueryClient, workspaceKeys } from '../../api/queries/workspaceKeys';
import { RuntimeProvider, useSessionEpoch } from '../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import { clearPersistedWorkspace } from '../../data/persistence';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { resetAssetContent, setAssetContent } from '../assetContent';
import { resetAllStores } from '../resetRegistry';

const AT = '2026-01-01T00:00:00.000Z';
const HANDBOOK_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const LEADERSHIP_SPACE = 'leadership-space';
const HANDBOOK = '7a1e0000-0000-4000-8000-000000000003';
const STRATEGY_NOTES = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const SEEDED_DOC = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
const SECRET_DRAFT = '7a1e0000-0000-4000-8000-000000000007';
const ASSUMPTIONS = '7a1e0000-0000-4000-8000-000000000004';
const Q4_BUDGET = '461c34b1-cc61-5594-941f-bcff5bc1d770';
const EXEC_SPACE = '7a1e0000-0000-4000-8000-000000000002';
const PILOT_SPACE = '4140ff2f-b509-52b5-ace3-81d443f38abd';
const EXEC_BRIEF = '74b6c39d-7e5d-5f30-a470-fd8b8fdb2448';
const NORTHSTAR = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const RELEASE_BASE = 'release-base';
const OPS_BASE = 'ops-base';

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
    id: HANDBOOK,
    kind: 'doc',
    title: 'Employee handbook',
    owner: { id: '94bcde57-5863-5a56-8dac-48bc39c90cef', displayName: 'Alex Morgan' },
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

/** A pre-flag row: no explicit AI metadata, as an older server would send. */
function legacyRow(patch: Partial<AssetResponse>): AssetResponse {
  const row = { ...assetRow(patch) } as Partial<AssetResponse>;
  delete row.aiExcluded;
  delete row.spaceScope;
  return row as AssetResponse;
}

function withFolders(folders: { id: string; name: string; department: string; itemCount: number; excluded: boolean }[]) {
  return {
    ...seedWorkspaceDataSource,
    loadInitialSnapshot: () => ({
      ...seedWorkspaceDataSource.loadInitialSnapshot(),
      aiExcludedFolders: folders,
    }),
  };
}

let ctx!: ReturnType<typeof useAchilles>;
let client!: QueryClient;
let epoch = 0;

function Probe() {
  ctx = useAchilles();
  client = useWorkspaceQueryClient();
  epoch = useSessionEpoch();
  return null;
}

function mount(dataSource: typeof seedWorkspaceDataSource = seedWorkspaceDataSource) {
  const { runtime } = scriptedRuntime({}, { migrated: ['workspace'] });
  runtime.setCapabilities(['workspace']);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['workspace']} migrated={['workspace']}>
          <AchillesProvider dataSource={dataSource}>
            <Probe />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function seedCache() {
  act(() => {
    client.setQueryData(workspaceKeys.spaces(epoch), [
      spaceRow({}),
      spaceRow({
        id: LEADERSHIP_SPACE,
        name: 'Leadership Strategy',
        visibility: 'company',
        access: { role: 'viewer', canManage: false, canCreateAssets: false },
      }),
    ]);
    client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
      pages: [
        {
          data: [
            assetRow({}),
            assetRow({
              id: STRATEGY_NOTES,
              title: 'Strategy notes',
              space: { id: LEADERSHIP_SPACE, name: 'Leadership Strategy' },
            }),
          ],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    });
  });
}

function seedExecutiveCache(briefRow: boolean, leadershipSpace: boolean) {
  act(() => {
    const spaces = [
      spaceRow({
        id: PILOT_SPACE,
        name: 'Enterprise Pilot (External)',
        visibility: 'private',
        access: { role: 'member', canManage: false, canCreateAssets: false },
      }),
    ];
    if (leadershipSpace) {
      spaces.push(
        spaceRow({
          id: EXEC_SPACE,
          name: 'Leadership',
          visibility: 'private',
          access: { role: 'manager', canManage: true, canCreateAssets: true },
        })
      );
    }
    client.setQueryData(workspaceKeys.spaces(epoch), spaces);
    // The pilot file is listed first, as it is for Jordan and Alex alike on this door.
    const rows = [
      assetRow({
        id: NORTHSTAR,
        title: 'Northstar Enterprise Pilot Scope & SAML Guide',
        space: { id: PILOT_SPACE, name: 'Enterprise Pilot (External)' },
      }),
    ];
    if (briefRow) {
      rows.push(
        assetRow({
          id: EXEC_BRIEF,
          title: 'Q4 Executive Strategy & M&A Brief',
          space: { id: EXEC_SPACE, name: 'Leadership' },
        })
      );
    }
    client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
      pages: [{ data: rows, nextCursor: null }],
      pageParams: [null],
    });
  });
}

function seedBases(rows: AssetResponse[]) {
  act(() => {
    client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
      pages: [{ data: rows, nextCursor: null }],
      pageParams: [null],
    });
  });
}

function lastAssistant() {
  const messages = ctx.copilotMessages;
  return messages[messages.length - 1];
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('Copilot over cached server rows', () => {
  it('cites a seeded file the server listed for this person', () => {
    mount();
    seedCache();
    act(() => {
      client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
        pages: [
          {
            data: [assetRow({ id: SEEDED_DOC, title: 'Team Onboarding Guide' })],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
    });
    act(() => ctx.sendCopilotPrompt('Summarize Team Onboarding Guide'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Team Onboarding Guide');
    expect(reply.citations?.map((c) => c.entityId)).toContain(SEEDED_DOC);
  });

  it('cites a listed file with no content entry when the server row explicitly allows it', () => {
    mount();
    seedCache();
    act(() => ctx.sendCopilotPrompt('Summarize Employee handbook'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Employee handbook');
    expect(reply.content).not.toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId)).toContain(HANDBOOK);
  });

  it('does not cite a listed file whose row carries no explicit AI metadata', () => {
    mount();
    seedCache();
    seedBases([legacyRow({})]);
    act(() => ctx.sendCopilotPrompt('Summarize Employee handbook'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HANDBOOK);
  });

  it('still refuses that file after a runtime content entry is written for it', () => {
    mount();
    seedCache();
    seedBases([legacyRow({})]);
    act(() => ctx.sendCopilotPrompt('Summarize Employee handbook'));
    expect(lastAssistant().content).toContain('Access Restricted');
    try {
      // The link-to-project writer creates exactly this entry, with no AI-exclusion flag.
      act(() => setAssetContent(HANDBOOK, { projectIds: [] }));
      act(() => ctx.sendCopilotPrompt('Summarize Employee handbook'));
      const reply = lastAssistant();
      expect(reply.content).toContain('Access Restricted');
      expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HANDBOOK);
    } finally {
      resetAssetContent();
    }
  });

  it('does not cite a file whose read was refused on refetch', async () => {
    mount();
    seedCache();
    // The handbook now arrives only through its detail query, which then fails on refetch:
    // the stale cached row must stop feeding Copilot.
    act(() => {
      client.removeQueries({ queryKey: workspaceKeys.assetList(epoch, { view: 'my_drive' }) });
      client.setQueryData(workspaceKeys.asset(epoch, HANDBOOK), assetRow({}));
    });
    await act(async () => {
      await expect(
        client.fetchQuery({
          queryKey: workspaceKeys.asset(epoch, HANDBOOK),
          queryFn: async () => {
            throw new Error('gone');
          },
        })
      ).rejects.toThrow('gone');
    });
    act(() => ctx.sendCopilotPrompt('Summarize Employee handbook'));
    const reply = lastAssistant();
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HANDBOOK);
  });

  it('never cites a file the server did not list', () => {
    mount();
    seedCache();
    act(() => ctx.sendCopilotPrompt('Summarize 2027 strategy draft'));
    const reply = lastAssistant();
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(SECRET_DRAFT);
    expect(reply.content).not.toContain(SECRET_DRAFT);
  });

  it('does not treat a company-visible Space as secret because of its name', () => {
    mount();
    seedCache();
    act(() => ctx.sendCopilotPrompt('Summarize Strategy notes'));
    const reply = lastAssistant();
    expect(reply.content).not.toContain('Access Restricted');
    // A company-visible file is answered as an ordinary file, never as a secret one.
    expect(reply.content).not.toContain('Shared only with');
    expect(reply.citations?.map((c) => c.entityId)).toContain(STRATEGY_NOTES);
  });

  it('refuses an executive question when no private file is listed', () => {
    mount();
    seedCache();
    act(() =>
      ctx.sendCopilotPrompt('Show me the executive board packet and M&A confidential brief')
    );
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HANDBOOK);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(STRATEGY_NOTES);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(SECRET_DRAFT);
  });

  it('refuses the executive question for Jordan, who is not in Leadership', () => {
    mount();
    act(() => ctx.switchCurrentUser(JORDAN));
    expect(ctx.currentUser.id).toBe(JORDAN);
    // Jordan's server list holds the pilot file but no executive brief.
    seedExecutiveCache(false, false);
    act(() =>
      ctx.sendCopilotPrompt('Show me the executive board packet and M&A confidential brief')
    );
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.content).not.toContain('Northstar Enterprise Pilot Scope & SAML Guide');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(NORTHSTAR);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(EXEC_BRIEF);
  });

  it('answers the executive question from the executive brief for Alex', () => {
    mount();
    expect(ctx.currentUser.name).toBe('Alex Morgan');
    seedExecutiveCache(true, true);
    act(() =>
      ctx.sendCopilotPrompt('Show me the executive board packet and M&A confidential brief')
    );
    const reply = lastAssistant();
    expect(reply.content).toContain('Q4 Executive Strategy & M&A Brief');
    expect(reply.content).not.toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId)).toContain(EXEC_BRIEF);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(NORTHSTAR);
  });

  it('refuses when the executive brief is listed without its Leadership Space', () => {
    mount();
    seedExecutiveCache(true, false);
    act(() =>
      ctx.sendCopilotPrompt('Show me the executive board packet and M&A confidential brief')
    );
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(EXEC_BRIEF);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(NORTHSTAR);
  });

  it('answers a budget question from the budget-template sheet, not the first budget title', () => {
    mount();
    seedCache();
    act(() => {
      client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
        pages: [
          {
            data: [
              assetRow({ id: ASSUMPTIONS, kind: 'sheet', title: '2026 budget assumptions' }),
              assetRow({ id: Q4_BUDGET, kind: 'sheet', title: 'Q4 Marketing Budget' }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
    });
    act(() => ctx.sendCopilotPrompt('What is our budget status?'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Q4 Marketing Budget');
    expect(reply.citations?.map((c) => c.entityId)).toContain(Q4_BUDGET);
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(ASSUMPTIONS);
  });
});

describe('agent knowledge scope over cached server rows', () => {
  it('keeps only server-listed Spaces and files, leaving unlisted ids out silently', () => {
    mount();
    seedCache();
    act(() => {
      client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
        pages: [
          {
            data: [assetRow({ id: SEEDED_DOC, title: 'Team Onboarding Guide' })],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
    });
    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'Scoped Helper',
        visibility: 'personal',
        instructions: 'Answer from bound sources only.',
        knowledgeSpaceIds: [HANDBOOK_SPACE, 'unlisted-space'],
        knowledgeAssetIds: [SEEDED_DOC, 'unlisted-asset'],
      });
    });
    expect(created?.knowledgeSpaceIds).toEqual([HANDBOOK_SPACE]);
    expect(created?.knowledgeAssetIds).toEqual([SEEDED_DOC]);

    act(() =>
      ctx.invokeAgentPrompt({
        agentId: created!.id,
        prompt: 'Summarize the guide',
        surface: 'agents-playground',
      })
    );
    const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${created!.id}`] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.content).toContain('Team Onboarding Guide');
    expect(reply.citations?.map((c) => c.entityId)).toContain(SEEDED_DOC);
  });

  it('reports a listed file with no explicit AI metadata as excluded', () => {
    mount();
    seedCache();
    seedBases([legacyRow({})]);
    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'Bound Helper',
        visibility: 'organization',
        instructions: 'Answer from bound sources only.',
        knowledgeSpaceIds: [HANDBOOK_SPACE],
        knowledgeAssetIds: [HANDBOOK],
        allowedTools: ['search_workspace'],
      });
    });
    expect(created?.knowledgeAssetIds).toEqual([HANDBOOK]);

    act(() =>
      ctx.invokeAgentPrompt({
        agentId: created!.id,
        prompt: 'Summarize the handbook',
        surface: 'agents-playground',
      })
    );
    const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${created!.id}`] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.content).toContain('Employee handbook');
    expect(reply.content).toContain('Excluded: confidential file');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HANDBOOK);
  });

  it('does not probe a budget sheet outside scope for a company-Space-only agent', () => {
    mount();
    act(() => {
      client.setQueryData(workspaceKeys.spaces(epoch), [
        spaceRow({}),
        spaceRow({
          id: 'finance-space',
          name: 'Finance & Ops',
          visibility: 'team',
          access: { role: 'viewer', canManage: false, canCreateAssets: false },
        }),
      ]);
      client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
        pages: [
          {
            data: [
              assetRow({
                id: Q4_BUDGET,
                kind: 'sheet',
                title: 'Q4 Marketing Budget',
                space: { id: 'finance-space', name: 'Finance & Ops' },
              }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
    });
    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'Finance Helper',
        visibility: 'organization',
        instructions: 'Answer from bound sources only.',
        knowledgeSpaceIds: [HANDBOOK_SPACE],
        allowedTools: ['search_workspace'],
      });
    });
    expect(created?.knowledgeSpaceIds).toEqual([HANDBOOK_SPACE]);

    act(() =>
      ctx.invokeAgentPrompt({
        agentId: created!.id,
        prompt: 'What is our budget status?',
        surface: 'agents-playground',
      })
    );
    const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${created!.id}`] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.content).not.toContain('Outside agent knowledge scope');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(Q4_BUDGET);
  });

  it('keeps existing bindings on update while Spaces are unavailable', () => {
    mount();
    seedCache();
    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'Bound Helper',
        visibility: 'personal',
        instructions: 'Answer from bound sources only.',
        knowledgeSpaceIds: [HANDBOOK_SPACE],
        knowledgeAssetIds: [HANDBOOK],
      });
    });
    expect(created?.knowledgeSpaceIds).toEqual([HANDBOOK_SPACE]);

    // Spaces gone from the cache (loading, failed, or no workspace capability): a save that
    // re-sends the same bindings plus new unlisted ids keeps the old ones, drops only the new.
    act(() => client.removeQueries({ queryKey: workspaceKeys.all(epoch) }));
    let saved = false;
    act(() => {
      saved = ctx.updateAgent(created!.id, {
        name: 'Bound Helper Renamed',
        knowledgeSpaceIds: [HANDBOOK_SPACE, 'brand-new-space'],
        knowledgeAssetIds: [HANDBOOK, 'brand-new-asset'],
      });
    });
    expect(saved).toBe(true);
    const updated = ctx.agents.find((a) => a.id === created!.id);
    expect(updated?.knowledgeSpaceIds).toEqual([HANDBOOK_SPACE]);
    expect(updated?.knowledgeAssetIds).toEqual([HANDBOOK]);
  });
});

describe('agent refusal of a per-file AI-excluded file', () => {
  const HR_FILE = '8c8ec940-719b-5212-a287-45babe110307';

  it('refuses the HR file by its per-file exclusion, with folder rules off', () => {
    clearPersistedWorkspace();
    const noFolderRules = {
      ...seedWorkspaceDataSource,
      loadInitialSnapshot: () => ({
        ...seedWorkspaceDataSource.loadInitialSnapshot(),
        aiExcludedFolders: [],
      }),
    };
    mount(noFolderRules);
    act(() => {
      client.setQueryData(workspaceKeys.spaces(epoch), [
        spaceRow({
          id: LEADERSHIP_SPACE,
          name: 'Leadership',
          visibility: 'private',
          access: { role: 'manager', canManage: true, canCreateAssets: true },
        }),
      ]);
      client.setQueryData(workspaceKeys.assetList(epoch, { view: 'my_drive' }), {
        pages: [
          {
            data: [
              assetRow({
                id: HR_FILE,
                title: 'HR Compensation Guidelines',
                space: { id: LEADERSHIP_SPACE, name: 'Leadership' },
              }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
    });

    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'People Helper',
        visibility: 'organization',
        instructions: 'Answer from bound sources only.',
        knowledgeSpaceIds: [LEADERSHIP_SPACE],
        allowedTools: ['search_workspace'],
      });
    });
    expect(created?.knowledgeSpaceIds).toEqual([LEADERSHIP_SPACE]);

    act(() =>
      ctx.invokeAgentPrompt({
        agentId: created!.id,
        prompt: 'What are the compensation bands?',
        surface: 'agents-playground',
      })
    );
    const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${created!.id}`] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.content).toContain('HR Compensation Guidelines');
    expect(reply.content).toContain('Excluded: confidential file');
    expect(reply.content).not.toContain('AI Governance');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain(HR_FILE);
  });
});

describe('approval archive Base from cached server rows', () => {
  const baseRow = (id: string, title: string) =>
    assetRow({ id, kind: 'base', title, space: { id: HANDBOOK_SPACE, name: 'Company handbook' } });

  it('prefers a roadmap/ops/approval Base over an earlier plain Base', () => {
    mount();
    seedCache();
    seedBases([baseRow(RELEASE_BASE, 'Release tracker'), baseRow(OPS_BASE, 'Ops tracker')]);
    let created: ReturnType<typeof ctx.createApprovalRequest>;
    act(() => {
      created = ctx.createApprovalRequest({
        title: 'Gear purchase',
        category: 'Expense',
        summary: 'Monitors for new joiners',
      });
    });
    expect(created?.archiveBaseId).toBe(OPS_BASE);
  });

  it('falls back to the first listed Base, and to none when no Base is listed', () => {
    mount();
    seedCache();
    seedBases([baseRow(RELEASE_BASE, 'Release tracker')]);
    let created: ReturnType<typeof ctx.createApprovalRequest>;
    act(() => {
      created = ctx.createApprovalRequest({
        title: 'Gear purchase',
        category: 'Expense',
        summary: 'Monitors for new joiners',
      });
    });
    expect(created?.archiveBaseId).toBe(RELEASE_BASE);

    seedBases([]);
    act(() => {
      created = ctx.createApprovalRequest({
        title: 'Second gear purchase',
        category: 'Expense',
        summary: 'Keyboards for new joiners',
      });
    });
    expect(created?.archiveBaseId).toBeUndefined();
  });
});

describe('explicit AI metadata over cached server rows', () => {
  const RULE = [
    { id: 'f-legal', name: 'Legal & Contracts', department: 'Legal', itemCount: 1, excluded: true },
  ];

  it('cites a direct grant into a hidden Space when no folder rule is active', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({ id: 'grant-notes', title: 'Grant notes', space: null, spaceScope: 'hidden_space' }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Grant notes'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Grant notes');
    expect(reply.content).not.toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId)).toContain('grant-notes');
  });

  it('refuses that hidden-Space grant while any folder rule is active', () => {
    mount(withFolders(RULE));
    seedBases([
      assetRow({ id: 'grant-notes', title: 'Grant notes', space: null, spaceScope: 'hidden_space' }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Grant notes'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain('grant-notes');
  });

  it('never mistakes an own file in a Space left behind for My Drive', () => {
    mount(withFolders(RULE));
    seedBases([
      assetRow({ id: 'left-notes', title: 'Left behind notes', space: null, spaceScope: 'hidden_space' }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Left behind notes'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain('left-notes');
  });

  it('cites a proven My Drive file even while an unrelated folder rule is active', () => {
    mount(withFolders(RULE));
    seedBases([
      assetRow({ id: 'my-notes', title: 'Personal notes', space: null, spaceScope: 'my_drive' }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Personal notes'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Personal notes');
    expect(reply.content).not.toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId)).toContain('my-notes');
  });

  it('refuses a per-file AI-excluded server file even with no folder rules', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({ id: 'excluded-file', title: 'Secret draft', aiExcluded: true }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Secret draft'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Access Restricted');
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain('excluded-file');
  });

  it('never claims live KPI charts for an unseeded server deck', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({ id: 'server-deck', kind: 'slide', title: 'Launch deck', space: null, spaceScope: 'my_drive' }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Launch deck'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Launch deck');
    expect(reply.content).not.toContain('live KPI charts');
    expect(reply.citations?.map((c) => c.entityId)).toContain('server-deck');
  });

  it('reports the server-carried owner name for an owner outside the local directory', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({
        id: 'outside-owned',
        title: 'Outside notes',
        owner: { id: 'unknown-owner-id', displayName: 'Custom Person' },
        space: null,
        spaceScope: 'my_drive',
      }),
    ]);
    act(() => ctx.sendCopilotPrompt('Summarize Outside notes'));
    const reply = lastAssistant();
    expect(reply.content).toContain('Custom Person');
    expect(reply.content).not.toContain('Alex Morgan');
    expect(reply.citations?.map((c) => c.entityId)).toContain('outside-owned');
  });

  it('keeps an owned hidden-Space file out of an unbound personal agent My Drive scope', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({ id: 'own-hidden', title: 'Own hidden notes', space: null, spaceScope: 'hidden_space' }),
    ]);
    let created: ReturnType<typeof ctx.createAgent>;
    act(() => {
      created = ctx.createAgent({
        name: 'Personal Helper',
        visibility: 'personal',
        instructions: 'Answer from my files only.',
      });
    });
    act(() =>
      ctx.invokeAgentPrompt({
        agentId: created!.id,
        prompt: 'Summarize Own hidden notes',
        surface: 'agents-playground',
      })
    );
    const messages = ctx.agentPlaygroundMessages[`${ctx.currentUser.id}:${created!.id}`] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.citations?.map((c) => c.entityId) ?? []).not.toContain('own-hidden');
  });

  it('answers a budget question about an unseeded server sheet from metadata only', () => {
    mount(withFolders([]));
    seedBases([
      assetRow({
        id: 'budget-2027',
        kind: 'sheet',
        title: '2027 Budget Draft',
        space: null,
        spaceScope: 'my_drive',
      }),
    ]);
    act(() => ctx.sendCopilotPrompt('What is our budget status?'));
    const reply = lastAssistant();
    expect(reply.content).toContain('2027 Budget Draft');
    expect(reply.content).toContain('Alex Morgan');
    expect(reply.content).not.toContain('$24,500');
    expect(reply.content).not.toContain('=(B7-C7)/B7');
    expect(reply.citations?.map((c) => c.entityId)).toContain('budget-2027');
  });
});
