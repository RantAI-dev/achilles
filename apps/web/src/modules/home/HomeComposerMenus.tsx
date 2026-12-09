import React, { useMemo } from 'react';
import { Menu } from '@base-ui/react/menu';
import { History, Plus, Trash2 } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { canViewAgent } from '../../lib/permissions';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import type { CopilotScope } from '../../types/achilles';

export const SCOPE_OPTIONS: { id: CopilotScope; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'files', label: 'Files' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'comms', label: 'Chat & Mail' },
];

const POPUP =
  'rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] motion-reduce:transition-none';

export function useViewableAgents() {
  const { agents, currentUser, teams, projects, homeSelectedAgentId } = useAchilles();
  const list = useMemo(
    () => agents.filter((a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)),
    [agents, currentUser, teams, projects]
  );
  const selected = useMemo(() => list.find((a) => a.id === homeSelectedAgentId) ?? null, [list, homeSelectedAgentId]);
  return { list, selected };
}

/** The suggestion-chip look shared by the chips above the Home composer. */
export const HOME_CHIP =
  'h-7 shrink-0 inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-muted px-3 text-[12.5px] font-medium text-fg-2 outline-none transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-brand-soft-2 hover:text-foreground active:scale-[0.97] data-[popup-open]:bg-brand-soft-2 data-[popup-open]:text-foreground cursor-pointer focus-visible:ring-2 focus-visible:ring-ring';

interface HistoryMenuProps {
  align: 'start' | 'end';
  /** icon: ghost icon button with a tooltip. card: bordered label button. ghost: label button.
   *  chip: a suggestion chip ("Recent chats") that opens upward from above the Home composer. */
  variant: 'icon' | 'card' | 'ghost' | 'chip';
  sessions: { id: string; title: string; updatedAt: string; messageCount: number }[];
  activeId?: string;
  emptyText: string;
  onNew: () => void;
  onSelect: (id: string, messageCount: number) => void;
  onDelete: (id: string) => void;
}

export const HistoryMenu: React.FC<HistoryMenuProps> = ({ align, variant, sessions: allSessions, activeId, emptyText, onNew, onSelect, onDelete }) => {
  // On Home the empty draft session would show up as a second "New chat" under the New chat action.
  const sessions = variant === 'chip' ? allSessions.filter((s) => s.messageCount > 0) : allSessions;
  const trigger = (
    <Menu.Trigger
      aria-label="Conversation history"
      className={
        variant === 'chip'
          ? HOME_CHIP
          : variant === 'icon'
          ? 'size-8 rounded-lg text-fg-2 hover:bg-hover hover:text-foreground inline-flex items-center justify-center outline-none transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring'
          : variant === 'card'
            ? 'h-8 px-2.5 rounded-lg border border-border bg-card text-xs font-medium text-foreground hover:bg-accent inline-flex items-center gap-1.5 transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer'
            : cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'text-muted-foreground gap-1.5')
      }
    >
      <History className={variant === 'icon' ? 'h-4 w-4' : 'h-3.5 w-3.5 text-muted-foreground'} />
      {variant === 'chip' ? <span>Recent chats</span> : variant !== 'icon' && <span>History</span>}
    </Menu.Trigger>
  );
  return (
    <Menu.Root>
      {variant === 'icon' ? <Tooltip content="Copilot history" side="top">{trigger}</Tooltip> : trigger}
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align={align} side={variant === 'chip' ? 'top' : 'bottom'} className="z-50">
          <Menu.Popup className={cn(POPUP, 'w-72')}>
            <Menu.Item
              onClick={onNew}
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Plus className="h-4 w-4" />
              <span>New chat</span>
            </Menu.Item>
            <div className="my-1 border-t border-border" />
            <div className="max-h-64 overflow-y-auto space-y-0.5">
              {sessions.length === 0 ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">{emptyText}</p>
              ) : (
                sessions.map((s) => {
                  const isActive = s.id === activeId;
                  return (
                    <div
                      key={s.id}
                      className={cn(
                        'group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors',
                        isActive ? 'bg-accent/80' : 'hover:bg-accent/60'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelect(s.id, s.messageCount)}
                        className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                      >
                        <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', isActive ? 'bg-primary' : 'bg-transparent')} />
                        <div className="min-w-0 flex-1">
                          <p className={cn('text-sm truncate text-foreground', isActive ? 'font-semibold' : 'font-medium')}>{s.title}</p>
                          <p className="text-xs text-muted-foreground tabular-nums">{s.updatedAt}</p>
                        </div>
                      </button>
                      <Tooltip content="Delete chat" side="right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDelete(s.id);
                          }}
                          aria-label={`Delete ${s.title}`}
                          className="p-1.5 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-background hover:text-destructive transition-[opacity,color,background-color] duration-150 cursor-pointer shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                    </div>
                  );
                })
              )}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
