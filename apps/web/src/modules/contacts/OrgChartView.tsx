import React, { useMemo } from 'react';
import { Building2 } from 'lucide-react';
import { useDepartments } from '../../api/queries/useDepartments';
import { useDirectory } from '../../api/queries/useContacts';
import type { DirectoryEntryResponse } from '../../api/clients/contacts';
import type { DepartmentResponse } from '../../api/clients/departments';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { formatWorkingHours } from '../../lib/workingHours';
import { useAchilles } from '../../store/AchillesContext';
import { ContactMemberRow } from './ContactMemberRow';
import { buildDepartmentForest, type DepartmentNode } from './departmentTree';
import { useContactsStore } from './contactsStore';

// Connectors are pseudo-elements: each child draws half a bar on each side of its top edge and a
// stem down to its node. The first and last child drop the outer half, so the bar stops at the
// outermost children. Roots draw nothing, so separate roots stay unconnected.
const ROOT_LIST = 'mx-auto flex w-max gap-6';
const CHILD_LIST = 'mt-5 flex justify-center';
const ROOT_ITEM = 'flex flex-col items-center px-3';
const CHILD_ITEM =
  "relative flex flex-col items-center px-3 pt-5 before:absolute before:top-0 before:right-1/2 before:h-px before:w-1/2 before:bg-border before:content-[''] after:absolute after:top-0 after:left-1/2 after:h-px after:w-1/2 after:bg-border after:content-[''] first:before:hidden last:after:hidden";
const NODE_BASE =
  'relative w-36 rounded-md border bg-card px-3 py-2 text-left shadow-sm transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.98] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

interface OrgChartViewProps {
  search: string;
}

/** Top-down department tree. Selecting a node lists that department's members under the chart. */
export const OrgChartView: React.FC<OrgChartViewProps> = ({ search }) => {
  const { data: departments = [] } = useDepartments();
  const { data: directory = [] } = useDirectory();
  const selectedId = useContactsStore((s) => s.selectedDepartmentId);
  const setSelectedId = useContactsStore((s) => s.setSelectedDepartmentId);
  const { users } = useAchilles();

  const forest = useMemo(() => buildDepartmentForest(departments), [departments]);
  const entryById = useMemo(() => new Map(directory.map((e) => [e.id, e] as const)), [directory]);
  // Presence comes from the shell's user list; the directory does not carry it.
  const statusById = useMemo(() => new Map(users.map((u) => [u.id, u.status] as const)), [users]);

  const activeId =
    selectedId && departments.some((d) => d.id === selectedId) ? selectedId : (forest[0]?.department.id ?? null);
  const activeDept = departments.find((d) => d.id === activeId) ?? null;

  // Each department id with the ids of itself and every department below it, walked from the forest.
  const subtreeIdsById = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const walk = (node: DepartmentNode) => {
      const ids = new Set<string>([node.department.id]);
      for (const child of node.children) {
        walk(child);
        for (const id of map.get(child.department.id)!) ids.add(id);
      }
      map.set(node.department.id, ids);
    };
    for (const root of forest) walk(root);
    return map;
  }, [forest]);

  // A node counts the directory people in its department and all below it, and selecting it lists
  // exactly those cards, so the count and the cards agree. Directory entries only: the server count
  // also includes invited members, who have no directory entry and no card.
  const peopleCountById = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of directory) {
      if (!entry.departmentId) continue;
      for (const [deptId, subtree] of subtreeIdsById) {
        if (subtree.has(entry.departmentId)) counts.set(deptId, (counts.get(deptId) ?? 0) + 1);
      }
    }
    return counts;
  }, [directory, subtreeIdsById]);

  const members = useMemo(() => {
    if (!activeId) return [];
    const q = search.trim().toLowerCase();
    const subtree = subtreeIdsById.get(activeId);
    return directory
      .filter((e) => e.departmentId && (subtree ? subtree.has(e.departmentId) : e.departmentId === activeId))
      .filter(
        (e) =>
          !q ||
          e.displayName.toLowerCase().includes(q) ||
          e.jobTitle.toLowerCase().includes(q) ||
          e.email.toLowerCase().includes(q)
      )
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [directory, activeId, search, subtreeIdsById]);

  if (forest.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card py-12 text-center text-sm text-muted-foreground">
        No departments yet.
      </div>
    );
  }

  const renderNodes = (nodes: DepartmentNode[], isChild: boolean) => (
    <ul className={isChild ? CHILD_LIST : ROOT_LIST}>
      {nodes.map((node) => {
        const dept = node.department;
        const head = dept.headId ? entryById.get(dept.headId) : undefined;
        const active = dept.id === activeId;
        const peopleCount = peopleCountById.get(dept.id) ?? 0;
        return (
          <li key={dept.id} className={isChild ? CHILD_ITEM : ROOT_ITEM}>
            <button
              type="button"
              aria-pressed={active}
              onClick={() => setSelectedId(dept.id)}
              className={`${NODE_BASE} ${
                active ? 'border-primary bg-primary/10' : 'border-border hover:bg-accent'
              } ${isChild ? "before:absolute before:-top-5 before:left-1/2 before:h-5 before:w-px before:bg-border before:content-['']" : ''} ${
                node.children.length > 0
                  ? "after:absolute after:-bottom-5 after:left-1/2 after:h-5 after:w-px after:bg-border after:content-['']"
                  : ''
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                {head && <PersonAvatar userId={head.id} name={head.displayName} size="xs" />}
                <span className="text-sm font-semibold text-foreground truncate">{dept.name}</span>
              </span>
              <span className="mt-1 block text-[11px] font-mono tabular-nums text-muted-foreground">
                {peopleCount} {peopleCount === 1 ? 'person' : 'people'}
              </span>
            </button>
            {node.children.length > 0 && renderNodes(node.children, true)}
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-border bg-card p-6 overflow-x-auto">{renderNodes(forest, false)}</div>

      {activeDept && (
        <section className="space-y-3">
          <DepartmentHeader dept={activeDept} head={activeDept.headId ? entryById.get(activeDept.headId) : undefined} count={members.length} />
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <div className="divide-y divide-border">
              {members.map((entry) => (
                <ContactMemberRow
                  key={entry.id}
                  userId={entry.id}
                  name={entry.displayName}
                  email={entry.email}
                  title={entry.jobTitle}
                  status={statusById.get(entry.id)}
                  scheduleText={[formatWorkingHours(entry.workingHours), entry.timeZone].filter(Boolean).join(' · ')}
                  managerName={entry.managerId ? entryById.get(entry.managerId)?.displayName : undefined}
                  isGuest={false}
                  profileCard
                />
              ))}
              {members.length === 0 && (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  {search.trim() ? `No people in this department match "${search}".` : 'No one is in this department yet.'}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
};

const DepartmentHeader: React.FC<{ dept: DepartmentResponse; head: DirectoryEntryResponse | undefined; count: number }> = ({
  dept,
  head,
  count,
}) => (
  <div className="flex flex-wrap items-center justify-between gap-3">
    <div className="flex items-center gap-2.5 min-w-0">
      <Building2 className="h-4 w-4 text-primary shrink-0" />
      <h2 className="text-base font-semibold text-foreground truncate">{dept.name}</h2>
      <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
        {count}
      </span>
    </div>
    {head && (
      <span className="text-xs text-muted-foreground">
        Head: <strong className="font-medium text-foreground">{head.displayName}</strong>
      </span>
    )}
  </div>
);
