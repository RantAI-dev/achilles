import { useId, useImperativeHandle, useMemo, useRef } from 'react';
import { cellLabel } from './a11yText';
import { handleArea } from './fillHandle';
import { cellIdOf, GridA11y, gridIdOf, SelectionAnnouncer } from './GridA11y';
import { GridEditor } from './GridEditor';
import { placeEditor } from './placeEditor';
import { anchorOf } from './selection';
import type { SheetGridProps } from './types';
import { useEditor } from './useEditor';
import { useGridView, type DrawHooks } from './useGridView';
import { useLatest } from './useLatest';
import { useNameTags } from './useNameTags';
import { usePointer } from './usePointer';
import { shown } from './viewport';

/** A spreadsheet drawn on one canvas. It reads `source` and reports input; it changes nothing. */
export function SheetGrid(props: SheetGridProps) {
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const latest = useLatest(props);
  // Filled further down, once the parts that draw over the grid exist.
  const hooks = useRef<DrawHooks>({ extras: () => ({ tags: new Set(), pointArea: null, guide: null }), place: () => {} });

  const view = useGridView(props, { root, scroller, canvas }, hooks);
  const editor = useEditor(latest, view, textarea);
  const pointer = usePointer(latest, view, editor);
  const tags = useNameTags(latest, pointer.hovered, view.scheduleDraw, props.peers);
  hooks.current = {
    extras: () => ({
      tags: tags(),
      pointArea: editor.pointArea() ?? pointer.outline(),
      guide: pointer.guide(),
      handle: handleArea(latest.current),
    }),
    place: (now, theme, measure) => {
      if (textarea.current) placeEditor(textarea.current, latest.current, now, theme, measure, editor.isTouch());
    },
  };

  useImperativeHandle(props.ref, () => ({ focus: editor.focus, reveal: view.reveal, keepTopRow: view.keepTopRow, rectOf: view.rectOf }), [
    editor.focus,
    view.reveal,
    view.keepTopRow,
    view.rectOf,
  ]);

  // Taken again only once things settle, so that scrolling does not rebuild the DOM in each frame.
  const inView = useMemo(() => {
    const now = view.viewNow();
    const rows = shown(now, 'row');
    const cols = shown(now, 'col');
    return { rows: [...rows.frozen, ...rows.scrolled], cols: [...cols.frozen, ...cols.scrolled] };
  }, [view.viewNow, view.settled, view.axes, view.size]);
  const active = anchorOf(props.source.merges, props.selection.active);

  return (
    <div ref={root} className="relative h-full w-full overflow-hidden bg-background text-foreground">
      <div ref={scroller} data-grid-scroller className="absolute inset-0 overflow-auto [&::-webkit-scrollbar-corner]:bg-background" onScroll={view.onScroll}>
        <div className="relative min-h-full min-w-full" style={{ width: view.spacer.width, height: view.spacer.height }}>
          <div
            className="sticky left-0 top-0 select-none overflow-clip"
            style={{ width: view.size.width, height: view.size.height, WebkitTouchCallout: 'none' }}
            {...pointer.handlers}
          >
            <canvas ref={canvas} aria-hidden="true" className="absolute left-0 top-0 block" />
            <GridEditor
              editor={editor}
              textarea={textarea}
              editing={!!props.edit}
              readOnly={props.readOnly}
              label={cellLabel(props.source, props.selection, props.filter)}
              describedBy={`${id}-help`}
              controls={gridIdOf(id)}
              activeCell={cellIdOf(id, active)}
            />
          </div>
        </div>
      </div>
      <span id={`${id}-help`} className="sr-only">
        Press Escape, then Tab, to move past the grid.
      </span>
      <GridA11y
        prefix={id}
        source={props.source}
        label={props.label}
        describedBy={`${id}-help`}
        readOnly={props.readOnly}
        selection={props.selection}
        inView={inView}
        filter={props.filter}
      />
      <SelectionAnnouncer source={props.source} selection={props.selection} report={props.fill?.report} />
    </div>
  );
}
