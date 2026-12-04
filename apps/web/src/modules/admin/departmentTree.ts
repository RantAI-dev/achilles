import type { DepartmentResponse } from '../../api/clients/departments';

export interface DepartmentRow {
  department: DepartmentResponse;
  /** 1 for a top-level department, as the server counts depth. */
  depth: number;
  childCount: number;
  /** Direct members of this department and every descendant. */
  subtreeMembers: number;
}

/**
 * Depth-first rows, siblings sorted by name. A parent that is not in the list (for example one
 * filtered out by `parentChoices`) makes the department a top-level row.
 */
export function buildDepartmentRows(departments: readonly DepartmentResponse[]): DepartmentRow[] {
  const ids = new Set(departments.map((d) => d.id));
  const childrenOf = new Map<string | null, DepartmentResponse[]>();
  for (const d of departments) {
    const parent = d.parentId && ids.has(d.parentId) ? d.parentId : null;
    const siblings = childrenOf.get(parent) ?? [];
    siblings.push(d);
    childrenOf.set(parent, siblings);
  }
  for (const siblings of childrenOf.values()) {
    siblings.sort((a, b) => a.name.localeCompare(b.name));
  }

  const rows: DepartmentRow[] = [];
  const visited = new Set<string>();
  const visit = (d: DepartmentResponse, depth: number): number => {
    // The server rejects cycles; the guard keeps a bad payload from looping forever.
    if (visited.has(d.id)) return 0;
    visited.add(d.id);
    const children = childrenOf.get(d.id) ?? [];
    const row: DepartmentRow = { department: d, depth, childCount: children.length, subtreeMembers: d.memberCount };
    rows.push(row);
    for (const child of children) {
      row.subtreeMembers += visit(child, depth + 1);
    }
    return row.subtreeMembers;
  };
  for (const root of childrenOf.get(null) ?? []) {
    visit(root, 1);
  }
  return rows;
}

/** The department and every department below it. */
export function descendantIds(departments: readonly DepartmentResponse[], id: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const d of departments) {
    if (!d.parentId) continue;
    const kids = childrenOf.get(d.parentId) ?? [];
    kids.push(d.id);
    childrenOf.set(d.parentId, kids);
  }
  const found = new Set<string>([id]);
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const kid of childrenOf.get(current) ?? []) {
      if (!found.has(kid)) {
        found.add(kid);
        stack.push(kid);
      }
    }
  }
  return found;
}

/**
 * Departments a department may move under: everything except the department itself and its
 * descendants, which would create a cycle. Returned as tree rows so the picker can indent them.
 */
export function parentChoices(departments: readonly DepartmentResponse[], editingId?: string): DepartmentRow[] {
  const excluded = editingId ? descendantIds(departments, editingId) : new Set<string>();
  return buildDepartmentRows(departments.filter((d) => !excluded.has(d.id)));
}
