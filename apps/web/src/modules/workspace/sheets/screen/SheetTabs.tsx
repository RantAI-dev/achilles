/** The tabs under the grid, in the ARIA tabs pattern, with everything that changes a sheet. */
import { EllipsisVertical, EyeOff, Plus } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { MenuItem } from '../../../../components/ui/menu';
import { toneClass } from '../../../../lib/calendarTone';
import { cn } from '../../../../lib/cn';
import type { SheetTab } from '../model/types';
import type { Controller } from './controller';
import { DeleteSheetDialog } from './DeleteSheetDialog';
import { PointMenu, type MenuAt } from './PointMenu';
import { RenameField } from './RenameField';
import { sheetCommands } from './sheetCommands';
import { toneOf } from './sheetPresence';
import { SheetMenu } from './SheetMenu';
import { useForSheet } from './useForSheet';

export const tabId = (prefix: string, sheet: string) => `${prefix}-tab-${sheet}`;

/** What is open for the shown sheet. */
type Open = { menu: MenuAt } | { deleting: SheetTab };

export function SheetTabs({ controller, prefix }: { controller: Controller; prefix: string }) {
  const [open, setOpen] = useForSheet<Open>(controller);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [hiddenAt, setHiddenAt] = useState<MenuAt | null>(null);
  const options = useRef<HTMLButtonElement>(null);
  const hidden = useRef<HTMLButtonElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const focus = useRef<string | null>(null);
  /** The chosen entry opens something that takes the focus itself. */
  const moved = useRef(false);
  const dragged = useRef<string | null>(null);
  const commands = sheetCommands(controller);
  const { tabs, sheetId, readOnly, callout } = controller;
  const hiddenSheets = readOnly ? [] : commands.hidden();
  const present = (sheet: string) => [...controller.peers.values()].filter((place) => place.sheet === sheet);

  useLayoutEffect(() => {
    if (focus.current === null) return;
    buttons.current.get(focus.current)?.focus();
    focus.current = null;
  });

  const choose = (sheet: string) => controller.choose(sheet);

  const keyDown = (event: KeyboardEvent, index: number) => {
    const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      const tab = tabs[(to + tabs.length) % tabs.length];
      focus.current = tab.id;
      choose(tab.id);
      buttons.current.get(tab.id)?.focus();
    } else if (event.key === 'F2' && !readOnly) {
      event.preventDefault();
      setRenaming(tabs[index].id);
    }
  };

  const showMenu = (at: MenuAt) => {
    moved.current = false;
    setOpen({ menu: at });
  };
  if (readOnly && hiddenAt) setHiddenAt(null);
  const returnFocus = (to: HTMLElement | null) => () => (moved.current || !to ? false : to);

  const menu = open && 'menu' in open ? open.menu : null;
  const deleting = open && 'deleting' in open ? open.deleting : null;
  const index = tabs.findIndex((tab) => tab.id === sheetId);
  const target = tabs[index];
  const here = (run: () => void) => void (controller.sheetId === target.id && run());

  return (
    <div className="relative flex items-center gap-1 border-t border-border px-2 py-1">
      {callout?.place === 'tabs' && (
        <p role="alert" className="absolute bottom-full left-2 z-20 mb-1 rounded-md border border-border bg-popover px-2 py-1 text-xs text-destructive shadow-md">
          {callout.text}
        </p>
      )}
      {!readOnly && (
        <Button variant="ghost" size="iconSm" aria-label="Add sheet" onClick={commands.add}>
          <Plus className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
      <div role="tablist" aria-label="Sheets" className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map((tab, at) =>
          renaming === tab.id && !readOnly ? (
            <RenameField
              key={tab.id}
              name={tab.name}
              onDone={(name, back) => {
                setRenaming(null);
                if (back) focus.current = tab.id;
                if (name !== null && name !== tab.name) commands.rename(tab.id, name);
              }}
              onGone={(typed) => {
                setRenaming((now) => (now === tab.id ? null : now));
                controller.fieldGone(tab.id, 'new name', typed && typed !== tab.name ? typed : null);
              }}
            />
          ) : (
            <button
              key={tab.id}
              ref={(element) => {
                if (element) buttons.current.set(tab.id, element);
                else buttons.current.delete(tab.id);
              }}
              id={tabId(prefix, tab.id)}
              type="button"
              role="tab"
              aria-selected={tab.id === sheetId}
              tabIndex={tab.id === sheetId ? 0 : -1}
              draggable={!readOnly}
              className={cn(
                'whitespace-nowrap rounded-md border-b-2 border-transparent px-3 py-1 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                tab.id === sheetId && 'bg-secondary font-medium text-foreground',
              )}
              style={tab.color ? { borderBottomColor: tab.color } : undefined}
              // The field being typed in keeps the focus while a reference is fetched from elsewhere.
              onMouseDown={(event) => controller.editing.keepsAcrossSheets() && event.preventDefault()}
              onClick={() => choose(tab.id)}
              onDoubleClick={() => !readOnly && setRenaming(tab.id)}
              onKeyDown={(event) => keyDown(event, at)}
              onContextMenu={(event) => {
                if (readOnly) return;
                event.preventDefault();
                choose(tab.id);
                if (controller.sheetId === tab.id) showMenu({ x: event.clientX, y: event.clientY });
              }}
              onDragStart={(event) => {
                dragged.current = tab.id;
                event.dataTransfer.setData('text/plain', tab.id);
              }}
              onDragOver={(event) => dragged.current !== null && event.preventDefault()}
              onDragEnd={() => (dragged.current = null)}
              onDrop={(event) => {
                event.preventDefault();
                const from = dragged.current;
                dragged.current = null;
                if (from !== null && from !== tab.id && !readOnly) commands.moveTo(from, tab.id);
              }}
            >
              {tab.name}
              {present(tab.id).map((place) => (
                <span key={place.connId} title={place.name} className={cn('ml-1 inline-block h-2 w-2 rounded-full bg-[var(--ce-bar)]', toneClass(toneOf(place.userId)))}>
                  <span className="sr-only">{place.name} is here</span>
                </span>
              ))}
            </button>
          ),
        )}
      </div>
      {!readOnly && (
        <Button
          ref={options}
          variant="ghost"
          size="iconSm"
          aria-label="Sheet options"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          onClick={(event) => showMenu(event.currentTarget)}
        >
          <EllipsisVertical className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
      {hiddenSheets.length > 0 && (
        <Button
          ref={hidden}
          variant="ghost"
          size="iconSm"
          aria-label="Hidden sheets"
          aria-haspopup="menu"
          aria-expanded={hiddenAt !== null}
          onClick={(event) => {
            moved.current = false;
            setHiddenAt(event.currentTarget);
          }}
        >
          <EyeOff className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
      {hiddenAt && !readOnly && (
        <PointMenu label="Hidden sheets" at={hiddenAt} onClose={() => setHiddenAt(null)} returnFocus={returnFocus(options.current)}>
          {hiddenSheets.map((sheet) => (
            <MenuItem key={sheet.id} onClick={() => commands.show(sheet.id)}>
              Show {sheet.name}
            </MenuItem>
          ))}
        </PointMenu>
      )}
      {menu && target && (
        <SheetMenu
          at={menu}
          // An entry that opened a dialog has put that in the menu's place.
          onClose={() => !moved.current && setOpen(null)}
          returnFocus={returnFocus(options.current)}
          canMoveLeft={index > 0}
          canMoveRight={index < tabs.length - 1}
          onRename={() =>
            here(() => {
              moved.current = true;
              setOpen(null);
              setRenaming(target.id);
            })
          }
          onDelete={() =>
            here(() => {
              moved.current = true;
              setOpen({ deleting: target });
            })
          }
          onDuplicate={() => here(() => commands.duplicate(target.id, target.name))}
          onMove={(by) => here(() => commands.moveTo(target.id, tabs[index + by].id))}
          onHide={() => here(() => commands.hide(target.id))}
          onColor={(color) => here(() => commands.colour(target.id, color))}
        />
      )}
      {deleting && (
        <DeleteSheetDialog
          name={deleting.name}
          returnTo={options}
          onCancel={() => setOpen(null)}
          onDelete={() => {
            setOpen(null);
            if (controller.sheetId === deleting.id) commands.remove(deleting.id);
          }}
        />
      )}
    </div>
  );
}
