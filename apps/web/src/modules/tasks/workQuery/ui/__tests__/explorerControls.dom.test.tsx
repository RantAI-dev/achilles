import { expectAbsent } from '../../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { emptyExplorer } from '../../contract';
import type { Clause, Explorer, Rule } from '../../contract';
import { collectLeaves } from '../queryModel';
import { lastValue, renderExplorer, testContext } from './harness';

const rule = (clause: Clause, field: string): Rule | undefined =>
  clause.children.find(
    (child): child is Rule => child.kind === 'rule' && child.field === field,
  );

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('ExplorerControls quick filters', () => {
  it('toggles each quick filter into a stable AST and removes just that filter', () => {
    const { changes } = renderExplorer();
    press('Mine');
    let value = lastValue(changes);
    expect(rule(value.where, 'assignee')).toEqual({
      kind: 'rule',
      field: 'assignee',
      op: '=',
      values: ['jo'],
    });
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('aria-pressed')).toBe('true');

    press('Mine');
    value = lastValue(changes);
    expect(value.where.children).toEqual([]);
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('aria-pressed')).toBe('false');

    press('Open');
    value = lastValue(changes);
    expect(rule(value.where, 'type')).toEqual({
      kind: 'rule',
      field: 'type',
      op: '!=',
      values: ['epic'],
    });
    expect(rule(value.where, 'status')).toEqual({
      kind: 'rule',
      field: 'status',
      op: 'NOT IN',
      values: ['done', 'declined'],
    });

    press('Blocked');
    press('Overdue');
    press('Due this week');
    value = lastValue(changes);
    expect(rule(value.where, 'blocked')).toEqual({
      kind: 'rule',
      field: 'blocked',
      op: '=',
      values: ['true'],
    });
    expect(value.where.children.some((child) => child.kind === 'rule' && child.field === 'due' && child.op === '>=' && child.values[0] === 'today()')).toBe(true);
    expect(value.where.children.some((child) => child.kind === 'rule' && child.field === 'due' && child.op === '<' && child.values[0] === 'today()')).toBe(true);
    expect(value.where.children.some((child) => child.kind === 'rule' && child.field === 'due' && child.op === '<=' && child.values[0] === 'endOfWeek()')).toBe(true);
    expect(screen.getAllByRole('button', { name: /^Remove filter/ }).length).toBe(4);

    press('Overdue');
    value = lastValue(changes);
    expect(value.where.children.some((child) => child.kind === 'rule' && child.op === '<')).toBe(false);
    expect(rule(value.where, 'blocked')).toBeTruthy();
    expect(rule(value.where, 'status')).toBeTruthy();
  });

  it('keeps advanced rules, sorting and grouping intact when toggling or clearing', () => {
    const initial: Explorer = {
      where: {
        kind: 'all',
        children: [{ kind: 'rule', field: 'status', op: '=', values: ['todo'] }],
      },
      order: [{ field: 'due', direction: 'desc' }],
      groups: [{ field: 'team', direction: 'asc', bucket: 'value' }],
    };
    const { changes } = renderExplorer({ initial });
    press('Mine');
    let value = lastValue(changes);
    expect(value.where.children).toHaveLength(2);
    expect(value.order).toEqual(initial.order);
    expect(value.groups).toEqual(initial.groups);
    expect(rule(value.where, 'status')).toEqual(initial.where.children[0]);

    press('Mine');
    value = lastValue(changes);
    expect(value).toEqual(initial);

    press('Blocked');
    fireEvent.click(screen.getByRole('button', { name: /^Remove filter Blocked$/ }));
    value = lastValue(changes);
    expect(value).toEqual(initial);

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    value = lastValue(changes);
    expect(value).toEqual(emptyExplorer());
  });

  it('avoids the legacy Filter, Display options and Reset button names', () => {
    renderExplorer();
    expectAbsent(screen.queryByRole('button', { name: 'Filter' }));
    expectAbsent(screen.queryByRole('button', { name: 'Display options' }));
    expectAbsent(screen.queryByRole('button', { name: 'Reset' }));
    expect(screen.getByRole('button', { name: 'Rules' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Advanced search' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Group' })).toBeTruthy();
  });
});

describe('ExplorerControls advanced dialog', () => {
  it('calls onExplore on open, shows loading, and stores raw IDs with visible labels', async () => {
    let exploreCalls = 0;
    const { changes } = renderExplorer({
      loading: true,
      onExplore: () => {
        exploreCalls += 1;
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Rules' }));
    expect(exploreCalls).toBe(1);
    const dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    expect(within(dialog).getByText(/Loading choices/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    const condition = within(dialog).getByRole('group', { name: 'Condition' });
    fireEvent.change(within(condition).getByLabelText('Field'), { target: { value: 'team' } });
    fireEvent.change(within(condition).getByLabelText('Operator'), { target: { value: 'IN' } });
    const search = within(condition).getByLabelText('Search values');
    fireEvent.change(search, { target: { value: 'growth' } });
    expectAbsent(within(condition).queryByLabelText('Q4 Launch'));
    fireEvent.click(within(condition).getByRole('checkbox', { name: 'Growth team' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));

    const value = lastValue(changes);
    expect(value.where.children[0]).toEqual({
      kind: 'rule',
      field: 'team',
      op: 'IN',
      values: ['tm1'],
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(screen.getByRole('button', { name: 'Edit filter Team is any of Growth team' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Team is any of Growth team' }));
    expect(lastValue(changes).where.children).toEqual([]);
  });

  it('discards drafts on cancel and Escape and returns focus to the trigger', () => {
    const { changes } = renderExplorer();
    const trigger = screen.getByRole('button', { name: 'Rules' });
    fireEvent.click(trigger);
    let dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(changes).toHaveLength(0);
    expectAbsent(screen.queryByRole('dialog'));
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    expect(within(dialog).queryAllByRole('group', { name: 'Condition' })).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(changes).toHaveLength(0);
    expectAbsent(screen.queryByRole('dialog'));
  });

  it('supports IS EMPTY without special options, date presets, custom fields and currentUser', () => {
    const { changes } = renderExplorer();
    fireEvent.click(screen.getByRole('button', { name: 'Rules' }));
    let dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    let conditions = within(dialog).getAllByRole('group', { name: 'Condition' });
    fireEvent.change(within(conditions[0]!).getByLabelText('Field'), { target: { value: 'team' } });
    fireEvent.change(within(conditions[0]!).getByLabelText('Operator'), { target: { value: 'IS EMPTY' } });
    expectAbsent(within(conditions[0]!).queryByLabelText('Value'));
    expectAbsent(within(conditions[0]!).queryByText('No team'));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    conditions = within(dialog).getAllByRole('group', { name: 'Condition' });
    fireEvent.change(within(conditions[1]!).getByLabelText('Field'), { target: { value: 'due' } });
    fireEvent.change(within(conditions[1]!).getByLabelText('Operator'), { target: { value: '<=' } });
    fireEvent.click(within(conditions[1]!).getByRole('button', { name: /Today/ }));
    expect((within(conditions[1]!).getByLabelText('Value') as HTMLInputElement).value).toBe('today()');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    conditions = within(dialog).getAllByRole('group', { name: 'Condition' });
    fireEvent.change(within(conditions[2]!).getByLabelText('Field'), { target: { value: 'cf[region]' } });
    fireEvent.change(within(conditions[2]!).getByLabelText('Value'), { target: { value: 'eu' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add condition' }));
    conditions = within(dialog).getAllByRole('group', { name: 'Condition' });
    fireEvent.change(within(conditions[3]!).getByLabelText('Field'), { target: { value: 'assignee' } });
    fireEvent.change(within(conditions[3]!).getByLabelText('Value'), { target: { value: 'currentUser()' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    const value = lastValue(changes);
    expect(value.where.children.map((child) => (child as Rule).field)).toEqual([
      'team',
      'due',
      'cf[region]',
      'assignee',
    ]);
    expect((value.where.children[1] as Rule).values).toEqual(['today()']);
    expect((value.where.children[2] as Rule).values).toEqual(['eu']);
    expect((value.where.children[3] as Rule).values).toEqual(['currentUser()']);
    expect(screen.getByRole('button', { name: 'Edit filter Region: Europe' })).toBeTruthy();
  });

  it('adds nested groups, negates them and caps sorting at three fields', () => {
    const { changes } = renderExplorer({
      initial: {
        ...emptyExplorer(),
        where: { kind: 'all', children: [{ kind: 'rule', field: 'status', op: '=', values: ['todo'] }] },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Rules' }));
    const dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    const root = within(dialog).getAllByRole('group', { name: 'Rule group' })[0]!;
    fireEvent.click(within(root).getByRole('button', { name: 'Add group' }));
    const nested = within(root).getByRole('group', { name: 'Rule group' });
    fireEvent.click(within(nested).getByRole('button', { name: 'Add condition' }));
    fireEvent.change(within(nested).getByLabelText('Field'), { target: { value: 'team' } });
    fireEvent.change(within(nested).getByLabelText('Operator'), { target: { value: 'IN' } });
    fireEvent.click(within(nested).getByRole('checkbox', { name: 'Growth team' }));
    fireEvent.click(within(nested).getByRole('button', { name: 'Any' }));
    fireEvent.click(within(nested).getByRole('button', { name: 'Negate group' }));

    const addSort = within(dialog).getByRole('button', { name: 'Add sort' });
    fireEvent.click(addSort);
    fireEvent.click(addSort);
    fireEvent.click(addSort);
    expect((addSort as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Sort field 1'), { target: { value: 'priority' } });
    fireEvent.change(within(dialog).getByLabelText('Sort direction 1'), { target: { value: 'desc' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    const value = lastValue(changes);
    expect(value.where.children).toHaveLength(2);
    const group = value.where.children[1] as Clause;
    expect(group.kind).toBe('any');
    expect(group.not).toBe(true);
    expect(group.children[0]).toMatchObject({ field: 'team', values: ['tm1'] });
    expect(value.order).toHaveLength(3);
    expect(value.order[0]).toEqual({ field: 'priority', direction: 'desc' });
  });
});

describe('ExplorerControls grouped criteria and query text', () => {
  it('sets two distinct grouping levels with directions and date buckets independently', () => {
    const initial: Explorer = {
      ...emptyExplorer(),
      where: { kind: 'all', children: [{ kind: 'rule', field: 'status', op: '=', values: ['todo'] }] },
      order: [{ field: 'due', direction: 'asc' }],
    };
    const { changes } = renderExplorer({ initial });
    fireEvent.click(screen.getByRole('button', { name: 'Group' }));
    let dialog = screen.getByRole('dialog', { name: 'Group' });
    const offered = [...(within(dialog).getByLabelText('Group by') as HTMLSelectElement).options].map((option) => option.value);
    expect(offered).toContain('status');
    for (const field of ['key', 'title', 'text', 'description']) expect(offered).not.toContain(field);
    fireEvent.change(within(dialog).getByLabelText('Group by'), { target: { value: 'team' } });
    fireEvent.change(within(dialog).getByLabelText('Direction'), { target: { value: 'desc' } });
    const subgroup = within(dialog).getByLabelText('Subgroup by') as HTMLSelectElement;
    expect([...subgroup.options].some((option) => option.value === 'team')).toBe(false);
    fireEvent.change(subgroup, { target: { value: 'assignee' } });
    fireEvent.change(within(dialog).getByLabelText('Subgroup direction'), { target: { value: 'desc' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply grouping' }));

    let value = lastValue(changes);
    expect(value.groups).toEqual([
      { field: 'team', direction: 'desc', bucket: 'value' },
      { field: 'assignee', direction: 'desc', bucket: 'value' },
    ]);
    expect(value.where).toEqual(initial.where);
    expect(value.order).toEqual(initial.order);

    fireEvent.click(screen.getByRole('button', { name: /^Group/ }));
    dialog = screen.getByRole('dialog', { name: 'Group' });
    fireEvent.change(within(dialog).getByLabelText('Group by'), { target: { value: 'due' } });
    const bucket = within(dialog).getByLabelText('Date bucket') as HTMLSelectElement;
    expect([...bucket.options].map((option) => option.value)).toEqual([
      'day',
      'week',
      'month',
      'relative',
    ]);
    fireEvent.change(bucket, { target: { value: 'week' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply grouping' }));
    value = lastValue(changes);
    expect(value.groups[0]).toEqual({ field: 'due', direction: 'desc', bucket: 'week' });
    expect(value.where).toEqual(initial.where);
  });

  it('roundtrips query text, blocks invalid queries with a position and supports examples/copy', async () => {
    const initial: Explorer = {
      ...emptyExplorer(),
      where: { kind: 'all', children: [{ kind: 'rule', field: 'status', op: '=', values: ['todo'] }] },
    };
    const { changes } = renderExplorer({ initial });
    fireEvent.click(screen.getByRole('button', { name: 'Advanced search' }));
    let dialog = screen.getByRole('dialog', { name: 'Advanced search' });
    const textarea = within(dialog).getByLabelText('Query text') as HTMLTextAreaElement;
    expect(textarea.value).toContain('status = todo');

    fireEvent.change(textarea, { target: { value: 'status =' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    expect(changes).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: 'Advanced search' })).toBeTruthy();
    const alert = within(dialog).getByRole('alert');
    expect(alert.textContent).toMatch(/position \d+/i);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(changes).toHaveLength(0);

    const clipboard = { text: '', writeText: async (text: string) => { clipboard.text = text; } };
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Advanced search' }));
      dialog = screen.getByRole('dialog', { name: 'Advanced search' });
      const query = within(dialog).getByLabelText('Query text') as HTMLTextAreaElement;
      fireEvent.click(within(dialog).getByRole('button', { name: /Use example 1/ }));
      expect(query.value).toContain('priority IN (high, urgent)');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy query' }));
      await waitFor(() => expect(clipboard.text).toContain('priority IN (high, urgent)'));

      fireEvent.change(query, {
        target: { value: 'status = todo AND assignee = currentUser()' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Basic rules' }));
      expect(within(dialog).getAllByRole('group', { name: 'Condition' })).toHaveLength(2);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
      const value = lastValue(changes);
      const leaves = collectLeaves(value.where).map((leaf) => leaf.rule);
      expect(leaves).toHaveLength(2);
      expect(leaves[1]).toMatchObject({
        field: 'assignee',
        values: ['currentUser()'],
      });
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });
});

it('shows operators in nested filters and syncs text choices with visual checkboxes', () => {
  const { changes } = renderExplorer();
  press('Advanced search');
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Query text'), {
    target: { value: 'NOT (priority IN (High, Urgent) OR team = "Growth team") AND status != done' },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Basic rules' }));
  for (const name of ['High', 'Urgent']) {
    expect(within(dialog).getAllByRole('checkbox', { name })).toHaveLength(1);
    expect(within(dialog).getByRole('checkbox', { name, checked: true })).toBeTruthy();
  }
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
  const filters = screen.getByRole('group', { name: 'Active filters' });
  expect(filters.textContent).toContain('NOT (');
  expect(filters.textContent).toContain('OR');
  expect(filters.textContent).toContain(') AND');
  expect((lastValue(changes).where.children[0] as Clause).not).toBe(true);
});

it('refuses text that does not fit the type of a custom field and keeps the applied rules', () => {
  const context = { ...testContext, custom: [
    { field: 'cf[score]' as const, label: 'Score', kind: 'number' as const },
    { field: 'cf[launch]' as const, label: 'Launch', kind: 'date' as const },
  ] };
  const { changes } = renderExplorer({ context });
  press('Advanced search');
  const dialog = screen.getByRole('dialog');
  const text = within(dialog).getByLabelText('Query text');
  const apply = within(dialog).getByRole('button', { name: 'Apply filters' });
  for (const query of ['cf[score] >= nope', 'cf[launch] = "2026-13-40"']) {
    fireEvent.change(text, { target: { value: query } });
    fireEvent.click(apply);
    expect(changes).toHaveLength(0);
    expect(within(dialog).getByText(/is not a valid/)).toBeTruthy();
  }
  fireEvent.change(text, { target: { value: 'cf[score] >= 3 AND cf[launch] <= endOfWeek()' } });
  fireEvent.click(apply);
  expect(lastValue(changes).where.children).toHaveLength(2);
});
