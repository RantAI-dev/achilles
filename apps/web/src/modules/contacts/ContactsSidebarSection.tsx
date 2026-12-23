import React from 'react';
import { Bot, Globe, LayoutList, Users } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useDepartments } from '../../api/queries/useDepartments';
import { useDirectory, useExternalContacts } from '../../api/queries/useContacts';
import { useUserGroups } from '../../api/queries/useUserGroups';
import { EntityIcon, pickedVisual } from '../../components/appearance/EntityIcon';
import { cn } from '../../lib/cn';
import { canViewAgent } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { TeamIcon } from '../tasks/workTeams/TeamIcon';
import { effectiveContactsTab, isContactsTabVisible } from './contactsAccess';
import { useContactsStore } from './contactsStore';
import type { DepartmentNode } from './departmentTree';
import { DEPARTMENT_VISUAL, GROUP_VISUAL } from './scopeVisuals';
import { teamMemberIds } from './teamMembers';
import { useDepartmentPeopleCounts } from './useDepartmentPeopleCounts';
import { useGuestCollaboratorIds } from '../chat/useGuestCollaboratorIds';

const itemClass = (active: boolean) =>
  cn(
    'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-[13.5px] font-medium cursor-pointer',
    'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
    active ? 'bg-brand-soft text-brand-text' : 'text-fg-2 hover:bg-sidebar-accent hover:text-foreground'
  );

const Count: React.FC<{ n: number; alert?: boolean; label?: string }> = ({ n, alert, label }) =>
  alert ? (
    <span
      className="ml-auto grid h-[18px] min-w-[18px] shrink-0 place-items-center rounded-full bg-badge px-1 text-[11px] font-semibold tabular-nums text-badge-foreground"
      aria-label={label}
    >
      {n}
    </span>
  ) : (
    <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-3">{n.toLocaleString('en-US')}</span>
  );

const Heading: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="mb-1 flex h-7 items-center px-2 pt-1 text-xs font-medium text-fg-3">{children}</p>
);

/**
 * The Contacts menu: one list of every way to narrow the directory. Everyone, external contacts and
 * agents first, then departments (sub-departments indented), teams and user groups. Choosing any of
 * them shows the same people list on the right.
 */
export const ContactsSidebarSection: React.FC = () => {
  const { currentUser, agents, teams, projects, users, contactsTab, setContactsTab } = useAchilles();
  const { canAccess, route } = useAccess();
  const hasWorkDirectory = currentUser.orgRole !== 'guest' && route('tasks') === 'api';
  const isGuest = currentUser.orgRole === 'guest';
  // Guests are refused departments (403), so they never ask. The directory is gated the same way.
  const showDepartments = !isGuest && canAccess('contacts.departments');
  const { data: departments = [] } = useDepartments({ enabled: showDepartments });
  const { data: directory = [] } = useDirectory({ enabled: !isGuest });
  const { forest, peopleCountById } = useDepartmentPeopleCounts(departments, directory);
  const showGroups = isContactsTabVisible('groups', isGuest, canAccess);
  const { data: groups = [] } = useUserGroups({ enabled: showGroups });
  const showExternal = isContactsTabVisible('external', isGuest, canAccess);
  const { data: external = [] } = useExternalContacts(undefined, { enabled: showExternal && canAccess('contacts') });
  const guestCollaboratorIds = useGuestCollaboratorIds();

  const store = useContactsStore();
  const tab = effectiveContactsTab(contactsTab, isGuest, canAccess);

  const agentCount = agents.filter(
    (a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)
  ).length;
  const everyoneCount = isGuest
    ? users.filter((u) => u.orgRole !== 'guest' && (!guestCollaboratorIds || guestCollaboratorIds.has(u.id))).length
    : directory.length;
  const incoming = external.filter((c) => c.direction === 'incoming' && c.status === 'pending').length;
  const activeTeamId = store.selectedTeamId ?? teams[0]?.id ?? null;
  const teamsDirectory = tab === 'teams' && store.teamsDirectory;
  const activeGroupId = store.selectedGroupId ?? groups[0]?.id ?? null;

  const go = (next: typeof contactsTab, patch: Partial<Parameters<typeof useContactsStore.setState>[0]> = {}) => () => {
    useContactsStore.setState({ chartOpen: false, ...patch });
    setContactsTab(next);
  };

  const renderDepartment = ({ department: dept, children }: DepartmentNode, nested: boolean): React.ReactNode => {
    const active = tab === 'org' && store.selectedDepartmentId === dept.id;
    return (
      <React.Fragment key={dept.id}>
        <button
          type="button"
          aria-current={active ? 'page' : undefined}
          onClick={go('org', { selectedDepartmentId: dept.id })}
          className={itemClass(active)}
        >
          {/* The branch line already marks a sub-department, so it shows an icon only when someone picked one. */}
          {(!nested || dept.icon || dept.color) && <EntityIcon visual={pickedVisual(DEPARTMENT_VISUAL, dept)} />}
          <span className="truncate">{dept.name}</span>
          <Count n={peopleCountById.get(dept.id) ?? 0} />
        </button>
        {children.length > 0 && (
          // The branch starts under the middle of the parent's icon and turns into each sub-department.
          <div className={cn('mt-0.5 space-y-0.5', nested ? 'ml-3' : 'ml-4')}>
            {children.map((child, i) => (
              <div key={child.department.id} className="relative pl-4">
                <span aria-hidden="true" className="absolute left-0 -top-0.5 h-[18px] w-3 rounded-bl-md border-b border-l border-fg-3/50" />
                {i < children.length - 1 && <span aria-hidden="true" className="absolute left-0 -top-0.5 bottom-0 border-l border-fg-3/50" />}
                {renderDepartment(child, true)}
              </div>
            ))}
          </div>
        )}
      </React.Fragment>
    );
  };

  const everyoneActive = tab === 'org' && !store.selectedDepartmentId;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
      <h2 className="sr-only">Contacts</h2>
      <nav aria-label="Contacts" className="flex-1 overflow-y-auto px-2 pt-1 pb-2 scroll-fade-y">
        <div className="mb-5 space-y-0.5">
          <button
            type="button"
            aria-current={everyoneActive ? 'page' : undefined}
            onClick={go('org', { selectedDepartmentId: null })}
            className={itemClass(everyoneActive)}
          >
            <Users className="h-4 w-4 shrink-0 opacity-80" />
            <span className="truncate">{isGuest ? 'Collaborators' : 'Everyone'}</span>
            <Count n={everyoneCount} />
          </button>
          {showExternal && (
            <button
              type="button"
              aria-current={tab === 'external' ? 'page' : undefined}
              onClick={go('external')}
              className={itemClass(tab === 'external')}
            >
              <Globe className="h-4 w-4 shrink-0 opacity-80" />
              <span className="truncate">External</span>
              {incoming > 0 ? (
                <Count n={incoming} alert label={`${incoming} waiting to connect`} />
              ) : (
                <Count n={external.length} />
              )}
            </button>
          )}
          {isContactsTabVisible('agents', isGuest, canAccess) && (
            <button
              type="button"
              aria-current={tab === 'agents' ? 'page' : undefined}
              onClick={go('agents')}
              className={itemClass(tab === 'agents')}
            >
              <Bot className="h-4 w-4 shrink-0 opacity-80" />
              <span className="truncate">AI agents</span>
              <Count n={agentCount} />
            </button>
          )}
        </div>

        {showDepartments && (forest.length > 1 || (forest[0]?.children.length ?? 0) > 0) && (
          <div className="mb-5">
            <Heading>Departments</Heading>
            {/* A single root is the organization itself, which Everyone already lists. */}
            <div className="space-y-0.5">{(forest.length === 1 ? forest[0].children : forest).map((node) => renderDepartment(node, false))}</div>
          </div>
        )}

        {isContactsTabVisible('teams', isGuest, canAccess) && (teams.length > 0 || hasWorkDirectory) && (
          <div className="mb-5">
            <Heading>Teams</Heading>
            <div className="space-y-0.5">
              {hasWorkDirectory && (
                <button type="button" aria-current={teamsDirectory ? 'page' : undefined}
                  className={itemClass(teamsDirectory)}
                  onClick={go('teams', { selectedTeamId: null, teamsDirectory: true })}>
                  <LayoutList className="h-4 w-4 shrink-0 opacity-80" />
                  <span className="truncate">Browse all teams</span>
                </button>
              )}
              {teams.map((team) => {
                const active = tab === 'teams' && !teamsDirectory && activeTeamId === team.id;
                return (
                  <button
                    key={team.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={go('teams', { selectedTeamId: team.id, teamsDirectory: false })}
                    className={itemClass(active)}
                  >
                    <TeamIcon name={team.name} id={team.id} />
                    <span className="truncate">{team.name}</span>
                    <Count n={teamMemberIds(team).length} />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {showGroups && groups.length > 0 && (
          <div>
            <Heading>Groups</Heading>
            <div className="space-y-0.5">
              {groups.map((group) => {
                const active = tab === 'groups' && activeGroupId === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={go('groups', { selectedGroupId: group.id })}
                    className={itemClass(active)}
                  >
                    <EntityIcon visual={pickedVisual(GROUP_VISUAL, group)} />
                    <span className="truncate">{group.name}</span>
                    <Count n={group.memberCount} />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </nav>
    </div>
  );
};
