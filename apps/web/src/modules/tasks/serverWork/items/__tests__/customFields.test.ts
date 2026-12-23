import { describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { buildQueryData, type SummaryWithFacets } from '../rowModel';
import {
  emptyCustomFieldsDraft,
  isCalendarDate,
  parseCustomFields,
  parseNumberDraft,
  promptSpecsForType,
  sameCustomFieldsDraft,
  validateCustomFields,
  type CustomFieldsDraft,
} from '../customFields';

const USER = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const T0 = '2026-12-10T08:30:00.000Z';

function draftWith(
  rows: CustomFieldsDraft['rows'],
  extra: Partial<CustomFieldsDraft> = {},
): CustomFieldsDraft {
  return { ...emptyCustomFieldsDraft(), rows, ...extra };
}

describe('custom field values', () => {
  it('validates real calendar dates and finite numbers including zero', () => {
    expect(isCalendarDate('2024-02-29')).toBe(true);
    expect(isCalendarDate('2026-12-10')).toBe(true);
    expect(isCalendarDate('2025-02-29')).toBe(false);
    expect(isCalendarDate('2026-02-30')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isCalendarDate('2026-00-10')).toBe(false);
    expect(isCalendarDate('2026-12-10T00:00:00Z')).toBe(false);

    expect(parseNumberDraft('0')).toBe(0);
    expect(parseNumberDraft('-2.5')).toBe(-2.5);
    expectAbsent(parseNumberDraft(''));
    expectAbsent(parseNumberDraft('Infinity'));
    expectAbsent(parseNumberDraft('1e'));
    expectAbsent(parseNumberDraft('abc'));
  });

  it('persists new values as typed kind/value objects and accepts zero', () => {
    const draft = draftWith(
      [
        { id: 'new:1', name: 'Customer', kind: 'text', value: ' Northstar ' },
        { id: 'new:2', name: 'Seats', kind: 'number', value: '0' },
        { id: 'new:3', name: 'Renewal', kind: 'date', value: '2024-02-29' },
      ],
      { estimate: '0' },
    );
    const result = validateCustomFields({}, draft, 'task');
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.fieldValues).toEqual({
      Customer: { kind: 'text', value: 'Northstar' },
      Seats: { kind: 'number', value: 0 },
      Renewal: { kind: 'date', value: '2024-02-29' },
      points: { kind: 'number', value: 0 },
    });
  });

  it('refuses duplicate keys, reserved keys, unknown-key collisions and invalid values', () => {
    const duplicate = validateCustomFields(
      {},
      draftWith([
        { id: 'a', name: 'Owner', kind: 'text', value: 'Alex' },
        { id: 'b', name: 'Owner', kind: 'number', value: '2' },
      ]),
      'task',
    );
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toContain('Duplicate field name');
    expect(duplicate.errorsById.b).toContain('Duplicate');

    const preserved = { Legacy: { kind: 'choice', value: 'A', options: ['A'] } };
    const collision = validateCustomFields(
      preserved,
      draftWith([{ id: 'a', name: 'Legacy', kind: 'text', value: 'B' }]),
      'task',
    );
    expect(collision.ok).toBe(false);
    expect(collision.error).toContain('Duplicate field name');

    const reserved = validateCustomFields(
      {},
      draftWith([{ id: 'a', name: 'severity', kind: 'text', value: 'Major' }]),
      'bug',
    );
    expect(reserved.ok).toBe(false);
    expect(reserved.error).toContain('Duplicate field name');

    const badNumber = validateCustomFields(
      {},
      draftWith([{ id: 'a', name: 'Score', kind: 'number', value: '1e' }]),
      'task',
    );
    expect(badNumber.ok).toBe(false);
    expect(badNumber.error).toContain('valid number');

    const badDate = validateCustomFields(
      {},
      draftWith([{ id: 'a', name: 'Due', kind: 'date', value: '2026-02-30' }]),
      'task',
    );
    expect(badDate.ok).toBe(false);
    expect(badDate.error).toContain('valid date');

    const badEstimate = validateCustomFields(
      {},
      draftWith([], { estimate: '-1' }),
      'task',
    );
    expect(badEstimate.ok).toBe(false);
    expect(badEstimate.error).toContain('estimate');

    const badSeats = validateCustomFields(
      {},
      draftWith([], { prompts: { account: 'Acme', seats: '0' } }),
      'proposal',
    );
    expect(badSeats.ok).toBe(false);
    expect(badSeats.error).toContain('Seats');
  });

  it('preserves legacy scalars and unknown shapes exactly when untouched', () => {
    const base = {
      Customer: 'Northstar',
      Seats: 0,
      LegacyChoice: { kind: 'choice', value: 'Major', options: [{ value: 'Major', label: 'Major' }] },
      Metadata: { nested: [1, { ok: true }], note: 'keep' },
      points: '5',
      Old: 'remove me',
    };
    const draft = parseCustomFields(base, 'task');
    expect(draft.rows.map((row) => row.name)).toEqual(['Customer', 'Seats', 'Old']);
    expect(draft.estimate).toBe('5');

    const unchanged = validateCustomFields(base, draft, 'task');
    expect(unchanged.ok).toBe(true);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.fieldValues).toEqual(base);

    const edited = validateCustomFields(
      base,
      {
        ...draft,
        rows: draft.rows
          .filter((row) => row.name !== 'Old')
          .map((row) =>
            row.name === 'Customer' ? { ...row, value: 'Northstar Labs' } : row,
          ),
      },
      'task',
    );
    expect(edited.ok).toBe(true);
    expect(edited.fieldValues).toEqual({
      Customer: { kind: 'text', value: 'Northstar Labs' },
      Seats: 0,
      LegacyChoice: base.LegacyChoice,
      Metadata: base.Metadata,
      points: '5',
    });
  });

  it('exposes type-specific prompts and only serializes the active type', () => {
    expect(promptSpecsForType('bug').map((spec) => spec.label)).toEqual(['Environment', 'Severity']);
    expect(promptSpecsForType('content').map((spec) => spec.label)).toEqual(['Channel']);
    expect(promptSpecsForType('proposal').map((spec) => spec.label)).toEqual(['Account', 'Seats']);

    const draft = draftWith([], {
      prompts: {
        environment: 'Web · Production',
        severity: 'Major',
        channel: 'Email',
        account: 'Acme',
        seats: '12',
      },
    });
    const asTask = validateCustomFields({}, draft, 'task');
    expect(asTask.ok).toBe(true);
    expect(asTask.fieldValues).toEqual({});
    const asBug = validateCustomFields({}, draft, 'bug');
    expect(asBug.fieldValues).toEqual({
      environment: { kind: 'text', value: 'Web · Production' },
      severity: { kind: 'text', value: 'Major' },
    });
    const asProposal = validateCustomFields({}, draft, 'proposal');
    expect(asProposal.fieldValues).toEqual({
      account: { kind: 'text', value: 'Acme' },
      seats: { kind: 'number', value: 12 },
    });

    const same = parseCustomFields(asBug.fieldValues, 'bug');
    expect(sameCustomFieldsDraft(same, parseCustomFields(asBug.fieldValues, 'bug'))).toBe(true);
  });

  it('stays compatible with rowModel typed custom fields and points', () => {
    const row: SummaryWithFacets = {
      id: 'item-1',
      key: 'WRK-1',
      title: 'Typed values',
      typeKey: 'Bug',
      category: 'todo',
      priority: 'medium',
      projectId: null,
      teamId: null,
      parentId: null,
      assigneeId: USER,
      reporterId: USER,
      startOn: null,
      dueOn: null,
      publishOn: null,
      publishedAt: null,
      labels: [],
      isArchived: false,
      isBlocked: false,
      hasRestrictedBlockers: false,
      childDoneCount: 0,
      childTotalCount: 0,
      version: 1,
      createdAt: T0,
      updatedAt: T0,
      facets: {
        products: [],
        features: [],
        sprints: [],
        sources: [],
        description: '',
        fields: {
          Seats: { kind: 'number', value: 0 },
          Renewal: { kind: 'date', value: '2024-02-29' },
          Customer: { kind: 'text', value: 'Northstar' },
          points: { kind: 'number', value: 0 },
        },
      },
    };
    const data = buildQueryData(
      [row],
      { projects: [], products: [], teams: [], people: [] },
      USER,
      '2026-12-23',
    );
    expect(data.rows[0]!.values).toMatchObject({
      points: 0,
      'cf[Seats]': 0,
      'cf[Renewal]': '2024-02-29',
      'cf[Customer]': 'Northstar',
    });
    expect(data.context.custom?.map((field) => field.label)).toEqual(['Customer', 'Renewal', 'Seats']);
  });
});
