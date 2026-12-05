import { useMemo } from 'react';
import type { DirectoryEntryResponse } from '../../api/clients/contacts';
import type { DepartmentResponse } from '../../api/clients/departments';
import { buildDepartmentForest, type DepartmentNode } from './departmentTree';

export interface DepartmentPeople {
  forest: DepartmentNode[];
  /** Each department id with the ids of itself and every department below it. */
  subtreeIdsById: Map<string, Set<string>>;
  /**
   * Directory people in a department and every department below it. The org chart lists exactly these
   * cards, so the count and the cards agree. Invited members have no directory entry and are not counted;
   * the server's memberCount includes them, so it is not used here.
   */
  peopleCountById: Map<string, number>;
}

/** The department forest with the people counts and subtree ids that the sidebar and the org chart share. */
export function useDepartmentPeopleCounts(
  departments: DepartmentResponse[],
  directory: DirectoryEntryResponse[]
): DepartmentPeople {
  return useMemo(() => {
    const forest = buildDepartmentForest(departments);

    const subtreeIdsById = new Map<string, Set<string>>();
    const walk = (node: DepartmentNode) => {
      const ids = new Set<string>([node.department.id]);
      for (const child of node.children) {
        walk(child);
        for (const id of subtreeIdsById.get(child.department.id)!) ids.add(id);
      }
      subtreeIdsById.set(node.department.id, ids);
    };
    for (const root of forest) walk(root);

    const peopleCountById = new Map<string, number>();
    for (const entry of directory) {
      if (!entry.departmentId) continue;
      for (const [deptId, subtree] of subtreeIdsById) {
        if (subtree.has(entry.departmentId)) peopleCountById.set(deptId, (peopleCountById.get(deptId) ?? 0) + 1);
      }
    }

    return { forest, subtreeIdsById, peopleCountById };
  }, [departments, directory]);
}
