import { describe, expect, it } from 'bun:test';
import type { DepartmentResponse } from '../../../api/clients/departments';
import { buildDepartmentForest, departmentPath, subtreeMemberCount } from '../departmentTree';

const AT = '2026-11-11T08:30:00.000Z';

function dept(id: string, name: string, parentId: string | null, memberCount: number): DepartmentResponse {
  return { id, name, parentId, headId: null, memberCount, createdAt: AT, updatedAt: AT };
}

const DEPTS: DepartmentResponse[] = [
  dept('eng', 'Engineering', null, 2),
  dept('fe', 'Frontend', 'eng', 3),
  dept('be', 'Backend', 'eng', 4),
  dept('ux', 'Design', null, 1),
  dept('fe-core', 'Core', 'fe', 5),
];

describe('subtreeMemberCount', () => {
  it('sums the direct counts of a department and every department below it', () => {
    expect(subtreeMemberCount(DEPTS, 'eng')).toBe(2 + 3 + 4 + 5);
    expect(subtreeMemberCount(DEPTS, 'fe')).toBe(3 + 5);
  });

  it('counts a leaf as its own direct members', () => {
    expect(subtreeMemberCount(DEPTS, 'be')).toBe(4);
    expect(subtreeMemberCount(DEPTS, 'ux')).toBe(1);
  });

  it('returns zero for an unknown department', () => {
    expect(subtreeMemberCount(DEPTS, 'missing')).toBe(0);
  });
});

describe('buildDepartmentForest', () => {
  it('keeps every root, sorted by name', () => {
    const forest = buildDepartmentForest(DEPTS);
    expect(forest.map((n) => n.department.name)).toEqual(['Design', 'Engineering']);
  });

  it('nests children under their parent, sorted by name', () => {
    const eng = buildDepartmentForest(DEPTS).find((n) => n.department.id === 'eng');
    expect(eng?.children.map((n) => n.department.name)).toEqual(['Backend', 'Frontend']);
    expect(eng?.subtreeMemberCount).toBe(14);
  });

  it('shows a department whose parent is missing as a root', () => {
    const forest = buildDepartmentForest([dept('orphan', 'Orphan', 'gone', 2)]);
    expect(forest.map((n) => n.department.id)).toEqual(['orphan']);
  });

  it('terminates on a cycle in the data', () => {
    const forest = buildDepartmentForest([dept('a', 'A', 'b', 1), dept('b', 'B', 'a', 1)]);
    expect(forest.length).toBe(0);
  });
});

describe('departmentPath', () => {
  it('lists the names from the root down', () => {
    expect(departmentPath(DEPTS, 'fe-core')).toEqual(['Engineering', 'Frontend', 'Core']);
  });

  it('returns a single name for a root', () => {
    expect(departmentPath(DEPTS, 'ux')).toEqual(['Design']);
  });

  it('is empty for no department or an unknown one', () => {
    expect(departmentPath(DEPTS, null)).toEqual([]);
    expect(departmentPath(DEPTS, undefined)).toEqual([]);
    expect(departmentPath(DEPTS, 'missing')).toEqual([]);
  });
});
