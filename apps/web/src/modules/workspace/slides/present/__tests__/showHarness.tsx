/* A deck of four slides, the third hidden, and the presenter over it. */
import { render, screen, type RenderOptions } from '@testing-library/react';
import { act, fireEvent } from '@testing-library/react';
import type { Page, Paragraph, Picture } from '../../deck';
import { emu, image, page, paragraph, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { Presenter, type PresenterProps } from '../Presenter';
import type { ShowSlide } from '../useShow';

export const slides: ShowSlide[] = [
  { id: 's1', name: 'Welcome', hidden: false },
  { id: 's2', name: 'Agenda', hidden: false },
  { id: 's3', name: 'Backup', hidden: true },
  { id: 's4', name: 'Thanks', hidden: false },
];

export const picture: Picture = { id: 'pic-2', src: 'asset:2', width: 400, height: 200 };

export function pageOf(id: string, over: Partial<Page> = {}): Page | null {
  const at = slides.findIndex((slide) => slide.id === id);
  if (at < 0) return null;
  const elements = [shape(`${id}-title`, { text: textBox(slides[at].name ?? '') }), ...(id === 's2' ? [image('photo', { image: picture, frame: [0, 0, emu(100), emu(50)] })] : [])];
  return page(elements, { id, name: slides[at].name, number: at + 1, ...over });
}

export interface Ends {
  calls: (string | undefined)[];
}

export function mount(over: Partial<PresenterProps> = {}, options?: RenderOptions) {
  const ends: Ends = { calls: [] };
  const props: PresenterProps = {
    slides,
    page: pageOf,
    notes: (): readonly Paragraph[] => [paragraph('Say hello to everyone')],
    imageUrl: (wanted) => ({ url: `blob:${wanted.id}` }),
    start: 's1',
    title: 'Quarterly review',
    onEnd: (reason) => ends.calls.push(reason),
    ...over,
  };
  const view = render(<Presenter {...props} />, options);
  const change = (next: Partial<PresenterProps>) => view.rerender(<Presenter {...Object.assign(props, next)} />);
  return { ...view, ends, change };
}

/** The slide on the screen, as its stage names it. */
export const onScreen = () => screen.queryAllByRole('group', { name: /^Slide \d/ }).map((node) => node.getAttribute('aria-label'));
export const status = () => document.querySelector('[data-say]')?.textContent;
export const overlay = () => screen.getByRole('dialog');
/** Without this happy-dom follows a web link and loads the page. */
export const stayOnPage = () => overlay().addEventListener('click', (event) => event.preventDefault());
export const blank = () => document.querySelector<HTMLElement>('[data-blank]')?.dataset.blank ?? null;

/** A key as the browser sends it, to what has the focus; `false` when the presenter took it. */
export const press = (key: string, init: object = {}, target: Element = document.activeElement ?? document.body) => {
  let free = true;
  act(() => {
    free = fireEvent.keyDown(target, { key, ...init });
  });
  return free;
};
