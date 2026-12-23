import React, { useMemo, useRef, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  Activity,
  Archive,
  Bot,
  Building2,
  CheckCircle2,
  Clock,
  Database,
  FileEdit,
  Flag,
  Inbox,
  Lock,
  Send,
  Star,
  Table2,
  Users,
  XCircle,
} from 'lucide-react';
import { MeetingsSidebarSection } from './MeetingsSidebarSection';
import { CalendarSidebarSection } from '../../modules/calendar/CalendarSidebarSection';
import { WorkspaceSidebarSection } from './WorkspaceSidebarSection';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import type { MailFolder } from '../../types/achilles';
import { ChatSidebarSection } from '../../modules/chat/ChatSidebarSection';
import { ContactsSidebarSection } from '../../modules/contacts/ContactsSidebarSection';
import { AdminSidebarSection } from './AdminSidebarSection';
import { SidebarSectionAddButton } from './SidebarSectionAddButton';
import { useEditorAsset } from '../../modules/workspace/drive/useEditorAsset';
import { isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import { TasksSidebarSection } from '../../modules/tasks/TasksSidebarSection';
import { useHasModuleMenu } from './moduleMenus';
import { useShellModules } from './useShellModules';
import { AgentAvatar } from '../ui/AgentAvatar';
import { Button } from '../ui/button';
import { SearchInput } from '../ui/SearchInput';
import { Tooltip } from '../ui/tooltip';
import { useSidebarWidth } from './sidebarWidth';
import {
  canViewAgent,
  canViewApproval,
  canViewEmail,
  getAllowedAgentVisibilities,
  isApprovalPendingForUser,
} from '../../lib/permissions';

export const ContextSidebar: React.FC<{
  className?: string;
  sheet?: boolean;
  /** The phone's drawer closes on this tap and unmounts the sidebar, so it shows the dialog itself. */
  onNewSpace?: () => void;
}> = ({ className, sheet = false, onNewSpace }) => {
  const {
    activeModule: liveModule,
    sidebarOpen,
    // Mail
    emails,
    mailFolder,
    setMailFolder,
    openDocsSection,
    // Workspace & Spaces
    activeAssetId,
    // Base contextual tables
    baseRecords,
    baseAccounts,
    baseMilestones,
    baseCustomTables,
    activeBaseTableId,
    setActiveBaseTableId,
    activeBaseViewMode,
    setActiveBaseViewMode,
    addBaseCustomTable,
    // Tasks & Teams
    organization,
    currentUser,
    teams,
    projects,
    // Approvals
    approvalsFilter,
    setApprovalsFilter,
    approvals,
    selectedApprovalId,
    // Agents
    agents,
    activeAgentId,
    activeAgentsView,
    openAgent,
    openAgentsDirectory,
    setAgentDialogOpen,
    // Global
    openWorkspaceAsset,
  } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const hasModuleMenu = useHasModuleMenu();
  const open = (sidebarOpen || sheet) && hasModuleMenu(liveModule) && shellModules.includes(liveModule);
  // While the frame slides shut, keep showing the section it was showing instead of going blank.
  const shownRef = useRef(liveModule);
  const everOpen = useRef(false);
  if (open) {
    shownRef.current = liveModule;
    everOpen.current = true;
  }
  const activeModule = shownRef.current;
  const sidebarSize = useSidebarWidth();
  const [baseTableSearch, setBaseTableSearch] = useState('');
  const [addingBaseTable, setAddingBaseTable] = useState(false);
  const [newBaseTableName, setNewBaseTableName] = useState('');

  // The open Base as the page beside it reads it: the title and the rights come from the server.
  const { opened } = useEditorAsset(activeModule === 'workspace' ? activeAssetId : null);
  const openedBase = opened?.asset.type === 'base' ? opened : null;

  // The Approvals sidebar's archive Base, picked the way ApprovalsModule picks it: the
  // active (selected, else first viewable) approval's named Base by id, else the first
  // Base the server lists. The sidebar is always mounted, so the reads run only while
  // its Approvals section is on screen.
  const viewableForArchive = approvals.filter((a) => canViewApproval(currentUser, a));
  const archiveCandidateId =
    (
      viewableForArchive.find((a) => a.id === selectedApprovalId) ?? viewableForArchive[0]
    )?.archiveBaseId ?? null;
  const approvalsOnScreen = open && liveModule === 'approvals';
  const archiveQuery = useWorkspaceAsset(archiveCandidateId, {
    enabled: approvalsOnScreen && Boolean(archiveCandidateId),
  });
  const firstBaseQuery = useRecentWorkspaceAssets(
    { kind: ['base'] },
    { enabled: approvalsOnScreen && !archiveCandidateId }
  );
  // Like ApprovalsModule: a named Base that the server refuses shows no archive at all —
  // the first-listed fallback applies only when no approval names a Base.
  const archiveAsset = archiveCandidateId
    ? archiveQuery.data && !isRefused(archiveQuery.error)
      ? archiveQuery.data
      : undefined
    : firstBaseQuery.assets[0];
  const canOpenArchive = Boolean(archiveAsset);
  const archivePending = archiveCandidateId
    ? archiveQuery.isPending && archiveQuery.fetchStatus !== 'idle'
    : firstBaseQuery.isPending;
  const archiveError = archiveCandidateId
    ? Boolean(archiveQuery.error && !isRefused(archiveQuery.error))
    : Boolean(firstBaseQuery.error && !isRefused(firstBaseQuery.error));

  const viewableAgents = useMemo(
    () => agents.filter((a) => canViewAgent(currentUser, a, teams, projects)),
    [agents, currentUser, teams, projects]
  );

  const canCreateAgentHere = useMemo(
    () => getAllowedAgentVisibilities(currentUser, teams).length > 0,
    [currentUser, teams]
  );

  // Nothing to slide shut if the menu was never shown (for example when no module is available).
  if (!everOpen.current) return null;

  const userEmails = emails.filter((e) => canViewEmail(currentUser, e));
  const mailCounts: Record<MailFolder, number> = {
    inbox: userEmails.filter((e) => e.folder === 'inbox' && e.unread).length,
    starred: userEmails.filter((e) => e.starred).length,
    sent: userEmails.filter((e) => e.folder === 'sent').length,
    drafts: userEmails.filter((e) => e.folder === 'drafts').length,
    archive: userEmails.filter((e) => e.folder === 'archive').length,
  };

  return (
    <div
      inert={!open}
      style={{ '--sbw': open && !sidebarSize.collapsing ? `${sidebarSize.width}px` : '0px', '--sbw-open': `${sidebarSize.width}px` } as React.CSSProperties}
      className={`h-full shrink-0 w-[var(--sbw)] overflow-hidden ${sidebarSize.resizing && !sidebarSize.collapsing ? '' : 'transition-[width] duration-[240ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none'} ${className ?? ''}`}
    >
    <aside
      className={`w-[var(--sbw-open)] max-md:w-full h-full bg-sidebar border-r border-sidebar-border flex flex-col overflow-hidden transition-opacity duration-200 ease-out motion-reduce:transition-none ${open ? 'opacity-100' : 'opacity-0'}`}
    >
      {/* LARK MESSENGER CHAT SIDEBAR */}
      {activeModule === 'chat' && <ChatSidebarSection />}

      {/* MAIL SIDEBAR */}
      {activeModule === 'mail' && (
        <div className="flex flex-col h-full overflow-hidden">
          {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
          <h2 className="sr-only">Mail</h2>

          <div className="flex-1 flex flex-col px-2 pt-1 pb-2 overflow-y-auto scroll-fade-y">
            <p className="px-2 pt-2 mb-1.5 text-xs font-medium text-fg-3">
              Folders
            </p>
            <div className="space-y-0.5 mb-5">
              {(
                [
                  { id: 'inbox', label: 'Inbox', Icon: Inbox },
                  { id: 'starred', label: 'Starred', Icon: Star },
                  { id: 'sent', label: 'Sent', Icon: Send },
                  { id: 'drafts', label: 'Drafts', Icon: FileEdit },
                  { id: 'archive', label: 'Archive', Icon: Archive },
                ] as { id: MailFolder; label: string; Icon: React.FC<{ className?: string }> }[]
              ).map(({ id, label, Icon }) => {
                const active = mailFolder === id;
                const count = mailCounts[id];
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMailFolder(id)}
                    className={`w-full h-8 flex items-center justify-between rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-brand-soft text-brand-text font-medium'
                        : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="h-4 w-4 opacity-80" />
                      <span>{label}</span>
                    </span>
                    {count > 0 && (
                      <span
                        className={`text-xs tabular-nums ${
                          id === 'inbox'
                            ? 'rounded-full bg-brand-soft text-brand-text px-1.5 py-0.5 text-[11px] font-semibold'
                            : 'text-muted-foreground'
                        }`}
                      >
                        <NumberFlow value={count} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-auto pt-3 border-t border-sidebar-border px-2 flex items-center justify-between text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 truncate">
                <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
                <span className="truncate">Connected: {organization.domain}</span>
              </span>
              {canAccess('docs') && (
                <button
                  type="button"
                  onClick={() => openDocsSection('requirements', 'Email')}
                  className="text-muted-foreground hover:text-foreground hover:underline shrink-0 cursor-pointer"
                >
                  Spec
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CALENDAR SIDEBAR */}
      {activeModule === 'calendar' && <CalendarSidebarSection live={liveModule === 'calendar'} />}

      {/* MEETINGS SIDEBAR */}
      {activeModule === 'meetings' && <MeetingsSidebarSection />}

      {/* WORKSPACE SIDEBAR */}
      {activeModule === 'workspace' && openedBase && canAccess('workspace.base') && (() => {
        const baseId = openedBase.asset.id;
        const initCount = baseRecords.filter((r) => r.tableId === baseId).length;
        const accCount = baseAccounts.filter((a) => a.baseAssetId === baseId).length;
        const msCount = baseMilestones.filter((m) => m.baseAssetId === baseId).length;
        const customTablesForBase = baseCustomTables.filter((t) => t.baseAssetId === baseId);

        const allTables = [
          { id: 'initiatives', name: 'Initiatives', count: initCount, Icon: Table2 },
          { id: 'accounts', name: 'Accounts', count: accCount, Icon: Building2 },
          { id: 'milestones', name: 'Milestones', count: msCount, Icon: Flag },
          ...customTablesForBase.map((ct) => ({
            id: ct.id,
            name: ct.name,
            count: ct.rows.length,
            Icon: Table2,
          })),
        ];

        const q = baseTableSearch.trim().toLowerCase();
        const visibleTables = q
          ? allTables.filter((t) => t.name.toLowerCase().includes(q))
          : allTables;

        const canEditBase = openedBase.rights.canEdit;

        const handleCreateCustomTable = (e: React.FormEvent) => {
          e.preventDefault();
          if (!newBaseTableName.trim()) return;
          addBaseCustomTable(baseId, newBaseTableName);
          setNewBaseTableName('');
          setAddingBaseTable(false);
        };

        return (
          <div className="flex flex-col h-full overflow-hidden">
            {/* Contextual Header: Base Title */}
            <div className="h-14 px-4 flex items-center justify-between gap-2 shrink-0">
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground truncate">
                {openedBase.asset.title}
              </h2>
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0">
                <Database className="h-3 w-3" />
                Base
              </span>
            </div>

            {/* Search Tables */}
            <div className="px-3 pt-3 pb-2 shrink-0">
              <SearchInput
                size="sm"
                value={baseTableSearch}
                onChange={setBaseTableSearch}
                placeholder="Search tables..."
              />
            </div>

            {/* Tables List */}
            <div className="flex-1 px-2 pb-2 overflow-y-auto scroll-fade-y">
              <div className="px-2 pt-2 mb-1.5 flex items-center justify-between text-xs font-medium text-fg-3">
                <div className="flex items-center gap-1.5">
                  <span>Tables</span>
                  <span className="tabular-nums">{allTables.length}</span>
                </div>
                {canEditBase && (
                  <SidebarSectionAddButton
                    tooltip="New Table"
                    opensInline
                    onClick={() => setAddingBaseTable(true)}
                  />
                )}
              </div>

              <div className="space-y-0.5">
                {addingBaseTable && canEditBase && (
                  <form
                    onSubmit={handleCreateCustomTable}
                    className="mb-1.5 rounded-md border border-border bg-card p-2 space-y-2"
                  >
                    <input
                      type="text"
                      autoFocus
                      value={newBaseTableName}
                      onChange={(e) => setNewBaseTableName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setAddingBaseTable(false);
                          setNewBaseTableName('');
                        }
                      }}
                      placeholder="Table name (e.g. QA Cases)..."
                      className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-keep-sheet
                        className="h-7 text-xs"
                        onClick={() => {
                          setAddingBaseTable(false);
                          setNewBaseTableName('');
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={!newBaseTableName.trim()}
                      >
                        Create
                      </Button>
                    </div>
                  </form>
                )}

                {visibleTables.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                    No tables match &ldquo;{baseTableSearch}&rdquo;.
                  </p>
                ) : (
                  visibleTables.map(({ id, name, count, Icon }) => {
                    const isActive = activeBaseTableId === id && activeBaseViewMode === 'table';
                    const isSelectedTable = activeBaseTableId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setActiveBaseTableId(id);
                          setActiveBaseViewMode('table');
                        }}
                        className={`w-full h-8 flex items-center justify-between gap-2 rounded-md px-2.5 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.98] ${
                          isActive
                            ? 'bg-brand-soft text-brand-text font-medium'
                            : isSelectedTable
                              ? 'bg-muted/70 text-foreground font-medium'
                              : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Icon
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isActive ? 'text-brand-text' : 'text-fg-3'
                            }`}
                          />
                          <span className="truncate text-[13px]">{name}</span>
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] tabular-nums shrink-0 ${
                            isActive
                              ? 'bg-brand-soft-2 text-brand-text'
                              : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {activeModule === 'workspace' && !(openedBase && canAccess('workspace.base')) && (
        <WorkspaceSidebarSection onNewSpace={onNewSpace} />
      )}

      {/* TASKS SIDEBAR */}
      {activeModule === 'tasks' && <TasksSidebarSection />}

      {/* APPROVALS SIDEBAR */}
      {activeModule === 'approvals' && (() => {
        const viewableApprovals = approvals.filter((a) => canViewApproval(currentUser, a));
        return (
          <div className="flex flex-col h-full overflow-hidden">
            {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
            <h2 className="sr-only">Requests</h2>

            <div className="flex-1 px-2 pt-1 pb-2 overflow-y-auto scroll-fade-y">
              <p className="px-2 pt-2 mb-1.5 text-xs font-medium text-fg-3">
                Queues
              </p>
              <div className="space-y-0.5 mb-5">
                {(
                  [
                    {
                      id: 'pending',
                      label: 'Pending My Approval',
                      count: viewableApprovals.filter((a) => isApprovalPendingForUser(currentUser, a)).length,
                      Icon: Clock,
                    },
                    {
                      id: 'approved',
                      label: 'Approved',
                      count: viewableApprovals.filter((a) => a.status === 'approved').length,
                      Icon: CheckCircle2,
                    },
                    {
                      id: 'rejected',
                      label: 'Rejected',
                      count: viewableApprovals.filter((a) => a.status === 'rejected').length,
                      Icon: XCircle,
                    },
                    {
                      id: 'all',
                      label: 'All Requests',
                      count: viewableApprovals.length,
                      Icon: Inbox,
                    },
                  ] as const
                ).map(({ id, label, count, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setApprovalsFilter(id)}
                    className={`w-full h-8 flex items-center justify-between rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      approvalsFilter === id
                        ? 'bg-brand-soft text-brand-text font-medium'
                        : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Icon className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    <span className="text-xs tabular-nums shrink-0">{count}</span>
                  </button>
                ))}
              </div>

              {(() => {
                return (
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <Database className="h-4 w-4 text-primary" />
                      <span>Base Archive</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                      Every decision is synced to Chat cards and logged in Base.
                    </p>
                    {archivePending ? (
                      <p
                        role="status"
                        aria-label="Loading archive Base"
                        className="mt-2 text-[11px] text-muted-foreground/80"
                      >
                        Loading archive…
                      </p>
                    ) : archiveAsset && canOpenArchive && canAccess('workspace') ? (
                      <button
                        type="button"
                        onClick={() => openWorkspaceAsset(archiveAsset.id)}
                        className="mt-2.5 text-xs font-semibold text-primary hover:underline cursor-pointer"
                      >
                        Open Archive in Base →
                      </button>
                    ) : archiveError ? (
                      <p className="mt-2 text-[11px] text-muted-foreground/80">
                        Couldn’t load the archive.
                      </p>
                    ) : (
                      <p className="mt-2 text-[11px] text-muted-foreground/80">
                        Archive access is restricted.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        );
      })()}

      {/* CONTACTS SIDEBAR */}
      {activeModule === 'contacts' && <ContactsSidebarSection />}

      {/* ADMIN SIDEBAR */}
      {activeModule === 'admin' && <AdminSidebarSection />}

      {/* AGENTS SIDEBAR */}
      {activeModule === 'agents' && (
        <div className="flex flex-col h-full overflow-hidden">
          {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
          <h2 className="sr-only">Agents</h2>

          <div className="flex-1 overflow-y-auto scroll-fade-y p-2 space-y-4">
            <div className="space-y-0.5">
              {(
                [
                  { id: 'directory', label: 'All Agents', Icon: Bot, count: viewableAgents.length },
                  ...(currentUser.orgRole !== 'guest'
                    ? [
                        {
                          id: 'my-agents' as const,
                          label: 'My Personal',
                          Icon: Lock,
                          count: viewableAgents.filter((a) => a.visibility === 'personal').length,
                        },
                        {
                          id: 'team-org' as const,
                          label: 'Team & Org',
                          Icon: Users,
                          count: viewableAgents.filter((a) => a.visibility !== 'personal').length,
                        },
                        {
                          id: 'audit' as const,
                          label: 'Activity',
                          Icon: Activity,
                          count: undefined,
                        },
                      ]
                    : []),
                ] satisfies {
                  id: 'directory' | 'my-agents' | 'team-org' | 'audit';
                  label: string;
                  Icon: React.ComponentType<{ className?: string }>;
                  count?: number;
                }[]
              ).map(({ id, label, Icon, count }) => {
                const active = !activeAgentId && activeAgentsView === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => openAgentsDirectory(id)}
                    className={`w-full h-8 flex items-center justify-between gap-2 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-brand-soft text-brand-text font-medium'
                        : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    {count !== undefined && (
                      <span className="text-xs text-fg-3 tabular-nums shrink-0">
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="pt-3 border-t border-sidebar-border/80 space-y-0.5">
              <div className="px-2 pt-2 mb-1.5 flex items-center justify-between text-xs font-medium text-fg-3">
                <div className="flex items-center gap-1.5">
                  <span>Available</span>
                  <span className="tabular-nums">{viewableAgents.length}</span>
                </div>
                {canCreateAgentHere && (
                  <SidebarSectionAddButton
                    tooltip="New Agent"
                    onClick={() => setAgentDialogOpen(true)}
                  />
                )}
              </div>
              {viewableAgents.map((ag) => {
                const active = activeAgentId === ag.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => openAgent(ag.id, 'playground')}
                    className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-brand-soft text-foreground'
                        : 'hover:bg-sidebar-accent text-foreground'
                    }`}
                  >
                    <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className={`text-xs truncate ${
                            active ? 'font-medium text-brand-text' : 'font-medium text-foreground'
                          }`}
                        >
                          {ag.name}
                        </span>
                        {ag.status !== 'published' && (
                          <Tooltip content={ag.status === 'paused' ? 'Paused' : 'Draft'}>
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0"
                              aria-label={ag.status === 'paused' ? 'Paused' : 'Draft'}
                            />
                          </Tooltip>
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        @{ag.handle}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </aside>
    </div>
  );
};
