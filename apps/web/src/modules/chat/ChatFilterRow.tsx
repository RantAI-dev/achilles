import React, { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, Folder, ListFilter, Pencil, Plus } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../components/ui/menu';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import type { ChatFilter } from './chatHelpers';
import type { ChatFolder } from './state/chatFolders';

const FILTERS: ReadonlyArray<{ value: ChatFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'groups', label: 'Groups' },
  { value: 'dms', label: 'DMs' },
];

const CHIP_CLASS =
  'h-7 shrink-0 cursor-pointer rounded-lg px-2 text-[13px] font-medium transition-colors duration-150 max-md:h-10 max-md:rounded-full max-md:px-[10.5px] max-md:text-[15px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';
const CHIP_ON = 'bg-muted text-foreground';
const CHIP_OFF =
  'text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/60 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground';
const ICON_CHIP = 'inline-flex w-7 items-center justify-center px-0 max-md:w-10 max-md:px-0';

type Chip =
  | { kind: 'filter'; key: string; filter: (typeof FILTERS)[number] }
  | { kind: 'folder'; key: string; folder: ChatFolder };

interface ChatFilterRowProps {
  filter: ChatFilter;
  folders: readonly ChatFolder[];
  activeFolder: ChatFolder | null;
  onFilter: (filter: ChatFilter) => void;
  onFolder: (id: string) => void;
  onEditFolder: (folder: ChatFolder) => void;
  onNewFolder: () => void;
}

/**
 * The filters and folders on one line. Chips that do not fit move, in order, into a menu at the end
 * of the line, which also holds New folder. The chosen chip always stays on the line.
 */
export const ChatFilterRow: React.FC<ChatFilterRowProps> = ({
  filter,
  folders,
  activeFolder,
  onFilter,
  onFolder,
  onEditFolder,
  onNewFolder,
}) => {
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [shownKeys, setShownKeys] = useState<ReadonlySet<string> | null>(null);

  const chips: Chip[] = [
    ...FILTERS.map((f) => ({ kind: 'filter' as const, key: `filter:${f.value}`, filter: f })),
    ...folders.map((folder) => ({ kind: 'folder' as const, key: `folder:${folder.id}`, folder })),
  ];
  const activeKey = activeFolder ? `folder:${activeFolder.id}` : `filter:${filter}`;
  const chipKeys = chips.map((c) => c.key).join('|');
  // A rename changes a chip's width without changing its key, so the names re-run the fit too.
  const chipNames = folders.map((f) => f.name).join('\n');

  // Fits chips against a hidden copy of the whole line, again whenever the sidebar's width changes.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const keys = chipKeys.split('|');
    const fit = () => {
      const widths = Array.from(measure.children).map((el) => (el as HTMLElement).offsetWidth);
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const shown = fitChips(row.clientWidth, widths, gap, keys.indexOf(activeKey));
      setShownKeys(new Set(shown.map((i) => keys[i])));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => observer.disconnect();
  }, [chipKeys, chipNames, activeKey]);

  // Until the first measure every chip shows; the layout effect corrects it before paint.
  const visible = shownKeys ? chips.filter((c) => shownKeys.has(c.key)) : chips;
  const hidden = chips.filter((c) => !visible.includes(c));
  const hiddenFilters = FILTERS.filter((f) => hidden.some((c) => c.key === `filter:${f.value}`));
  const hiddenFolders = folders.filter((f) => hidden.some((c) => c.key === `folder:${f.id}`));

  const renderChip = (chip: Chip, live: boolean) => {
    const on = chip.key === activeKey;
    if (chip.kind === 'filter') {
      return (
        <button
          key={chip.key}
          type="button"
          data-chip-key={live ? chip.key : undefined}
          aria-pressed={live ? on : undefined}
          onClick={live ? () => onFilter(chip.filter.value) : undefined}
          className={cn(CHIP_CLASS, on ? CHIP_ON : CHIP_OFF)}
        >
          {chip.filter.label}
        </button>
      );
    }
    const { folder } = chip;
    return (
      <span key={chip.key} className={cn('inline-flex min-w-0 shrink-0 rounded-lg transition-colors duration-150 max-md:rounded-full', on && 'bg-muted')}>
        <button
          type="button"
          data-chip-key={live ? chip.key : undefined}
          aria-pressed={live ? on : undefined}
          onClick={live ? () => onFolder(folder.id) : undefined}
          className={cn(CHIP_CLASS, 'min-w-0 max-w-32 truncate', on ? 'pr-1 text-foreground max-md:pr-1' : CHIP_OFF)}
        >
          {folder.name}
        </button>
        {on && (
          <button
            type="button"
            aria-label={`Edit folder ${folder.name}`}
            title="Edit folder"
            onClick={live ? () => onEditFolder(folder) : undefined}
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/5 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:w-10 max-md:rounded-full"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
      </span>
    );
  };

  return (
    <div className="relative">
      {/* Every chip once, at its real size (the chosen one with its pencil), then + and More. */}
      <div
        ref={measureRef}
        aria-hidden="true"
        inert
        className="pointer-events-none invisible absolute left-0 top-0 flex gap-x-px max-md:gap-x-0.5"
      >
        {chips.map((chip) => renderChip(chip, false))}
        <span className={cn(CHIP_CLASS, ICON_CHIP)} />
        <span className={cn(CHIP_CLASS, ICON_CHIP)} />
      </div>

      <div
        ref={rowRef}
        role="group"
        aria-label="Filter conversations"
        className="flex min-w-0 gap-x-px overflow-hidden max-md:gap-x-0.5"
      >
        {visible.map((chip) => renderChip(chip, true))}
        {hidden.length === 0 ? (
          <Tooltip content="New folder">
            <button type="button" data-chip-end aria-label="New folder" onClick={onNewFolder} className={cn(CHIP_CLASS, CHIP_OFF, ICON_CHIP)}>
              <Plus className="h-4 w-4" />
            </button>
          </Tooltip>
        ) : (
          <MenuRoot>
            <Tooltip content="More">
              <MenuTrigger
                data-chip-end
                aria-label={moreLabel(hiddenFilters.length, hiddenFolders.length)}
                className={cn(CHIP_CLASS, CHIP_OFF, ICON_CHIP, 'data-[popup-open]:bg-muted data-[popup-open]:text-foreground')}
              >
                <ChevronDown className="h-4 w-4" />
              </MenuTrigger>
            </Tooltip>
            <MenuContent side="bottom" align="end" sideOffset={4} className="max-w-64">
              {hiddenFilters.map((f) => (
                <MenuItem key={f.value} onClick={() => onFilter(f.value)}>
                  <ListFilter className="h-4 w-4 shrink-0 text-muted-foreground" />
                  {f.label}
                </MenuItem>
              ))}
              {hiddenFilters.length > 0 && hiddenFolders.length > 0 && <MenuSeparator />}
              {hiddenFolders.map((folder) => (
                <MenuItem key={folder.id} onClick={() => onFolder(folder.id)}>
                  <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{folder.name}</span>
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem onClick={onNewFolder}>
                <Plus className="h-4 w-4 shrink-0 text-muted-foreground" />
                New folder
              </MenuItem>
            </MenuContent>
          </MenuRoot>
        )}
      </div>
    </div>
  );
};

/** Names what the More menu holds, for a screen reader: "More: 2 filters and 1 folder". */
export function moreLabel(filters: number, folders: number): string {
  const part = (n: number, one: string) => (n === 0 ? '' : `${n} ${n === 1 ? one : `${one}s`}`);
  const parts = [part(filters, 'filter'), part(folders, 'folder')].filter(Boolean);
  return `More: ${parts.join(' and ')}`;
}

/** The control focus should land on after a folder dialog closes: `key`'s chip, else the line's end. */
export function chipFocusTarget(root: HTMLElement | null, key: string | null): HTMLElement | null {
  if (!root) return null;
  const chip = key ? root.querySelector<HTMLElement>(`[data-chip-key="${CSS.escape(key)}"]`) : null;
  return chip ?? root.querySelector<HTMLElement>('[data-chip-end]');
}

/**
 * Which chips fit on the line, by index. `widths` lists every chip, then + and More. With every
 * chip shown the line ends in +; otherwise it ends in More, the `pinned` chip (the chosen one)
 * keeps its place first, and the rest fill the line in order.
 */
export function fitChips(available: number, widths: readonly number[], gap: number, pinned: number): number[] {
  const chips = widths.slice(0, -2);
  const [plus = 0, more = 0] = widths.slice(-2);
  const total = chips.reduce((sum, w) => sum + w + gap, 0);
  if (total + plus <= available) return chips.map((_, i) => i);
  let used = more + (pinned >= 0 ? chips[pinned] + gap : 0);
  const shown = pinned >= 0 ? [pinned] : [];
  for (let i = 0; i < chips.length; i += 1) {
    if (i === pinned) continue;
    if (used + chips[i] + gap > available) break;
    used += chips[i] + gap;
    shown.push(i);
  }
  return shown.sort((a, b) => a - b);
}
