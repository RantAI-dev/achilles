import React from 'react';
import { Building2, Cpu, FileSearch, KeyRound, MessagesSquare, ShieldAlert, UserCog, Users, UsersRound } from 'lucide-react';
import { ADMIN_TABS } from '../../api/access';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';

const SECURITY_ITEMS = [
  { id: 'dlp', label: 'Security & DLP', Icon: ShieldAlert },
  { id: 'sso', label: 'SSO & Directory Sync', Icon: KeyRound },
  { id: 'ai_gov', label: 'AI Governance', Icon: Cpu },
  { id: 'audit', label: 'Audit Logs', Icon: FileSearch },
] as const;

export const AdminSidebarSection: React.FC = () => {
  const { teams, adminTab, setAdminTab } = useAchilles();
  const { canAccess } = useAccess();

  const showTeams = canAccess('admin.teams');
  const showUsers = canAccess('admin.users');
  const showDepartments = canAccess('admin.departments');
  const showGroups = canAccess('admin.groups');
  const showChats = canAccess('admin.chats');
  const visibleSecurityItems = SECURITY_ITEMS.filter((item) => canAccess(`admin.${item.id}`));
  const activeTab = canAccess(`admin.${adminTab}`)
    ? adminTab
    : (ADMIN_TABS.find((t) => canAccess(`admin.${t}`)) ?? null);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="h-14 px-4 flex items-center justify-between shrink-0">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">Admin</h2>
      </div>

      <div className="flex-1 px-2 pb-2 overflow-y-auto scroll-fade-y">
        {(showTeams || showUsers || showDepartments || showGroups || showChats) && (
          <>
            <p className="px-2 pt-2 mb-1.5 text-xs font-medium text-fg-3">
              Organization
            </p>
            <div className="space-y-0.5 mb-4">
              {showTeams && (
                <button
                  type="button"
                  onClick={() => setAdminTab('teams')}
                  className={`w-full h-8 flex items-center justify-between gap-2 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === 'teams'
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Users className="h-4 w-4 opacity-75 shrink-0" />
                    <span className="truncate">Teams &amp; Spaces</span>
                  </span>
                  <span className="text-xs text-fg-3 tabular-nums shrink-0">
                    {teams.length}
                  </span>
                </button>
              )}
              {showUsers && (
                <button
                  type="button"
                  onClick={() => setAdminTab('users')}
                  className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === 'users'
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <UserCog className="h-4 w-4 opacity-75 shrink-0" />
                  <span className="truncate">Users</span>
                </button>
              )}
              {showDepartments && (
                <button
                  type="button"
                  onClick={() => setAdminTab('departments')}
                  className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === 'departments'
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <Building2 className="h-4 w-4 opacity-75 shrink-0" />
                  <span className="truncate">Departments</span>
                </button>
              )}
              {showGroups && (
                <button
                  type="button"
                  onClick={() => setAdminTab('groups')}
                  className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === 'groups'
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <UsersRound className="h-4 w-4 opacity-75 shrink-0" />
                  <span className="truncate">User Groups</span>
                </button>
              )}
              {showChats && (
                <button
                  type="button"
                  onClick={() => setAdminTab('chats')}
                  className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === 'chats'
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <MessagesSquare className="h-4 w-4 opacity-75 shrink-0" />
                  <span className="truncate">Chats</span>
                </button>
              )}
            </div>
          </>
        )}

        {visibleSecurityItems.length > 0 && (
          <>
            <p className="px-2 pt-2 mb-1.5 text-xs font-medium text-fg-3">
              Security &amp; Controls
            </p>
            <div className="space-y-0.5">
              {visibleSecurityItems.map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setAdminTab(id)}
                  className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    activeTab === id
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <Icon className="h-4 w-4 opacity-75" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
