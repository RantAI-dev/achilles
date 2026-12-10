import React, { useLayoutEffect, useRef, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { AchillesLogo } from '../ui/AchillesLogo';
import { MotionConfig, Reorder } from 'motion/react';
import { useConversations } from '../../modules/chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';
import { Tooltip } from '../ui/tooltip';
import { ProfileMenu } from './ProfileMenu';
import { RailAppsMenu } from './RailAppsMenu';
import { DEFAULT_RAIL_ORDER, RAIL_ITEMS, type RailItem } from './railItems';
import { mergeShownOrder, moduleAfterHiding, moveShownApp, useRailPrefs } from './railPrefs';
import { useModuleMenu } from './useModuleMenu';
import { useShellModules } from './useShellModules';

const numberFormat = new Intl.NumberFormat('en-US');

/**
 * Icon-only module rail on the canvas: the mark on top (also the module-menu toggle), Home, the
 * user's apps (drag to reorder; the Apps menu or a right-click hides, shows and reorders them),
 * Admin and the one profile entry at the bottom.
 */
export const AppRail: React.FC = () => {
  const {
    appMode,
    activeModule,
    setActiveModule,
    setAppMode,
    setHomeInConversation,
    unreadMailCount,
    currentUser,
  } = useAchilles();
  const shellModules = useShellModules();
  // The mark doubles as the module-menu toggle wherever a module menu exists; on Home it goes home.
  const menu = useModuleMenu();
  const { data: conversations = [] } = useConversations();
  const unreadChatCount = conversations.reduce((sum, c) => sum + c.unreadCount, 0);

  const showAdmin = shellModules.includes('admin');
  const rail = useRailPrefs(currentUser.id, DEFAULT_RAIL_ORDER.filter((id) => shellModules.includes(id)));
  const [appsOpen, setAppsOpen] = useState(false);
  // A drag that ends on an icon must not also open that module.
  const draggingRef = useRef(false);
  const railRef = useRef<HTMLElement>(null);
  // Alt+Arrow reorder: the icon keeps focus after it moves, and the new place is announced.
  const focusIdRef = useRef<ModuleId | null>(null);
  const [announcement, setAnnouncement] = useState('');
  useLayoutEffect(() => {
    const id = focusIdRef.current;
    if (!id) return;
    focusIdRef.current = null;
    railRef.current?.querySelector<HTMLElement>(`[data-rail-app="${id}"]`)?.focus();
  });

  const moveByKey = (id: ModuleId, delta: number) => {
    const next = moveShownApp(rail.shown, id, delta);
    if (!next) return;
    focusIdRef.current = id;
    rail.setOrder(mergeShownOrder(rail.order, rail.hidden, next));
    setAnnouncement(`${RAIL_ITEMS[id].label} moved to position ${next.indexOf(id) + 1} of ${next.length}`);
  };

  // Hiding the open app would leave its page open with nothing lit in the rail, so leave it.
  const menuRail: typeof rail = {
    ...rail,
    setShown: (id, show) => {
      rail.setShown(id, show);
      if (show || appMode !== 'prototype' || activeModule !== id) return;
      const target = moduleAfterHiding(id, shellModules, rail.shown);
      if (!target) return;
      setActiveModule(target);
      if (target === 'home') setHomeInConversation(false);
    },
  };

  // Only unread messages earn a rail badge; open tasks and approvals are counted in their module menu.
  const getUnread = (id: ModuleId): number => {
    if (id === 'chat') return unreadChatCount;
    if (id === 'mail') return unreadMailCount;
    return 0;
  };

  const goHome = () => {
    if (shellModules.length === 0) return;
    setAppMode('prototype');
    if (shellModules.includes('home')) {
      setActiveModule('home');
      setHomeInConversation(false);
    } else {
      setActiveModule(shellModules[0]);
    }
  };

  const renderNavItem = ({ id, label, Icon }: RailItem, reorderable = false) => {
    const active = appMode === 'prototype' && activeModule === id;
    const unread = getUnread(id);
    return (
      <Tooltip key={id} content={label} side="right" sideOffset={4}>
        <button
          type="button"
          onClick={() => {
            if (!draggingRef.current) setActiveModule(id);
          }}
          data-rail-app={id}
          onKeyDown={
            reorderable
              ? (e) => {
                  // Alt alone: Ctrl+Alt+Up/Down is an OS shortcut on GNOME and some Windows drivers.
                  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                  e.preventDefault();
                  moveByKey(id, e.key === 'ArrowUp' ? -1 : 1);
                }
              : undefined
          }
          aria-keyshortcuts={reorderable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
          aria-label={unread > 0 ? `${label}, ${numberFormat.format(unread)} unread` : label}
          aria-current={active ? 'page' : undefined}
          className="group h-10 w-11 shrink-0 grid place-items-center rounded-xl outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className={`relative h-9 w-10 grid place-items-center rounded-[10px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.94] ${
              active
                ? 'bg-rail-on text-brand-text'
                : 'text-fg-2 group-hover:bg-canvas-hover group-hover:text-foreground'
            }`}
          >
            <Icon className="h-5 w-5" />
            {unread > 0 && (
              <span
                aria-hidden="true"
                className="absolute top-px left-[23px] h-4 min-w-[18px] px-[5px] grid place-items-center rounded-full bg-badge text-badge-foreground text-[10px] font-semibold leading-none tabular-nums shadow-[0_0_0_2px_var(--canvas)]"
              >
                {numberFormat.format(unread)}
              </span>
            )}
          </span>
        </button>
      </Tooltip>
    );
  };

  return (
    <aside ref={railRef} className="w-[60px] shrink-0 h-full flex flex-col items-center gap-1 pb-2 bg-canvas select-none z-20">
      <div className="h-12 w-full shrink-0 grid place-items-center">
        {menu.hasMenu ? (
          <Tooltip content={menu.label} side="right" sideOffset={4}>
            <button
              type="button"
              onClick={menu.toggle}
              aria-label={menu.label}
              aria-pressed={menu.open}
              className="group relative h-8 w-8 rounded-[9px] transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-95 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              <span
                aria-hidden="true"
                className="absolute inset-0 grid place-items-center transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-0 group-hover:scale-90 group-focus-visible:opacity-0 motion-reduce:transition-none"
              >
                <AchillesLogo className="w-7" />
              </span>
              <span
                aria-hidden="true"
                className="absolute inset-0 grid place-items-center rounded-[9px] bg-canvas-hover text-foreground opacity-0 scale-90 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-hover:scale-100 group-focus-visible:opacity-100 group-focus-visible:scale-100 motion-reduce:transition-none"
              >
                <PanelLeft className="h-4 w-4" />
              </span>
            </button>
          </Tooltip>
        ) : (
          <Tooltip content="RantAI Achilles" side="right" sideOffset={4}>
            <button
              type="button"
              onClick={goHome}
              aria-label="Achilles Home"
              className="h-8 w-8 grid place-items-center rounded-[9px] transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:-translate-y-px active:scale-95 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              <AchillesLogo className="w-7" />
            </button>
          </Tooltip>
        )}
      </div>

      <nav
        aria-label="Primary navigation"
        onContextMenu={(e) => {
          if (rail.order.length === 0) return;
          e.preventDefault();
          setAppsOpen(true);
        }}
        className="flex-1 min-h-0 w-full flex flex-col items-center gap-1 overflow-y-auto overflow-x-hidden [scrollbar-width:none]"
      >
        {shellModules.includes('home') && renderNavItem(RAIL_ITEMS.home)}
        <MotionConfig reducedMotion="user">
          <Reorder.Group
            as="div"
            axis="y"
            values={rail.shown}
            onReorder={(next) => rail.setOrder(mergeShownOrder(rail.order, rail.hidden, next))}
            className="flex flex-col items-center gap-1"
          >
            {rail.shown.map((id) => (
              <Reorder.Item
                key={id}
                as="div"
                value={id}
                onDragStart={() => {
                  draggingRef.current = true;
                }}
                onDragEnd={() => {
                  window.setTimeout(() => {
                    draggingRef.current = false;
                  }, 0);
                }}
                whileDrag={{ scale: 1.08, zIndex: 1 }}
                className="relative cursor-grab active:cursor-grabbing"
              >
                {renderNavItem(RAIL_ITEMS[id], true)}
              </Reorder.Item>
            ))}
          </Reorder.Group>
        </MotionConfig>
        {rail.order.length > 0 && (
          <RailAppsMenu
            open={appsOpen}
            onOpenChange={setAppsOpen}
            rail={menuRail}
            onOpenApp={(id) => {
              setAppMode('prototype');
              setActiveModule(id);
            }}
            hiddenUnread={[...rail.hidden].some((id) => getUnread(id) > 0)}
            anchor={railRef}
          />
        )}
        <div className="flex-1 min-h-2" />
        {showAdmin && renderNavItem(RAIL_ITEMS.admin)}
      </nav>

      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      <ProfileMenu />
    </aside>
  );
};
