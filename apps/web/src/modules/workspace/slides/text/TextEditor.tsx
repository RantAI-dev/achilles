import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import type { Page, ShapeBox, TableBox, TableCell } from '../deck';
import type { CaretCursor } from '../../docs/carets/cursorState';
import type { BodyPlace } from '../model/deckModel';
import { shapePath } from '../stage/shapes/shapePath';
import { Paragraphs, TextColumn } from '../stage/TextBody';
import { px, round } from '../stage/units';
import { elementAt, onStraight, straight, textLabel, type Point } from './editing';
import { grown, shrunk } from './fit';
import { lookKey, lookOf } from './look';
import { openText, type OpenText, type TextCommands, type TextEvents } from './openText';
import type { TextPeer } from './peers';
import { placeKey, type TextModel } from './textModel';
import type { TextState } from './textState';
import { putCaret } from './textSteps';

export interface TextEditorHandle {
  /** `null` while no text is open. */
  readonly commands: TextCommands | null;
  /** What a toolbar shows; `subscribe` tells when to ask again. */
  state(): TextState | null;
  subscribe(run: () => void): () => void;
  focus(): void;
}

export interface TextEditorProps extends TextEvents {
  model: TextModel;
  place: BodyPlace;
  /** Of the stage around it. */
  scale: number;
  editable: boolean;
  /** Where the caret starts: under a point of the page in EMU, at the end, or where an undone step had it. */
  at: Point | 'end' | CaretCursor;
  peers?: readonly TextPeer[];
  /** Escape: take this away and give the focus back to the box. */
  onClose?: () => void;
  ref?: Ref<TextEditorHandle>;
}

/** Only where this person typed: nobody else writes a size. */
function writeFit(text: OpenText, model: TextModel, place: BodyPlace): void {
  if (!text.typed() || !text.editor.isEditable || 'notes' in place || place.cell !== undefined) return;
  const page = model.page(place.page);
  const element = page && elementAt(page, place);
  if (!element || !('text' in element)) return;
  const { view } = text.editor;
  if (element.text.fit === 'grow') {
    const frame = grown(element, view.dom.offsetHeight);
    const flip = element.flipH ? (element.flipV ? 'hv' : 'h') : element.flipV ? 'v' : null;
    if (frame) model.actions.place(place.page, new Map([[element.id, { frame, rot: element.rot, flip }]]));
    return;
  }
  const fit = shrunk(element, (shrink) => {
    view.dispatch(view.state.tr.setMeta(lookKey, { ...lookOf(view.state), fit: shrink }).setMeta('addToHistory', false));
    return view.dom.offsetHeight;
  });
  if (fit) model.actions.format(place.page, [element.id], { fit });
}

function putAt(text: OpenText, at: TextEditorProps['at'], page: Page, place: BodyPlace, layer: Element | null, scale: number): void {
  const { editor } = text;
  if (typeof at !== 'string' && 'anchor' in at) {
    if (putCaret(editor.view, at)) return;
  } else if (typeof at !== 'string' && layer) {
    const element = elementAt(page, place);
    const [x, y] = element ? onStraight(at, element) : at;
    const { left, top } = layer.getBoundingClientRect();
    const found = editor.view.posAtCoords({ left: left + px(x) * scale, top: top + px(y) * scale });
    if (found) return void editor.commands.setTextSelection(found.pos);
  }
  editor.commands.setTextSelection(editor.state.doc.content.size);
}

/** One text of a deck, open for typing. It stands in the `layer` of the stage, over the box that `pageForEditing` leaves without text. */
export function TextEditor({ model, place, scale, editable, at, peers, onCaret, onRefused, onLost, onClose, ref }: TextEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const text = useRef<OpenText | null>(null);
  const listeners = useRef(new Set<() => void>());
  const key = placeKey(place);
  const [lost, setLost] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const page = useSyncExternalStore(
    useCallback((run) => model.subscribe(run), [model]),
    () => model.page(place.page),
  );
  const props = { model, editable, at, scale, onCaret, onRefused, onLost, onClose };
  const latest = useRef(props);
  // Written while rendering: the cleanup below runs before any effect of the same render and has to
  // know why it runs.
  latest.current = props;
  const gone = useRef(false);

  useLayoutEffect(() => {
    if (gone.current || !host.current) return;
    const lose = (words: string | null) => {
      gone.current = true;
      setLost(true);
      latest.current.onLost?.(words);
    };
    const [body, shown] = [model.body(place), model.page(place.page)];
    if (!body || !shown) return lose(null);
    const tell = () => {
      setUnknown(opened.state().unknown);
      for (const run of listeners.current) run();
    };
    const opened = openText({
      model, place, body, editable,
      element: host.current,
      label: textLabel(shown, place),
      onCaret: (caret) => latest.current.onCaret?.(caret),
      onRefused: (why) => latest.current.onRefused?.(why),
      onLost: (words) => {
        text.current = null;
        lose(words);
      },
      onEscape: () => latest.current.onClose?.(),
      onState: () => tell(),
    });
    text.current = opened;
    // Focus first, or the browser puts the caret at the start.
    opened.editor.view.focus();
    putAt(opened, latest.current.at, shown, place, host.current.closest('[data-text-layer]')?.parentElement ?? null, latest.current.scale);
    tell();
    return () => {
      const now = latest.current;
      // Another document or a lesser role: nothing more may be written, not even a size.
      if (now.model !== model || (editable && !now.editable)) opened.lose();
      else opened.close(() => writeFit(opened, model, place));
      text.current = null;
      for (const run of listeners.current) run();
    };
    // `key` stands for `place`, which may be a new object at each render.
  }, [model, key, editable]);

  useLayoutEffect(() => text.current?.setPeers(peers ?? []), [peers, model, key, editable]);

  useImperativeHandle(ref, () => ({
    get commands() {
      return text.current?.commands ?? null;
    },
    state: () => text.current?.state() ?? null,
    subscribe(run) {
      listeners.current.add(run);
      return () => void listeners.current.delete(run);
    },
    focus: () => text.current?.editor.view.focus(),
  }), []);

  if (lost || !page) return null;
  const element = elementAt(page, place);
  const editing = (
    <div
      ref={host}
      // ProseMirror takes no key where the text cannot be changed.
      onKeyDown={(event) => {
        if (event.key === 'Escape' && text.current?.editor.isEditable === false) onClose?.();
      }}
    />
  );
  return (
    <>
      <div data-text-layer="" style={{ display: 'contents' }}>
        {element && 'text' in element ? (
          <InBox element={straight(element)}>{editing}</InBox>
        ) : element?.kind === 'table' && 'cell' in place ? (
          <InCell element={element} cell={place.cell!} number={page.number} scale={scale}>{editing}</InCell>
        ) : (
          editing
        )}
      </div>
      {unknown && (
        <p
          role="status"
          className="absolute rounded border bg-popover px-2 py-1 text-xs text-popover-foreground"
          style={{ left: element ? px(element.frame[0]) : 0, top: element ? px(element.frame[1] + element.frame[3]) : undefined, transform: `scale(${1 / scale})`, transformOrigin: '0 0' }}
        >
          This text holds something that cannot be edited here. It is read-only.
        </p>
      )}
    </>
  );
}

function InBox({ element, children }: { element: ShapeBox; children: React.ReactNode }) {
  const [x, y, w, h] = element.frame.map((value) => round(px(value)));
  const [left, top, width, height] = shapePath(element.geom, w, h, element.adjust).text;
  return (
    <div style={{ position: 'absolute', left: round(x + left), top: round(y + top), width: round(width), height: round(height) }}>
      <TextColumn inset={element.text.inset} vAlign={element.text.vAlign}>{children}</TextColumn>
    </div>
  );
}

/** Rows grow with their text, so the place of a cell is only known from the drawn table. */
function InCell({ element, cell, number, scale, children }: { element: TableBox; cell: string; number: number | null; scale: number; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const at = element.cells.find(({ bodies }) => bodies.some(({ key }) => key === cell));
  const { row, col } = at ?? { row: -1, col: -1 };

  useLayoutEffect(() => {
    const layer = box.current?.closest('[data-text-layer]')?.parentElement;
    // The last of that id: a slide shows the boxes of its layout first.
    const table = [...(layer?.querySelectorAll(`[data-box="${CSS.escape(element.id)}"] [role="table"]`) ?? [])].at(-1);
    const drawn = table?.querySelector(`:scope > [aria-rowindex="${row + 1}"] > [aria-colindex="${col + 1}"]`);
    if (!layer || !table || !drawn) return;
    // Set at once and not by a render: the caret is put under the pointer right after.
    const follow = () => {
      const [from, to] = [layer.getBoundingClientRect(), drawn.getBoundingClientRect()];
      const [left, top, width, height] = [to.left - from.left, to.top - from.top, to.width, to.height].map((value) => `${round(value / scale)}px`);
      if (box.current) Object.assign(box.current.style, { left, top, width, height });
    };
    follow();
    const sizes = new ResizeObserver(follow);
    sizes.observe(table);
    sizes.observe(drawn);
    return () => sizes.disconnect();
  }, [element, row, col, scale]);

  const index = at?.bodies.findIndex(({ key }) => key === cell) ?? -1;
  const others = (bodies: TableCell['bodies']) =>
    bodies.map((body, i) => <Paragraphs key={body.key ?? i} paragraphs={body.paragraphs} number={number} live={null} />);
  return (
    <div ref={box} style={{ position: 'absolute' }}>
      <TextColumn inset={at?.inset ?? [0, 0, 0, 0]} vAlign={at?.vAlign ?? 'top'}>
        {/* Two people who made the same cell at once gave it two texts, one under the other. */}
        <div>{at && others(at.bodies.slice(0, index))}</div>
        {children}
        <div>{at && others(at.bodies.slice(index + 1))}</div>
      </TextColumn>
    </div>
  );
}
