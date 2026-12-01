import React, { useMemo, useState } from 'react';
import { Command } from 'cmdk';
import {
  BookOpen,
  CheckCircle2,
  CheckSquare,
  Mail,
  Search,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { canViewAsset } from '../../lib/permissions';
import { AssetIcon } from '../ui/AssetBadge';
import { Dialog, DialogContent } from '../ui/dialog';
import { GroupAvatar } from '../ui/GroupAvatar';
import { UserAvatar } from '../ui/UserAvatar';
import { formatTaskDueDate } from '../../lib/taskDates';

export const CommandPalette: React.FC = () => {
  const {
    searchOpen,
    setSearchOpen,
    currentUser,
    assets,
    spaces,
    teams,
    channels,
    tasks,
    approvals,
    users,
    emails,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
    openDmWithUser,
    openDocsSection,
    setCopilotOpen,
    sendCopilotPrompt,
  } = useAchilles();

  const [query, setQuery] = useState('');

  const handleOpenChange = (open: boolean) => {
    setSearchOpen(open);
    if (open) setQuery('');
  };

  const closeAnd = (fn: () => void) => {
    fn();
    setSearchOpen(false);
  };

  const unreadEmails = useMemo(() => emails.slice(0, 4), [emails]);
  const visibleAssets = useMemo(
    () => assets.filter((a) => canViewAsset(currentUser, a, spaces, teams)),
    [assets, currentUser, spaces, teams]
  );

  return (
    <Dialog open={searchOpen} onOpenChange={handleOpenChange}>
      <DialogContent
        alignTop
        showCloseButton={false}
        className="max-w-2xl p-0 overflow-hidden shadow-xl duration-100"
      >
        <Command
          label="Global Workspace Command Palette"
          className="flex flex-col w-full bg-popover text-popover-foreground"
        >
          <div className="flex items-center gap-2.5 px-4 h-12 border-b border-border">
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder="Search Docs, Sheets, Base, Chat, Mail, Contacts, Approvals, or PRD..."
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <span className="hidden sm:inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <ShieldCheck className="h-3.5 w-3.5" />
              Permission-Filtered
            </span>
          </div>

          <Command.List className="max-h-[54vh] overflow-y-auto p-2 space-y-1.5">
            <Command.Empty className="py-10 text-center text-sm text-muted-foreground">
              No matching records found within your permissions.
            </Command.Empty>

            {query.trim() && (
              <Command.Group
                heading="Copilot AI"
                className="px-1 py-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                <Command.Item
                  value={`ask-copilot-${query}`}
                  onSelect={() =>
                    closeAnd(() => {
                      setCopilotOpen(true);
                      sendCopilotPrompt(query);
                    })
                  }
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-left cursor-pointer transition-colors data-[selected=true]:bg-primary/10 data-[selected=true]:border-primary/35"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Sparkles className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground truncate">
                        Ask Copilot: &ldquo;{query}&rdquo;
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        Search and summarize across your authorized workspace files
                      </p>
                    </div>
                  </div>
                  <kbd className="text-[11px] font-mono font-semibold text-muted-foreground shrink-0">
                    ⌘J
                  </kbd>
                </Command.Item>
              </Command.Group>
            )}

            <Command.Group
              heading="Workspace Assets"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {visibleAssets.map((a) => (
                <Command.Item
                  key={a.id}
                  value={`${a.title} ${a.type} ${a.folder}`}
                  onSelect={() => closeAnd(() => openWorkspaceAsset(a.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <AssetIcon type={a.type} size="sm" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{a.title}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {a.type.toUpperCase()} · {a.folder}
                      </p>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-mono text-muted-foreground tabular-nums">
                    {a.updatedAt}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Chats & Groups"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {channels.map((c) => (
                <Command.Item
                  key={c.id}
                  value={`chat ${c.name} ${c.description}`}
                  onSelect={() => closeAnd(() => navigateToEntity('chat', c.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {c.kind === 'channel' ? (
                      <GroupAvatar name={c.name} id={c.id} isPrivate={c.private} size="xs" />
                    ) : (
                      <UserAvatar user={getUserById(c.dmUserId ?? 'u-jordan')} size="xs" showPresence />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{c.name}</p>
                      <p className="text-xs text-muted-foreground truncate">{c.description}</p>
                    </div>
                  </div>
                  {c.unread > 0 && (
                    <span className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground tabular-nums">
                      {c.unread}
                    </span>
                  )}
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Mail"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {unreadEmails.map((em) => (
                <Command.Item
                  key={em.id}
                  value={`mail ${em.subject} ${em.fromName} ${em.fromEmail}`}
                  onSelect={() => closeAnd(() => navigateToEntity('mail', em.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Mail className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{em.subject}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {em.fromName} &lt;{em.fromEmail}&gt;
                      </p>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-mono text-muted-foreground tabular-nums">
                    {em.timestamp}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Contacts"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {users.map((u) => (
                <Command.Item
                  key={u.id}
                  value={`contact ${u.name} ${u.role} ${u.departmentName} ${u.email}`}
                  onSelect={() => closeAnd(() => openDmWithUser(u.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <User className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {u.role} · {u.departmentName}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs text-muted-foreground">DM in Chat</span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Approvals & Tasks"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {approvals.map((ap) => (
                <Command.Item
                  key={ap.id}
                  value={`approval ${ap.code} ${ap.title} ${ap.category}`}
                  onSelect={() => closeAnd(() => navigateToEntity('approvals', ap.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2 className="h-4 w-4 text-amber-500 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">
                        {ap.code} — {ap.title}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {ap.status.toUpperCase()} · {ap.category}
                      </p>
                    </div>
                  </div>
                </Command.Item>
              ))}

              {tasks.slice(0, 5).map((t) => (
                <Command.Item
                  key={t.id}
                  value={`task ${t.title} ${t.sourceLabel}`}
                  onSelect={() => closeAnd(() => navigateToEntity('tasks'))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{t.title}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {t.sourceLabel} · {formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status, includeOverduePrefix: true })}
                      </p>
                    </div>
                  </div>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Requirements & Architecture"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              <Command.Item
                value="requirements.md product requirements prd document wave 1-5"
                onSelect={() => closeAnd(() => openDocsSection('requirements'))}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
              >
                <BookOpen className="h-4 w-4 text-primary shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    Open Product Requirements (REQUIREMENTS.md)
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    Full Bahasa Indonesia specification &amp; Wave 1–5 roadmap
                  </p>
                </div>
              </Command.Item>
              <Command.Item
                value="architecture.md system architecture rust monorepo"
                onSelect={() => closeAnd(() => openDocsSection('architecture'))}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
              >
                <BookOpen className="h-4 w-4 text-primary shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    Open System Architecture &amp; Monorepo (ARCHITECTURE.md)
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    Rust Modular Monolith, Mermaid diagrams &amp; ADR summary
                  </p>
                </div>
              </Command.Item>
            </Command.Group>
          </Command.List>

          <div className="px-4 py-2.5 border-t border-border bg-muted/40 flex items-center justify-between text-xs text-muted-foreground">
            <span>↑↓ Navigate · ↵ Open · Workspace Search</span>
            <kbd className="font-mono text-[11px]">ESC</kbd>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
};
