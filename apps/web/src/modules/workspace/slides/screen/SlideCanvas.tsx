/* The open slide: drawn by the stage, with the boxes of the overlay and the open text above it. */
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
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
  overlay: Omit<OverlayProps, 'page' | 'scale' | 'editable' | 'editing'>;
  tool: Tool | null;
  onDraw: (box: Drawn) => void;
  onLeaveTool: () => void;
  onPage: (id: string) => void;
  /** Around the layer of the boxes. */
  menu: (layer: ReactNode, scale: number) => ReactNode;
}

export function SlideCanvas({ page, zoom, phone, editable, imageUrl, text, overlay, tool, onDraw, onLeaveTool, onPage, menu }: Props) {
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
        <div data-page="" className="relative shrink-0 shadow-sm" style={{ width: w, height: h }}>
          <Stage page={shown} scale={scale} imageUrl={imageUrl} layer={layer} prompts={editable} links={editable ? undefined : 'live'} onPage={onPage} />
          {editable ? (
            // Ids are unique only within a page: no focus, drag or menu may pass to the next one.
            <Fragment key={page.id}>
              {menu(<Overlay {...overlay} page={shown} scale={scale} editable editing={text && 'element' in text.place ? text.place.element : null} />, scale)}
            </Fragment>
          ) : (
            <div className="pointer-events-none absolute inset-0">
              <Peers peers={peers} own={page.elements.filter((element) => element.from === page.type)} css={(emu) => (emu / EMU_PER_PX) * scale} />
            </div>
          )}
          {tool && <InsertLayer tool={tool} scale={scale} onDraw={onDraw} onLeave={onLeaveTool} />}
        </div>
      </div>
    </div>
  );
}
