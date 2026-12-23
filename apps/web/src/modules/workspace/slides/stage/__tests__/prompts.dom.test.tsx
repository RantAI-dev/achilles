import { afterEach, describe, expect, it } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import type { PlaceholderRole, SlideElement } from '../../deck';
import { Stage } from '../Stage';
import { Thumbnail } from '../Thumbnail';
import { image, page, runStyle, shape, textBox, paragraph } from './slideFixtures';

const noPictures = () => 'loading' as const;
const holder = (id: string, placeholder: PlaceholderRole, over = {}) => shape(id, { placeholder, fill: { type: 'none' }, ...over });
const outlines = (root: ParentNode) => root.querySelectorAll('[data-prompt]').length;

const draw = (elements: SlideElement[], prompts: boolean) =>
  render(<Stage page={page(elements)} scale={1} imageUrl={noPictures} prompts={prompts} />);

describe('prompts', () => {
  it('asks for what each empty placeholder wants, in its text style', () => {
    const big = textBox('', { paragraphs: [paragraph('', { base: runStyle({ size: 4400 }) })] });
    const { container } = draw(
      [
        holder('t', 'title', { text: big }),
        holder('s', 'subtitle'),
        holder('b', 'body'),
        image('p', { placeholder: 'picture', image: null }),
      ],
      true,
    );
    expect(outlines(container)).toBe(4);
    expect(screen.getByText('Click to add a title').style.fontSize).toBe('58.667px');
    screen.getByText('Click to add a subtitle');
    screen.getByText('Click to add text');
    screen.getByText('Click to add a picture');
    expect(screen.getByText('Click to add text').closest('[aria-hidden]') === null).toBe(true);
  });

  it('asks nothing of a filled box, a plain box or a box of the layout', () => {
    const { container } = draw(
      [
        holder('t', 'title', { text: textBox('Plan') }),
        shape('plain'),
        holder('f', 'footer', { from: 'layout' }),
        image('p', { placeholder: 'picture' }),
      ],
      true,
    );
    expect(outlines(container)).toBe(0);
  });

  it('stays off the stage unless asked for', () => {
    const { container } = draw([holder('t', 'title'), image('p', { placeholder: 'picture', image: null })], false);
    expect(outlines(container)).toBe(0);
    expect(container.textContent).toBe('');
  });
});

describe('Thumbnail', () => {
  const real = globalThis.IntersectionObserver;
  afterEach(() => {
    globalThis.IntersectionObserver = real;
  });

  it('is a stage in the width it is given, hidden and out of the tab order', () => {
    const words = { paragraphs: [paragraph('', { runs: [{ type: 'text' as const, text: 'go', style: runStyle(), link: { href: 'https://rantai.dev/' } }] })] };
    globalThis.IntersectionObserver = undefined as unknown as typeof IntersectionObserver;
    const slide = page([holder('t', 'title'), shape('l', { text: textBox('go', words) })]);
    const { container } = render(<Thumbnail page={slide} width={240} imageUrl={noPictures} />);
    const frame = container.firstElementChild as HTMLElement;
    expect([frame.style.width, frame.style.height]).toEqual(['240px', '135px']);
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(container.querySelector<HTMLElement>('[role="group"]')!.style.transform).toBe('scale(0.25)');
    expect(container.querySelectorAll('a').length).toBe(0);
    expect(outlines(container)).toBe(0);
  });

  it('draws nothing until it comes near the viewport', () => {
    let near: (entries: { isIntersecting: boolean }[]) => void = () => {};
    globalThis.IntersectionObserver = class {
      constructor(seen: typeof near) {
        near = seen;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    const { container } = render(<Thumbnail page={page([shape('a')])} width={240} imageUrl={noPictures} />);
    expect(container.querySelector('[data-box]') === null).toBe(true);
    expect((container.firstElementChild as HTMLElement).style.height).toBe('135px');
    act(() => near([{ isIntersecting: true }]));
    expect(container.querySelector('[data-box="a"]') === null).toBe(false);
  });
});
