import { describe, expect, test } from 'bun:test';
import type { DepartmentResponse } from '../../../api/clients/departments';
import { buildDepartmentRows, descendantIds, parentChoices } from '../departmentTree';

function dept(id: string, parentId: string | null, memberCount = 0, name = id): DepartmentResponse {
  return { id, name, parentId, headId: null, memberCount, createdAt: '', updatedAt: '' };
}

const forest = [
  dept('eng', null, 2),
  dept('frontend', 'eng', 1),
  dept('backend', 'eng', 3),
  dept('infra', 'backend', 4),
  dept('sales', null, 5),
];

describe('buildDepartmentRows', () => {
  test('lists depth-first with depth starting at 1 and siblings sorted by name', () => {
    const rows = buildDepartmentRows([dept('b', null, 0, 'Beta'), dept('a', null, 0, 'Alpha')]);
    expect(rows.map((r) => [r.department.id, r.depth])).toEqual([
      ['a', 1],
      ['b', 1],
    ]);
  });

  test('sums direct members over each subtree and counts children', () => {
    const rows = buildDepartmentRows(forest);
    const byId = new Map(rows.map((r) => [r.department.id, r]));
    expect(byId.get('eng')?.subtreeMembers).toBe(2 + 1 + 3 + 4);
    expect(byId.get('backend')?.subtreeMembers).toBe(3 + 4);
    expect(byId.get('sales')?.subtreeMembers).toBe(5);
    expect(byId.get('eng')?.childCount).toBe(2);
    expect(byId.get('infra')?.depth).toBe(3);
  });

  test('a department whose parent is missing from the list becomes a top-level row', () => {
    const rows = buildDepartmentRows([dept('orphan', 'gone', 1)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.depth).toBe(1);
  });
});

describe('descendantIds', () => {
  test('returns the department and everything below it, and nothing above or beside it', () => {
    expect([...descendantIds(forest, 'eng')].sort()).toEqual(['backend', 'eng', 'frontend', 'infra']);
    expect([...descendantIds(forest, 'backend')].sort()).toEqual(['backend', 'infra']);
    expect([...descendantIds(forest, 'sales')]).toEqual(['sales']);
  });
});

describe('parentChoices', () => {
  test('excludes the department being moved and its descendants', () => {
    const ids = parentChoices(forest, 'eng').map((r) => r.department.id);
    expect(ids).toEqual(['sales']);
  });

  test('keeps siblings and unrelated branches as choices, indented by their new depth', () => {
    const choices = parentChoices(forest, 'backend');
    expect(choices.map((r) => r.department.id).sort()).toEqual(['eng', 'frontend', 'sales']);
    expect(choices.find((r) => r.department.id === 'frontend')?.depth).toBe(2);
  });

  test('with no department being edited, every department is a choice', () => {
    expect(parentChoices(forest)).toHaveLength(forest.length);
  });
});
