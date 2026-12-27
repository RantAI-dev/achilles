import React from 'react';
import { ChevronsDownUp, ChevronsUpDown, Plus } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { formatHour, formatShortDate } from '../../lib/schedule';
import { FOLD_HEIGHT, foldLabel, type FoldEdge, type HourScale } from './hourScale';
import type { useSlotKeys } from './useSlotKeys';

const LABEL =
  'absolute inset-x-0 top-0 -translate-y-1/2 px-2 flex items-center text-[11px] leading-4 text-muted-foreground tabular-nums select-none';

/**
 * The hour labels of a day or week grid. A folded run of off-hours is one short row that opens
 * on a click; an open run keeps a small fold button at its edge with working hours.
 */
export const HourLabels: React.FC<{
  scale: HourScale;
  hasSecondaryTz: boolean;
  formatSecondaryHour: (hour: number) => string;
  onToggleFold: (edge: FoldEdge) => void;
  /** The current hour when today is on screen and its hour is open, else null. */
  nowHour: number | null;
}> = ({ scale, hasSecondaryTz, formatSecondaryHour, onToggleFold, nowHour }) => {
  const { workStartHour, workEndHour } = scale;
  // Folds stop at whole hours (see buildHourScale).
  const start = Math.floor(workStartHour);
  const end = Math.ceil(workEndHour);
  const canFoldEarly = !scale.early && workEndHour > workStartHour && start > 0;
  const canFoldLate = !scale.late && workEndHour > workStartHour && end < 24;
  const column = React.useRef<HTMLDivElement>(null);
  // Show and Fold swap places, so focus follows to the other one instead of dropping to <body>.
  const toggle = (edge: FoldEdge) => {
    onToggleFold(edge);
    requestAnimationFrame(() => column.current?.querySelector<HTMLElement>(`[data-fold-toggle="${edge}"]`)?.focus());
  };
  return (
    <div ref={column} className="group/hours sticky left-0 max-md:z-[25] border-r border-border bg-background">
      {scale.rows.map((row) =>
        row.kind === 'fold' && row.fold ? (
          <Tooltip key={`fold-${row.fold.edge}`} content={`Show ${foldLabel(row.fold)}`} side="right">
            <button
              type="button"
              aria-label={`Show ${foldLabel(row.fold)}`}
              aria-expanded={false}
              data-fold-toggle={row.fold.edge}
              onClick={() => toggle(row.fold!.edge)}
              style={{ height: `${FOLD_HEIGHT}px` }}
              className="flex w-full items-center justify-end gap-0.5 whitespace-nowrap px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ChevronsUpDown className="h-3 w-3 shrink-0" />
              {String(row.fold.from).padStart(2, '0')}–{String(row.fold.to).padStart(2, '0')}
            </button>
          </Tooltip>
        ) : (
          <div
            key={row.hour}
            style={{ height: `${row.heightPx}px` }}
            className="relative"
          >
            {/* Each label sits on its hour line. The grid's top edge has no room for one, the folded row
                above already ends with its hour, and the now pill replaces a label it would cover. */}
            {row.hour > (scale.early?.to ?? 0) && !(nowHour !== null && Math.abs(scale.y(row.hour) - scale.y(nowHour)) < 17) && (
              <span className={`${LABEL} ${hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'}`}>
                {hasSecondaryTz && <span className="opacity-65">{formatSecondaryHour(row.hour)}</span>}
                <span>{formatHour(row.hour)}</span>
              </span>
            )}
          </div>
        )
      )}
      {nowHour !== null && (
        <span
          data-now-pill
          style={{ top: `${Math.min(Math.max(scale.y(nowHour), 9), scale.totalPx - 9)}px` }}
          className="pointer-events-none absolute right-1 z-10 -translate-y-1/2 rounded-[5px] bg-foreground px-[5px] text-[11px] font-semibold leading-[18px] tabular-nums text-background"
        >
          {formatHour(Math.floor(nowHour * 60) / 60)}
        </span>
      )}
      {canFoldEarly && (
        <FoldButton label={`Fold ${foldLabel({ edge: 'early', from: 0, to: start })}`} edge="early" top={scale.y(start) - 22} onClick={() => toggle('early')} />
      )}
      {canFoldLate && (
        <FoldButton label={`Fold ${foldLabel({ edge: 'late', from: end, to: 24 })}`} edge="late" top={scale.y(end) + 22} onClick={() => toggle('late')} />
      )}
    </div>
  );
};

/**
 * Shows only while the hour column is hovered or the button has focus, so the open grid stays
 * quiet. On focus it scrolls clear of the sticky day header, so its focus ring can be seen.
 */
const FoldButton: React.FC<{ label: string; edge: FoldEdge; top: number; onClick: () => void }> = ({ label, edge, top, onClick }) => (
  <Tooltip content={label} side="right">
    <button
      type="button"
      aria-label={label}
      aria-expanded={true}
      data-fold-toggle={edge}
      onClick={onClick}
      onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: 'nearest' })}
      style={{ top: `${top}px`, scrollMarginTop: 'calc(var(--cal-sticky-header-height, 64px) + 8px)', scrollMarginBottom: '8px' }}
      className="absolute left-1.5 grid h-5 w-5 place-items-center rounded-md text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 group-hover/hours:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
    >
      <ChevronsDownUp className="h-3 w-3" />
    </button>
  </Tooltip>
);

/** The clickable hour slots of one day column; a folded run is one cell that opens the run. */
export const HourSlots: React.FC<{
  scale: HourScale;
  dateIso: string;
  variant: 'day' | 'week';
  slotKeys: ReturnType<typeof useSlotKeys>;
  onCreate: (dateIso: string, hour: number) => void;
  onToggleFold: (edge: FoldEdge) => void;
  /** Starts a drag that drafts a range (see useRangeDrag); absent where a slot only opens the form. */
  onSlotPointerDown?: (e: React.PointerEvent<HTMLElement>, dateIso: string) => void;
  /** True for the click a finished drag leaves behind. */
  isDragClick?: () => boolean;
}> = ({ scale, dateIso, variant, slotKeys, onCreate, onToggleFold, onSlotPointerDown, isDragClick }) => (
  <>
    {scale.rows.map((row) => {
      if (row.kind === 'fold' && row.fold) {
        const fold = row.fold;
        return (
          <button
            key={`fold-${fold.edge}`}
            type="button"
            tabIndex={-1}
            aria-label={`Show ${foldLabel(fold)}`}
            onClick={() => onToggleFold(fold.edge)}
            style={{ height: `${FOLD_HEIGHT}px` }}
            data-hour-fold={fold.edge}
            className="block w-full border-b border-border/70 transition-colors duration-150 hover:bg-hover cursor-pointer"
          />
        );
      }
      const h = row.hour;
      const slotKey = `${dateIso}T${h}`;
      return (
        <button
          key={h}
          type="button"
          tabIndex={slotKeys.tabIndexFor(slotKey)}
          data-slot-key={slotKey}
          onFocus={() => slotKeys.onSlotFocus(slotKey)}
          style={{ height: `${row.heightPx}px`, scrollMarginTop: 'var(--cal-sticky-header-height, 64px)' }}
          aria-label={`Schedule on ${formatShortDate(dateIso)} at ${formatHour(h)}`}
          onPointerDown={onSlotPointerDown && ((e) => onSlotPointerDown(e, dateIso))}
          onClick={() => {
            if (!isDragClick?.()) onCreate(dateIso, h);
          }}
          className={`group w-full border-b border-border/70 flex text-left hover:bg-primary/[0.04] transition-colors duration-150 cursor-pointer focus-visible:relative focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            variant === 'day' ? 'items-center justify-end px-4' : 'items-start justify-end p-1.5'
          }`}
        >
          {variant === 'day' ? (
            <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 rounded-md border border-border bg-background/95 px-2 py-1 text-xs font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
              <Plus className="h-3.5 w-3.5 text-primary" />
              Schedule at {formatHour(h)}
            </span>
          ) : (
            <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-0.5 rounded bg-background/90 border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
              <Plus className="h-2.5 w-2.5" />
              {formatHour(h)}
            </span>
          )}
        </button>
      );
    })}
  </>
);
