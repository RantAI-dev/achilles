import type { DepartmentResponse } from '../../api/clients/departments';

export interface DepartmentNode {
  department: DepartmentResponse;
  children: DepartmentNode[];
  /** Direct members of this department plus those of every department below it. */
  subtreeMemberCount: number;
}

/**
 * Builds the forest of departments: every root, children sorted by name. A department whose parent
 * is missing from the list is shown as a root rather than dropped. The server rejects cycles, but a
 * visited set keeps a bad response from looping forever.
 */
export function buildDepartmentForest(departments: DepartmentResponse[]): DepartmentNode[] {
  const ids = new Set(departments.map((d) => d.id));
  const childrenOf = new Map<string | null, DepartmentResponse[]>();
  for (const dept of departments) {
    const parent = dept.parentId && ids.has(dept.parentId) ? dept.parentId : null;
    const list = childrenOf.get(parent) ?? [];
    list.push(dept);
    childrenOf.set(parent, list);
  }

  const visited = new Set<string>();
  const build = (dept: DepartmentResponse): DepartmentNode => {
    visited.add(dept.id);
    const children = (childrenOf.get(dept.id) ?? [])
      .filter((child) => !visited.has(child.id))
      .sort(byName)
      .map(build);
    const subtreeMemberCount =
      dept.memberCount + children.reduce((sum, child) => sum + child.subtreeMemberCount, 0);
    return { department: dept, children, subtreeMemberCount };
  };

  return (childrenOf.get(null) ?? []).sort(byName).map(build);
}

/** The member count of a department and everything below it, summed on the client. */
export function subtreeMemberCount(departments: DepartmentResponse[], departmentId: string): number {
  const node = findNode(buildDepartmentForest(departments), departmentId);
  return node?.subtreeMemberCount ?? 0;
}

/** Names from the root down to the department, e.g. `["Engineering", "Frontend"]`. */
export function departmentPath(departments: DepartmentResponse[], departmentId: string | null | undefined): string[] {
  if (!departmentId) return [];
  const byId = new Map(departments.map((d) => [d.id, d] as const));
  const names: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(departmentId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return names;
}

function findNode(nodes: DepartmentNode[], departmentId: string): DepartmentNode | undefined {
  for (const node of nodes) {
    if (node.department.id === departmentId) return node;
    const found = findNode(node.children, departmentId);
    if (found) return found;
  }
  return undefined;
}

function byName(a: DepartmentResponse, b: DepartmentResponse): number {
  return a.name.localeCompare(b.name);
}
