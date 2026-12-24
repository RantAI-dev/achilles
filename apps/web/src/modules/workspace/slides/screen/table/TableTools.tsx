/* The tools of a table: menus in the toolbar, and the same in the menu of a right press. */
import { useState, type ReactElement, type ReactNode } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { ChevronDown, Grid2x2, PaintBucket, PenLine, Table } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../../components/ui/menu';
import { cn } from '../../../../../lib/cn';
import { TOOLBAR_BUTTON, ToolbarTip } from '../../../docs/ToolbarButton';
import { SCHEME_NAMES } from '../../model/styleValues';
import { cssColor } from '../../stage/css';
import { Pick } from '../Pick';
import { Colors, COLOR_NAMES } from '../TextTools';
import type { Scope } from './area';
import { counted, type Place, type Side, type Tracks } from './commands';
import { useBack } from './useBack';
import type { Tables } from './useTables';

const SIDES: readonly (readonly [Side, Tracks])[] = [['above', 'row'], ['below', 'row'], ['left', 'column'], ['right', 'column']];
const SCOPES: readonly (readonly [Scope, string])[] = [['all', 'All borders'], ['outer', 'Outer borders'], ['inner', 'Inner borders'], ['none', 'No borders']];
const PLACES: readonly (readonly [Place, string])[] = [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']];
/** Widths of a line in EMU, by their points. */
const WIDTHS = [0.75, 1, 2.25, 3, 4.5, 6].map((points) => [String(points * 12_700), `${points} pt`] as const);

/** The theme's colours, as the slide shows them. */
function swatches({ tables, page }: { tables: Tables; page: string }) {
  const rules = tables.textRules({ page, notes: true });
  if (!rules) return [];
  return SCHEME_NAMES.map((c, at) => ({ c, name: COLOR_NAMES[at], css: cssColor(rules.run({}, { color: { value: { c } } }).color) }));
}

function StructureItems({ tables }: { tables: Tables }) {
  const { table } = tables;
  return (
    <>
      {SIDES.map(([side, what]) => {
        const { count } = tables.span(what);
        const many = count > 1 ? `${count} ${what}s` : what;
        return (
          <MenuItem key={side} disabled={!count} onClick={() => tables.insert(side)}>
            {`Insert ${many} ${side}`}
          </MenuItem>
        );
      })}
      <MenuSeparator />
      {(['row', 'column'] as const).map((what) => {
        const { count } = tables.span(what);
        return (
          <MenuItem key={what} disabled={!count} onClick={() => tables.remove(what)}>
            {`Delete ${count > 1 ? counted(count, what) : what}`}
          </MenuItem>
        );
      })}
      <MenuItem destructive onClick={tables.removeTable}>
        Delete table
      </MenuItem>
      <MenuSeparator />
      <MenuItem disabled={!tables.canMerge} onClick={tables.merge}>
        Merge cells
      </MenuItem>
      <MenuItem disabled={!tables.canUnmerge} onClick={tables.unmerge}>
        Unmerge cells
      </MenuItem>
      <MenuItem disabled={tables.bare} onClick={tables.header}>
        {table?.headerRow ? 'Remove header row' : 'Add header row'}
      </MenuItem>
    </>
  );
}

function BorderItems({ tables }: { tables: Tables }) {
  return SCOPES.map(([scope, name]) => (
    <MenuItem key={scope} disabled={scope === 'inner' && !tables.hasInner} onClick={() => tables.border(scope)}>
      {name}
    </MenuItem>
  ));
}

function More({ label, icon: Icon }: { label: string; icon: typeof Table }) {
  return (
    <ToolbarTip label={label}>
      <MenuTrigger render={<Button variant="ghost" size="sm" aria-label={label} className={cn(TOOLBAR_BUTTON, 'gap-0.5 px-1.5')} />}>
        <Icon aria-hidden="true" className="size-4" />
        <ChevronDown aria-hidden="true" className="size-3 opacity-60" />
      </MenuTrigger>
    </ToolbarTip>
  );
}

export function TableTools({ tables, page }: { tables: Tables; page: string }) {
  const theme = swatches({ tables, page });
  const { pen, setPen, place } = tables;
  const back = useBack(tables.home);
  return (
    <>
      <MenuRoot onOpenChange={back.onOpenChange}>
        <More label="Table" icon={Table} />
        <MenuContent side="bottom" align="start" aria-label="Table" finalFocus={back.finalFocus}>
          <StructureItems tables={tables} />
        </MenuContent>
      </MenuRoot>
      {/* A table with no cell has nothing to format. */}
      {!tables.bare && (
        <>
          <Colors
            label="Cell fill"
            icon={PaintBucket}
            current={null}
            theme={theme}
            onPick={(c) => tables.format({ fill: { type: 'solid', color: { c } } })}
            onNone={() => tables.format({ fill: null })}
            back={back}
          />
          <MenuRoot onOpenChange={back.onOpenChange}>
            <More label="Borders" icon={Grid2x2} />
            <MenuContent side="bottom" align="start" aria-label="Borders" finalFocus={back.finalFocus}>
              <BorderItems tables={tables} />
            </MenuContent>
          </MenuRoot>
          <Colors
            label="Border colour"
            icon={PenLine}
            current={theme.find(({ c }) => c === pen.color)?.css ?? pen.color}
            theme={theme}
            onPick={(color) => setPen({ ...pen, color })}
          />
          <Pick label="Border width" shown={WIDTHS.find(([width]) => Number(width) === pen.width)![1]} value={String(pen.width)} options={WIDTHS} onPick={(width) => setPen({ ...pen, width: Number(width) })} />
          <Pick
            label="Vertical place"
            shown={PLACES.find(([value]) => value === place)?.[1] ?? '-'}
            value={place ?? ''}
            options={PLACES}
            onPick={(value) => tables.format({ vAlign: value as Place })}
            back={back}
          />
        </>
      )}
    </>
  );
}

/** Wraps the slide: a right press on a cell opens the menu, a press beside every table does not. */
export function TableMenuArea({ tables, page, children }: { tables: Tables; page: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  // A menu that lost its table does not come back with it.
  if (open && !tables.table) setOpen(false);
  return (
    <ContextMenu.Root open={open} onOpenChange={setOpen}>
      <ContextMenu.Trigger render={<div style={{ display: 'contents' }} />}>{children as ReactElement}</ContextMenu.Trigger>
      <MenuContent aria-label="Table">
        <StructureItems tables={tables} />
        {!tables.bare && (
          <>
            <MenuSeparator />
            <div className="grid grid-cols-6 gap-0.5">
              {open &&
                tables.table &&
                swatches({ tables, page }).map(({ c, name, css }) => (
                  <MenuItem key={c} aria-label={`Fill ${name}`} className="justify-center p-1" onClick={() => tables.format({ fill: { type: 'solid', color: { c } } })}>
                    <span aria-hidden="true" className="size-4 rounded-sm border border-border" style={{ background: css }} />
                  </MenuItem>
                ))}
            </div>
            <MenuItem onClick={() => tables.format({ fill: null })}>No fill</MenuItem>
            <MenuSeparator />
            <BorderItems tables={tables} />
            <MenuSeparator />
            {PLACES.map(([value, name]) => (
              <MenuItem key={value} onClick={() => tables.format({ vAlign: value })}>
                {`Text at the ${name.toLowerCase()}`}
              </MenuItem>
            ))}
          </>
        )}
      </MenuContent>
    </ContextMenu.Root>
  );
}
