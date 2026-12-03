import React from 'react';
import { Bot, Building2, ChevronRight, Globe, Users, UsersRound } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { canViewAgent } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import type { ContactsTab } from '../../store/types';
import { effectiveContactsTab, isContactsTabVisible } from './contactsAccess';

export const ContactsSidebarSection: React.FC = () => {
  const {
    currentUser,
    agents,
    teams,
    projects,
    contactsTab,
    setContactsTab,
    departments,
    selectedDepartmentId,
    setSelectedDepartmentId,
  } = useAchilles();
  const { canAccess } = useAccess();

  const isGuest = currentUser.orgRole === 'guest';
  const effectiveTab = effectiveContactsTab(contactsTab, isGuest, canAccess);
  const viewablePublishedAgentsCount = agents.filter(
    (a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)
  ).length;

  const allTabs: {
    id: ContactsTab;
    label: string;
    Icon: typeof Users;
    count?: number;
  }[] = [
    {
      id: 'org',
      label: isGuest ? 'Collaborators' : 'Org Chart',
      Icon: isGuest ? Users : Building2,
    },
    { id: 'teams', label: 'Teams', Icon: Users },
    { id: 'groups', label: 'User Groups', Icon: UsersRound },
    { id: 'external', label: 'External Contacts', Icon: Globe },
    { id: 'agents', label: 'AI Agents', Icon: Bot, count: viewablePublishedAgentsCount },
  ];

  const directoryTabs = allTabs.filter((tab) =>
    isContactsTabVisible(tab.id, isGuest, canAccess)
  );

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
        <h2 className="text-base font-semibold text-foreground">Contacts</h2>
      </div>

      <div className="flex-1 p-3 pb-20 overflow-y-auto">
        <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">Directory</p>
        <div className="space-y-0.5 mb-5">
          {directoryTabs.map(({ id, label, Icon, count }) => (
            <button
              key={id}
              type="button"
              onClick={() => setContactsTab(id)}
              className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                effectiveTab === id
                  ? 'bg-primary/10 text-primary font-semibold'
                  : 'text-foreground hover:bg-sidebar-accent'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Icon className="h-4 w-4 opacity-75 shrink-0" />
                <span className="truncate">{label}</span>
              </span>
              {typeof count === 'number' && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
                  {count}
                </span>
              )}
            </button>
          ))}
        </div>

        {!isGuest && effectiveTab === 'org' && canAccess('contacts.departments') && (
          <>
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">Departments</p>
            <div className="space-y-0.5">
              {departments.map((dept) => {
                const isChild = Boolean(dept.parentId);
                const isGrandChild = Boolean(
                  dept.parentId && departments.find((p) => p.id === dept.parentId)?.parentId
                );
                return (
                  <button
                    key={dept.id}
                    type="button"
                    onClick={() => setSelectedDepartmentId(dept.id)}
                    className={`w-full h-9 flex items-center justify-between rounded-md pr-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      isGrandChild ? 'pl-8' : isChild ? 'pl-5' : 'pl-3'
                    } ${
                      selectedDepartmentId === dept.id
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      <ChevronRight className="h-3.5 w-3.5 opacity-50 shrink-0" />
                      <span className="truncate">{dept.name}</span>
                    </span>
                    <span className="text-xs font-mono text-muted-foreground tabular-nums">
                      {dept.memberCount}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
