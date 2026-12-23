import { describe, expect, it } from 'bun:test';
import type { WorkProduct, WorkProject } from '../../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../../api/clients/teams';
import type { SummaryWithFacets } from '../rowModel';
import { buildQueryData, rowsToItems } from '../rowModel';
import type { PersonOption } from '../people';

const PROJECT = '11111111-1111-7111-8111-111111111111';
const PRODUCT = '22222222-2222-7222-8222-222222222222';
const FEATURE = '33333333-3333-7333-8333-333333333333';
const SPRINT = '44444444-4444-7444-8444-444444444444';
const TEAM = '55555555-5555-7555-8555-555555555555';
const USER = '66666666-6666-7666-8666-666666666666';

const projects = [
  { id: PROJECT, key: 'Q4L', name: 'Q4 Launch' },
] as WorkProject[];
const products = [
  { id: PRODUCT, name: 'Achilles' },
] as WorkProduct[];
const teams = [
  { id: TEAM, name: 'Engineering' },
] as TeamResponse[];
const people: PersonOption[] = [
  { id: USER, name: 'Alex Owner', email: 'alex@test', orgRole: 'owner', jobTitle: '', teamIds: [] },
];

function item(overrides: Partial<SummaryWithFacets>): SummaryWithFacets {
  return {
    id: 'item-1',
    key: 'WRK-1',
    title: 'Review onboarding',
    typeKey: 'Bug',
    category: 'backlog',
    priority: 'HIGH',
    projectId: PROJECT,
    teamId: TEAM,
    parentId: null,
    assigneeId: USER,
    reporterId: USER,
    startOn: '2026-12-01',
    dueOn: '2026-12-05',
    publishOn: null,
    publishedAt: null,
    labels: ['launch', 'copy'],
    isArchived: false,
    isBlocked: true,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    facets: null,
    ...overrides,
  };
}

describe('Work query row model', () => {
  it('normalizes authorized rows, facet labels, custom fields and option choices', () => {
    const withFacets = item({
      facets: {
        products: [{ value: PRODUCT, label: 'Achilles' }],
        features: [{ value: FEATURE, label: 'Onboarding flow' }],
        sprints: [{ value: SPRINT, label: 'Sprint 4' }],
        sources: ['mail', 'meeting'],
        description: 'Check the onboarding flow.',
        fields: {
          points: '5',
          Severity: {
            value: 'Major',
            kind: 'choice',
            options: [
              { value: 'Major', label: 'Major' },
              { value: 'Minor', label: 'Minor' },
            ],
          },
          Customer: 'Northstar',
        },
      },
    });
    const data = buildQueryData([withFacets], { projects, products, teams, people }, USER, '2026-12-22');
    expect(data.rows).toHaveLength(1);
    const row = data.rows[0]!;
    expect(row.values).toMatchObject({
      project: PROJECT,
      product: [PRODUCT],
      feature: [FEATURE],
      sprint: [SPRINT],
      team: TEAM,
      assignee: USER,
      reporter: USER,
      status: 'todo',
      priority: 'high',
      type: 'bug',
      blocked: 'true',
      points: 5,
      description: 'Check the onboarding flow.',
      source: ['mail', 'meeting'],
      'cf[Severity]': 'Major',
      'cf[Customer]': 'Northstar',
    });
    expect(String(row.values.text)).toContain('onboarding');
    expect(String(row.values.text)).toContain('WRK-1');
    expect(data.context.userId).toBe(USER);
    expect(data.context.today).toBe('2026-12-22');
    expect(data.context.options.project).toContainEqual({ value: PROJECT, label: 'Q4 Launch' });
    expect(data.context.options.product).toContainEqual({ value: PRODUCT, label: 'Achilles' });
    expect(data.context.options.feature).toContainEqual({ value: FEATURE, label: 'Onboarding flow' });
    expect(data.context.options.sprint).toContainEqual({ value: SPRINT, label: 'Sprint 4' });
    expect(data.context.options.assignee).toContainEqual({ value: USER, label: 'Alex Owner' });
    expect(data.context.options.type).toContainEqual({ value: 'bug', label: 'Bug' });
    expect(data.context.options.status?.map((choice) => choice.value)).toEqual([
      'todo', 'in_progress', 'in_review', 'done', 'declined',
    ]);
    expect(data.context.options.blocked).toEqual([
      { value: 'true', label: 'Blocked' },
      { value: 'false', label: 'Ready' },
    ]);
    expect(data.context.options['cf[Severity]' as keyof typeof data.context.options]).toEqual([
      { value: 'Major', label: 'Major' },
      { value: 'Minor', label: 'Minor' },
    ]);
    expect(data.context.custom).toContainEqual({
      field: 'cf[Severity]',
      label: 'Severity',
      kind: 'choice',
    });
    expect(data.context.custom).toContainEqual({
      field: 'cf[Customer]',
      label: 'Customer',
      kind: 'text',
    });
  });

  it('maps only normalized query stages and keeps empty facets safe', () => {
    const rows = [
      item({ id: 'a', category: 'in_progress', isBlocked: false, facets: null }),
      item({ id: 'b', category: 'in_review', facets: null }),
      item({ id: 'c', category: 'done', facets: null }),
      item({ id: 'd', category: 'declined', facets: null }),
      item({ id: 'e', category: 'triage', facets: null }),
    ];
    const data = buildQueryData(rows, { projects, products, teams, people }, USER, '2026-12-22');
    expect(data.rows.map((row) => row.values.status)).toEqual([
      'in_progress', 'in_review', 'done', 'declined', 'todo',
    ]);
    expect(data.rows[0]!.values.blocked).toBe('false');
    expect(data.rows[0]!.values.points).toBeNull();
    expect(data.rows[0]!.values.description).toBeNull();
    expect(data.rows[0]!.values.text).toBeNull();
    expect(data.rows[0]!.values.product).toEqual([]);
  });

  it('restores grouped rows by id once and in the query order', () => {
    const items = [item({ id: 'a', key: 'WRK-1' }), item({ id: 'b', key: 'WRK-2' })];
    const map = new Map(items.map((entry) => [entry.id, entry]));
    expect(rowsToItems([
      { id: 'b', values: {} },
      { id: 'b', values: {} },
      { id: 'missing', values: {} },
      { id: 'a', values: {} },
    ], map).map((entry) => entry.id)).toEqual(['b', 'a']);
  });
});
