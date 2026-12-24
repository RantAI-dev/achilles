/* The open slide: drawn by the stage, with the boxes of the overlay and the open text above it. */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Page } from '../deck';
import { Overlay, type OverlayProps } from '../edit/Overlay';
import { Peers, type Peer } from '../edit/Peers';
import { EMU_PER_PX, px } from '../stage/units';
import type { ImageUrl } from '../stage/pictures';
import { Stage } from '../stage/Stage';
import { pageForEditing } from '../text/editing';
import { placeKey } from '../text/textModel';
import { TextEditor, type TextEditorProps } from '../text/TextEditor';
import { InsertLayer } from './InsertLayer';
import type { Drawn, Tool } from './insert';
import { TableLayer } from './table/TableLayer';
import { TableMenuArea } from './table/TableTools';
import type { Tables } from './table/useTables';

export type Zoom = 'fit' | 0.5 | 0.75 | 1 | 1.5 | 2;
/** Around the slide when it is fitted. */
const MARGIN = 32;

function useSize(ref: RefObject<HTMLElement | null>): readonly [number, number] {
  const [size, setSize] = useState<readonly [number, number]>([0, 0]);
  useLayoutEffect(() => {
    const node = ref.current!;
    const read = () => setSize((held) => (held[0] === node.clientWidth && held[1] === node.clientHeight ? held : [node.clientWidth, node.clientHeight]));
    read();
    const watch = new ResizeObserver(read);
    watch.observe(node);
    return () => watch.disconnect();
  }, [ref]);
  return size;
}

/** As large as fits; on a phone as wide as the screen. At 100 % before anything is measured. */
function scaleOf(zoom: Zoom, [width, height]: readonly [number, number], page: Page, phone: boolean): number {
  if (zoom !== 'fit') return zoom;
  const [w, h] = page.size.map(px);
  if (width <= 0) return 1;
  return phone ? width / w : Math.max(0.05, Math.min((width - MARGIN) / w, (height - MARGIN) / h));
}

interface Props {
  page: Page;
  zoom: Zoom;
  phone: boolean;
  editable: boolean;
  imageUrl: ImageUrl;
  /** The open text of a box of this page. */
  text: Omit<TextEditorProps, 'scale'> | null;
  tables: Tables;
  overlay: Omit<OverlayProps, 'page' | 'scale' | 'editable' | 'editing'>;
  tool: Tool | null;
  onDraw: (box: Drawn) => void;
  onLeaveTool: () => void;
  onPage: (id: string) => void;
}

export function SlideCanvas({ page, zoom, phone, editable, imageUrl, text, tables, overlay, tool, onDraw, onLeaveTool, onPage }: Props) {
  const area = useRef<HTMLDivElement>(null);
  const size = useSize(area);
  const scale = scaleOf(zoom, size, page, phone);
  const shown = text ? pageForEditing(page, text.place) : page;
  const [w, h] = page.size.map((value) => px(value) * scale);
  const peers: readonly Peer[] = overlay.peers ?? [];

  let layer: ReactNode = null;
  if (text) layer = <TextEditor key={placeKey(text.place)} {...text} scale={scale} />;

  return (
    <div ref={area} data-canvas="" className="min-h-0 flex-1 overflow-auto bg-muted">
      <div className="flex min-h-full w-max min-w-full items-center justify-center" style={{ padding: phone ? 0 : MARGIN / 2 }}>
        <TableMenuArea tables={tables} page={page.id}>
          <div data-page="" className="relative shrink-0 shadow-sm [-webkit-touch-callout:default]" style={{ width: w, height: h }} {...tables.handlers}>
            <Stage page={shown} scale={scale} imageUrl={imageUrl} layer={layer} prompts={editable} links={editable ? undefined : 'live'} onPage={onPage} />
            {editable ? (
              // Ids are unique only within a page: no focus and no drag may pass to the next one.
              <Overlay key={page.id} {...overlay} page={shown} scale={scale} editable editing={text && 'element' in text.place ? text.place.element : null} />
            ) : (
              <div className="pointer-events-none absolute inset-0">
                <Peers peers={peers} own={page.elements.filter((element) => element.from === page.type)} css={(emu) => (emu / EMU_PER_PX) * scale} />
              </div>
            )}
            {editable && <TableLayer tables={tables} page={shown} scale={scale} />}
            {tool && <InsertLayer tool={tool} scale={scale} onDraw={onDraw} onLeave={onLeaveTool} />}
          </div>
        </TableMenuArea>
      </div>
    </div>
  );
}
