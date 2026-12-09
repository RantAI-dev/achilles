import React from 'react';
import { Menu } from '@base-ui/react/menu';
import { ArrowRight, Bot, Check, Lock, Sparkles } from 'lucide-react';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import { SCOPE_OPTIONS, useViewableAgents } from './HomeComposerMenus';

const POPUP =
  'w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 motion-reduce:transition-none';
const ITEM =
  'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-foreground cursor-pointer outline-none data-[highlighted]:bg-hover';
const LABEL = 'px-2.5 pb-1 pt-1.5 text-[11px] font-medium text-fg-3';

/**
 * One icon button for who the composer asks (Copilot or an agent) and where Copilot looks. The
 * icon is the chosen agent; a dot marks a narrowed search. The access note sits in the menu
 * because it explains the choice and is not a control of its own.
 */
export const ComposerAskMenu: React.FC = () => {
  const { copilotScope, setCopilotScope, setHomeSelectedAgentId, openAgentsDirectory } = useAchilles();
  const { list, selected } = useViewableAgents();
  const scope = SCOPE_OPTIONS.find((o) => o.id === copilotScope) ?? SCOPE_OPTIONS[0];
  const narrowed = !selected && scope.id !== 'all';
  const summary = selected ? `@${selected.handle}` : `Copilot · ${scope.id === 'all' ? 'Everything' : scope.label}`;

  return (
    <Menu.Root>
      <Tooltip content={summary} side="top">
        <Menu.Trigger
          aria-label={`Ask: ${summary}`}
          className="relative grid size-8 place-items-center rounded-lg text-fg-2 outline-none transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover hover:text-foreground active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring data-[popup-open]:bg-hover"
        >
          {selected ? (
            <AgentAvatar icon={selected.icon} tone={selected.accentTone} size="xs" className="h-5 w-5" />
          ) : (
            <Bot className="h-[18px] w-[18px] text-ai" />
          )}
          {narrowed && (
            <span aria-hidden="true" className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-ai shadow-[0_0_0_2px_var(--card)]" />
          )}
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner side="top" sideOffset={6} align="start" className="z-50">
          <Menu.Popup className={POPUP}>
            <Menu.Group>
              <Menu.GroupLabel className={LABEL}>Ask</Menu.GroupLabel>
              <Menu.Item onClick={() => setHomeSelectedAgentId(null)} className={ITEM}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-ai-soft text-ai">
                    <Sparkles className="h-3 w-3" />
                  </span>
                  <span className="truncate font-medium">Achilles Copilot</span>
                </span>
                {!selected && <Check className="h-3.5 w-3.5 shrink-0" />}
              </Menu.Item>
              <div className="max-h-48 overflow-y-auto">
                {list.map((ag) => (
                  <Menu.Item key={ag.id} onClick={() => setHomeSelectedAgentId(ag.id)} className={ITEM}>
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                      <span className="truncate">{ag.name}</span>
                    </span>
                    {selected?.id === ag.id && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </Menu.Item>
                ))}
              </div>
              <Menu.Item onClick={() => openAgentsDirectory('directory')} className={cn(ITEM, 'text-fg-2')}>
                <span>Browse agents</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Menu.Item>
            </Menu.Group>
            {!selected && (
              <>
                <Menu.Separator className="my-1 h-px bg-border" />
                <Menu.Group>
                  <Menu.GroupLabel className={LABEL}>Search in</Menu.GroupLabel>
                  {SCOPE_OPTIONS.map((opt) => (
                    <Menu.Item key={opt.id} onClick={() => setCopilotScope(opt.id)} className={ITEM}>
                      <span>{opt.id === 'all' ? 'Everything' : opt.label}</span>
                      {opt.id === copilotScope && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </Menu.Item>
                  ))}
                </Menu.Group>
              </>
            )}
            <Menu.Separator className="my-1 h-px bg-border" />
            <p className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] text-fg-3">
              <Lock className="h-3 w-3 shrink-0" />
              Only files and spaces you can open
            </p>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
