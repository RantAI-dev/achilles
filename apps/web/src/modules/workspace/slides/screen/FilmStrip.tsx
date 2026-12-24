/* The slides of the deck: choosing, and what is done with whole slides. */
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { EyeOff } from 'lucide-react';
import { MenuContent, MenuItem, MenuSeparator } from '../../../../components/ui/menu';
import { toneClass, type CalendarTone } from '../../../../lib/calendarTone';
import { cn } from '../../../../lib/cn';
import { useNearViewport } from '../../../../lib/useNearViewport';
import { commentCount, type SlideCount } from '../comments/places';
import type { DeckModel, SlideEntry } from '../model/deckModel';
import type { ImageUrl } from '../stage/pictures';
import { Thumbnail } from '../stage/Thumbnail';
import type { Commands } from './commands';
import type { Strip } from './strip';

/** Someone else on a slide. */
export interface Mark {
  id: string;
  name: string;
  tone: CalendarTone;
}

interface Props {
  model: DeckModel;
  slides: readonly SlideEntry[];
  strip: Strip;
  editable: boolean;
  /** In a row under the slide, as on a phone. */
  row?: boolean;
  /** Of a thumbnail, in CSS pixels. */
  width: number;
  imageUrl: ImageUrl;
  marks: ReadonlyMap<string, readonly Mark[]>;
  /** The open threads of each slide. */
  comments: ReadonlyMap<string, SlideCount>;
  onComments: (threadId: string) => void;
  commands: Commands;
  onPress: (id: string, mods: { shift?: boolean; toggle?: boolean }) => void;
}

const STEPS: Record<string, (at: number, count: number) => number> = {
  ArrowUp: (at) => at - 1,
  ArrowLeft: (at) => at - 1,
  ArrowDown: (at) => at + 1,
  ArrowRight: (at) => at + 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

interface ItemProps {
  model: DeckModel;
  slide: SlideEntry;
  number: number;
  chosen: boolean;
  open: boolean;
  draggable: boolean;
  drop: 'before' | 'after' | null;
  width: number;
  imageUrl: ImageUrl;
  marks: readonly Mark[] | undefined;
  comments: number | undefined;
}

const Item = memo(function Item({ model, slide, number, chosen, open, draggable, drop, width, imageUrl, marks, comments }: ItemProps) {
  const { ref, near } = useNearViewport<HTMLLIElement>('240px');
  // Only what is near is read: the deck makes a page when it is first asked for.
  const page = useSyncExternalStore(model.subscribe, () => (near ? model.page(slide.id) : null));
  const [w, h] = model.size;
  const names = marks?.map((mark) => mark.name).join(', ');
  return (
    <li
      ref={ref}
      role="option"
      data-slide={slide.id}
      data-drop={drop ?? undefined}
      aria-selected={chosen}
      aria-current={open || undefined}
      aria-label={[`Slide ${number}`, slide.name, slide.hidden && 'hidden', names && `open for ${names}`, comments && commentCount(comments)].filter(Boolean).join(', ')}
      tabIndex={open ? 0 : -1}
      draggable={draggable}
      className={cn(
        'group relative flex shrink-0 cursor-default items-start gap-1.5 rounded-md p-1 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring',
        chosen && 'bg-accent',
        drop === 'before' && 'shadow-[0_-3px_0_var(--primary)]',
        drop === 'after' && 'shadow-[0_3px_0_var(--primary)]',
      )}
    >
      <span className="flex w-6 shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
        {number}
        {slide.hidden && <EyeOff data-hidden aria-hidden="true" className="size-3.5" />}
      </span>
      <span
        className={cn('block shrink-0 overflow-hidden rounded-sm border bg-card', open ? 'border-primary' : 'border-border', slide.hidden && 'opacity-50')}
        style={{ width, height: Math.round((width * h) / w) }}
      >
        {page && <Thumbnail page={page} width={width} imageUrl={imageUrl} />}
      </span>
      {comments && (
        // Not a stop of the Tab key: the list is one, and the panel has every thread.
        <button
          type="button"
          tabIndex={-1}
          data-comments=""
          aria-label={`${commentCount(comments)} on slide ${number}`}
          className="absolute top-1 right-1 flex h-4.5 min-w-4.5 cursor-pointer items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold text-primary-foreground"
        >
          {comments}
        </button>
      )}
      {marks && (
        <span className="absolute right-1 bottom-1 flex gap-0.5">
          {marks.map((mark) => (
            <span key={mark.id} data-mark={mark.name} title={mark.name} className={cn(toneClass(mark.tone), 'size-2.5 rounded-full bg-(--ce-bar)')} />
          ))}
        </span>
      )}
    </li>
  );
});

export function FilmStrip({ model, slides, strip, editable, row, width, imageUrl, marks, comments, onComments, commands, onPress }: Props) {
  const list = useRef<HTMLUListElement>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const option = (id: string | null) => [...(list.current?.querySelectorAll<HTMLElement>('[data-slide]') ?? [])].find((item) => item.dataset.slide === id);

  // Read before the commit: an option that is about to go still has the focus now.
  const held = list.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (held && (at === document.body || at === null || (list.current?.contains(at) && at !== option(strip.open)))) option(strip.open)?.focus();
  });
  useEffect(() => option(strip.open)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }), [strip.open]);

  const idAt = (target: EventTarget) => (target as Element).closest<HTMLElement>('[data-slide]')?.dataset.slide;

  const onKeyDown = (event: KeyboardEvent) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const at = strip.order.indexOf(strip.open ?? '');
    let act: (() => void) | null = null;
    if (mod && editable && (key === 'ArrowUp' || key === 'ArrowDown')) act = () => commands.moveSlides(key === 'ArrowUp' ? -1 : 1);
    else if (mod && editable && key === 'd') act = commands.copySlides;
    else if (mod || event.altKey) return;
    else if (STEPS[key]) {
      const next = strip.order[STEPS[key](at, strip.order.length)];
      act = () => next && onPress(next, { shift: event.shiftKey });
    } else if (editable && key === 'Enter') act = () => commands.addSlide();
    else if (editable && (key === 'Delete' || key === 'Backspace')) act = commands.deleteSlides;
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  };

  const onDragOver = (event: DragEvent) => {
    const id = idAt(event.target);
    if (dropAt === null && !event.dataTransfer.types.includes(SLIDES)) return;
    event.preventDefault();
    if (!id) return;
    const { top, height, left, width: across } = (event.target as Element).closest('[data-slide]')!.getBoundingClientRect();
    const after = row ? event.clientX > left + across / 2 : event.clientY > top + height / 2;
    setDropAt(strip.order.indexOf(id) + (after ? 1 : 0));
  };

  const allHidden = slides.filter((slide) => strip.chosen.includes(slide.id)).every((slide) => slide.hidden);

  return (
    <ContextMenu.Root disabled={!editable}>
      <ContextMenu.Trigger
        render={
          <ul
            ref={list}
            role="listbox"
            aria-label="Slides"
            aria-multiselectable="true"
            aria-orientation={row ? 'horizontal' : 'vertical'}
            className={cn('m-0 flex list-none gap-1 p-2', row ? 'w-full overflow-x-auto' : 'h-full flex-col overflow-y-auto')}
            onKeyDown={onKeyDown}
            onClick={(event) => {
              const id = idAt(event.target);
              if (!id) return;
              onPress(id, { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey });
              option(id)?.focus();
              const counted = (event.target as Element).closest('[data-comments]') && comments.get(id);
              if (counted) onComments(counted.threadId);
            }}
            onContextMenu={(event) => {
              const id = idAt(event.target);
              if (id && !strip.chosen.includes(id)) onPress(id, {});
            }}
            onDragStart={(event) => {
              const id = idAt(event.target);
              if (!id) return;
              if (!strip.chosen.includes(id)) onPress(id, {});
              event.dataTransfer.setData(SLIDES, id);
              setDropAt(strip.order.indexOf(id));
            }}
            onDragOver={onDragOver}
            onDrop={(event) => {
              event.preventDefault();
              if (editable && dropAt !== null) commands.moveSlidesBefore(strip.order[dropAt] ?? null);
              setDropAt(null);
            }}
            onDragEnd={() => setDropAt(null)}
          />
        }
      >
        {slides.map((slide, at) => (
          <Item
            key={slide.id}
            model={model}
            slide={slide}
            number={at + 1}
            chosen={strip.chosen.includes(slide.id)}
            open={slide.id === strip.open}
            draggable={editable}
            drop={dropAt === at ? 'before' : dropAt === slides.length && at === slides.length - 1 ? 'after' : null}
            width={width}
            imageUrl={imageUrl}
            marks={marks.get(slide.id)}
            comments={comments.get(slide.id)?.count}
          />
        ))}
      </ContextMenu.Trigger>
      <MenuContent side="bottom" align="start" sideOffset={0} aria-label="Slide">
        <MenuItem onClick={() => commands.addSlide()}>New slide</MenuItem>
        <MenuItem onClick={commands.copySlides}>Make a copy</MenuItem>
        <MenuItem onClick={commands.deleteSlides}>Delete</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => commands.moveSlides(-1)}>Move up</MenuItem>
        <MenuItem onClick={() => commands.moveSlides(1)}>Move down</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => commands.hideSlides(!allHidden)}>{allHidden ? 'Show' : 'Hide'}</MenuItem>
      </MenuContent>
    </ContextMenu.Root>
  );
}

/** Tells a drag of slides from one of a file or a text. */
const SLIDES = 'application/x-slides';
