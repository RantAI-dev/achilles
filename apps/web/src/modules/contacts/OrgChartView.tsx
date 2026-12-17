import React, { useMemo } from 'react';
import { useDepartments } from '../../api/queries/useDepartments';
import { useDirectory } from '../../api/queries/useContacts';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { ListEmpty } from './PeopleList';
import type { DepartmentNode } from './departmentTree';
import { useContactsStore } from './contactsStore';
import { useDepartmentPeopleCounts } from './useDepartmentPeopleCounts';

// Connectors are pseudo-elements: each child draws half a bar on each side of its top edge and a
// stem down to its node. The first and last child drop the outer half, so the bar stops at the
// outermost children. Roots draw nothing, so separate roots stay unconnected.
const ROOT_LIST = 'mx-auto flex w-max gap-6';
const CHILD_LIST = 'mt-5 flex justify-center';
const ROOT_ITEM = 'flex flex-col items-center px-3';
const CHILD_ITEM =
  "relative flex flex-col items-center px-3 pt-5 before:absolute before:top-0 before:right-1/2 before:h-px before:w-1/2 before:bg-border before:content-[''] after:absolute after:top-0 after:left-1/2 after:h-px after:w-1/2 after:bg-border after:content-[''] first:before:hidden last:after:hidden";
const NODE_BASE =
  'relative w-40 rounded-[10px] border bg-card px-3 py-2.5 text-left transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.98] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The department tree, top-down. Each card names the department, its head and how many people it
 * holds; choosing one shows that department's people in the list.
 */
export const OrgChartView: React.FC = () => {
  const { data: departments = [] } = useDepartments();
  const { data: directory = [] } = useDirectory();
  const selectedId = useContactsStore((s) => s.selectedDepartmentId);

  const entryById = useMemo(() => new Map(directory.map((e) => [e.id, e] as const)), [directory]);
  const { forest, peopleCountById } = useDepartmentPeopleCounts(departments, directory);

  if (forest.length === 0) return <ListEmpty>No departments yet.</ListEmpty>;

  const choose = (id: string) => useContactsStore.setState({ selectedDepartmentId: id, chartOpen: false });

  const renderNodes = (nodes: DepartmentNode[], isChild: boolean) => (
    <ul className={isChild ? CHILD_LIST : ROOT_LIST}>
      {nodes.map((node) => {
        const dept = node.department;
        const head = dept.headId ? entryById.get(dept.headId) : undefined;
        const active = dept.id === selectedId;
        const peopleCount = peopleCountById.get(dept.id) ?? 0;
        return (
          <li key={dept.id} className={isChild ? CHILD_ITEM : ROOT_ITEM}>
            <button
              type="button"
              aria-pressed={active}
              onClick={() => choose(dept.id)}
              className={`${NODE_BASE} ${active ? 'border-ring bg-brand-soft' : 'border-border hover:bg-hover/60'} ${
                isChild ? "before:absolute before:-top-5 before:left-1/2 before:h-5 before:w-px before:bg-border before:content-['']" : ''
              } ${
                node.children.length > 0
                  ? "after:absolute after:-bottom-5 after:left-1/2 after:h-5 after:w-px after:bg-border after:content-['']"
                  : ''
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                {head && <PersonAvatar userId={head.id} name={head.displayName} size="xs" />}
                <span className="text-sm font-semibold text-foreground truncate">{dept.name}</span>
              </span>
              <span className="mt-1 block text-xs tabular-nums text-fg-3">
                {peopleCount} {peopleCount === 1 ? 'person' : 'people'}
              </span>
            </button>
            {node.children.length > 0 && renderNodes(node.children, true)}
          </li>
        );
      })}
    </ul>
  );

  return <div className="overflow-x-auto px-6 py-8">{renderNodes(forest, false)}</div>;
};
