/* The editing layer above a stage. It is not scaled, so its handles keep their size at every zoom. */
import { useMemo, useRef, type MouseEvent } from 'react';
import { cn } from '../../../../lib/cn';
import type { Page, SlideElement } from '../deck';
import { boxLabel, pageLabel } from '../stage/labels';
import { EMU_PER_PX } from '../stage/units';
import { corners, pagePoint, type Point } from './geometry';
import { hitTest } from './hitTest';
import type { EditCommand } from './keys';
import { Peers, type Peer } from './Peers';
import { pressed } from './selection';
import { place, SelectionChrome, type Shown } from './SelectionChrome';
import { itemOf, type Placement, type Placements } from './transform';
import { reach, useDrag } from './useDrag';
import { groupIds, useKeys, written } from './useKeys';

export interface OverlayProps {
  page: Page;
  scale: number;
  selection: readonly string[];
  editable: boolean;
  /** Takes no pointer: a reader's presses reach the slide, with its links. */
  passive?: boolean;
  /** The box whose text is being edited. */
  editing?: string | null;
  peers?: readonly Peer[];
  mac?: boolean;
  onSelect: (ids: readonly string[]) => void;
  onEdit: (id: string, point: Point | null) => void;
  onDrag: (frames: Placements | null) => void;
  onPlace: (frames: Placements, options: { copy: boolean }) => void;
  onCommand: (command: EditCommand) => void;
  onCopy?: (event: ClipboardEvent) => void;
  onCut?: (event: ClipboardEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
}

/**
 * Everything but the box: what is cut away takes no pointer, so the editor under the overlay gets
 * it. The outer path reaches past the page for what is drawn beside it.
 */
function holeAt(element: SlideElement, css: (emu: number) => number) {
  const [a, b, c, d] = corners(element.frame, element.rot).map(([x, y]) => `${Math.round(css(x))} ${Math.round(css(y))}`);
  return `path(evenodd, 'M-9999 -9999H99999V99999H-9999Z M${a}L${b}L${c}L${d}Z')`;
}

function shown(element: SlideElement, moved: Placement | undefined): Shown {
  const item = { ...itemOf(element), line: element.kind === 'line' };
  if (!moved) return item;
  const { frame, rot, flip } = moved;
  return { ...item, frame, rot, flipH: flip?.includes('h') ?? false, flipV: flip?.includes('v') ?? false };
}

export function Overlay(props: OverlayProps) {
  const { page, scale, selection, editable, editing = null } = props;
  const root = useRef<HTMLDivElement>(null);
  const own = useMemo(() => page.elements.filter((element) => element.from === page.type), [page]);
  const { preview, handlers } = useDrag({ ...props, own }, root);
  const { onKeyDown, message } = useKeys({ ...props, own }, root);

  const css = (emu: number) => (emu / EMU_PER_PX) * scale;
  const items = own.map((element) => ({ element, item: shown(element, preview?.places[element.id]) }));

  const edited = own.find((element) => element.id === editing);

  const onDoubleClick = (event: MouseEvent) => {
    const point = pagePoint([event.clientX, event.clientY], event.currentTarget.getBoundingClientRect(), scale);
    const hit = hitTest(page.elements, point, reach(6, scale), page.type);
    if (editable && hit && own.some((element) => element.id === hit.id && written(element))) props.onEdit(hit.id, point);
  };

  return (
    <div
      ref={root}
      role="application"
      aria-label={`Boxes of ${pageLabel(page)}`}
      tabIndex={-1}
      className={cn('absolute top-0 left-0 outline-none select-none', props.passive && 'pointer-events-none')}
      style={{ width: css(page.size[0]), height: css(page.size[1]), cursor: preview?.copy ? 'copy' : undefined, clipPath: edited && holeAt(edited, css) }}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      {...handlers}
    >
      {items.map(({ element, item }) => {
        const [x, y, w, h] = item.frame.map((value) => Math.round(value / EMU_PER_PX));
        return (
          <button
            key={element.id}
            type="button"
            data-id={element.id}
            aria-label={`${boxLabel(element)}, at ${x}, ${y}, ${w} by ${h}`}
            aria-pressed={selection.includes(element.id)}
            className="absolute m-0 border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            style={place(item.frame, item.rot, css)}
            onClick={(event) => {
              // A pointer has selected on its way down; this is the click of a key or a screen reader.
              if (event.detail) return;
              props.onSelect(pressed(selection, { id: element.id, ids: groupIds(own, element) }, event.shiftKey));
            }}
          />
        );
      })}
      {props.peers && <Peers peers={props.peers} own={own} css={css} />}
      <SelectionChrome
        chosen={items.filter(({ element }) => selection.includes(element.id)).map(({ item }) => item)}
        lines={preview?.lines ?? []}
        band={preview?.band ?? null}
        css={css}
        scale={(px) => reach(px, scale)}
        movable={editable}
        handles={editable && editing === null}
      />
      <div aria-live="polite" className="sr-only">
        {message}
      </div>
    </div>
  );
}
