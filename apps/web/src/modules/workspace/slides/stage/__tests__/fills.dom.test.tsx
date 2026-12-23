import { describe, expect, it } from 'bun:test';
import { fireEvent, render } from '@testing-library/react';
import type { Fill, Picture } from '../../deck';
import type { ImageUrl, PictureSource } from '../pictures';
import { Stage } from '../Stage';
import { color, emu, image, page, shape } from './slideFixtures';

const PICTURE: Picture = { id: 'pic-1', src: 'stored/key', width: 400, height: 200 };
const loaded: ImageUrl = () => ({ url: 'https://files.test/pic' });

const boxOf = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-box="${id}"]`)!;
/** The paint a `url(#…)` reference points at, inside the same drawing. */
const paintOf = (box: Element, path: Element) => {
  const id = /^url\(#(.+)\)$/.exec(path.getAttribute('fill') ?? '')?.[1];
  return box.querySelector(`[id="${id}"]`)!;
};
const filled = (fill: Fill, imageUrl: ImageUrl = loaded) => {
  const rendered = render(<Stage page={page([shape('a', { fill })])} scale={1} imageUrl={imageUrl} />);
  const box = boxOf(rendered.container, 'a');
  return { ...rendered, box, path: box.querySelector('path:not([data-clip])')! };
};

describe('gradient fill', () => {
  const gradient = (angle: number): Fill => ({
    type: 'gradient',
    angle: angle * 60_000,
    stops: [
      [0, color('#ff0000')],
      [100_000, color('#0000ff', 50_000)],
    ],
  });
  const ends = (angle: number) => {
    const { box, path, unmount } = filled(gradient(angle));
    const paint = paintOf(box, path);
    const at = ['x1', 'y1', 'x2', 'y2'].map((name) => Math.round(Number(paint.getAttribute(name)) * 100) / 100);
    unmount();
    return at;
  };

  it('runs clockwise from left to right across the whole box', () => {
    expect(ends(0)).toEqual([0, 50, 200, 50]);
    expect(ends(90)).toEqual([100, 0, 100, 100]);
    expect(ends(180)).toEqual([200, 50, 0, 50]);
    // At 45 degrees the line is as long as the two sides seen along it: (200 + 100) / √2.
    expect(ends(45)).toEqual([25, -25, 175, 125]);
  });

  it('places its stops and their alpha', () => {
    const { box, path } = filled(gradient(0));
    const stops = [...paintOf(box, path).querySelectorAll('stop')];
    expect(stops.map((stop) => stop.getAttribute('offset'))).toEqual(['0', '1']);
    expect(stops.map((stop) => stop.getAttribute('stop-color'))).toEqual(['#ff0000', '#0000ff']);
    expect(stops[1].getAttribute('stop-opacity')).toBe('0.5');
  });

  it('gives each drawn stage its own ids', () => {
    const slide = page([shape('a', { fill: gradient(0) })]);
    const { container } = render(
      <>
        <Stage page={slide} scale={1} imageUrl={loaded} />
        <Stage page={slide} scale={0.2} imageUrl={loaded} />
      </>,
    );
    const ids = [...container.querySelectorAll('linearGradient')].map((node) => node.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('picture fill', () => {
  const picture = (mode: 'stretch' | 'cover' | 'tile', alpha = 100_000): Fill => ({ type: 'image', image: PICTURE, mode, alpha });

  it('stretches, covers or tiles', () => {
    for (const [mode, ratio] of [['stretch', 'none'], ['cover', 'xMidYMid slice']] as const) {
      const { box, path, unmount } = filled(picture(mode, 25_000));
      const node = paintOf(box, path).querySelector('image')!;
      expect(node.getAttribute('href')).toBe('https://files.test/pic');
      expect(node.getAttribute('preserveAspectRatio')).toBe(ratio);
      expect(node.getAttribute('opacity')).toBe('0.25');
      expect([node.getAttribute('width'), node.getAttribute('height')]).toEqual(['200', '100']);
      unmount();
    }
    const { box, path } = filled(picture('tile'));
    const pattern = paintOf(box, path);
    expect([pattern.getAttribute('width'), pattern.getAttribute('height')]).toEqual(['400', '200']);
  });

  it('asks for an address with the picture alone', () => {
    const asked: unknown[][] = [];
    filled(picture('cover'), (...args: unknown[]) => {
      asked.push(args);
      return 'loading';
    });
    expect(asked).toEqual([[PICTURE]]);
  });

  it('is quiet while the picture loads and when it fails, and never uses the stored source', () => {
    for (const state of ['loading', 'failed'] as const) {
      const { box, path, container, unmount } = filled(picture('cover'), () => state);
      expect(box.querySelector('image') === null).toBe(true);
      expect((path as SVGPathElement).style.fill).toBe('var(--muted)');
      expect(container.innerHTML.includes('stored/key')).toBe(false);
      unmount();
    }
  });

  it('draws the box again once the picture has an address', () => {
    let source: PictureSource = 'loading';
    const slide = page([shape('a', { fill: picture('cover') })]);
    const { container, rerender } = render(<Stage page={slide} scale={1} imageUrl={() => source} />);
    expect(container.querySelector('image') === null).toBe(true);
    source = { url: 'https://files.test/late' };
    rerender(<Stage page={slide} scale={1} imageUrl={() => source} />);
    expect(container.querySelector('image')!.getAttribute('href')).toBe('https://files.test/late');
  });

  it('fills the page background the same way', () => {
    const { container } = render(<Stage page={page([], { background: picture('stretch') })} scale={1} imageUrl={loaded} />);
    const node = container.querySelector('image')!;
    expect([node.getAttribute('width'), node.getAttribute('height')]).toEqual(['960', '540']);
  });
});

describe('pictures', () => {
  const drawn = (over: Parameters<typeof image>[1], imageUrl: ImageUrl = loaded) => {
    const rendered = render(<Stage page={page([image('p', over)])} scale={1} imageUrl={imageUrl} />);
    const box = boxOf(rendered.container, 'p');
    return { ...rendered, box, node: box.querySelector('image') };
  };
  const place = (node: Element) => ['x', 'y', 'width', 'height'].map((name) => Number(node.getAttribute(name)));

  it('shows the part of the picture the crop leaves', () => {
    // From 25% to 75% across and all of it down: twice the frame's width, moved half a frame left.
    const { node } = drawn({ crop: [25_000, 0, 25_000, 0], alpha: 60_000 });
    expect(place(node!)).toEqual([-100, 0, 400, 100]);
    expect(node!.getAttribute('preserveAspectRatio')).toBe('none');
    expect(node!.getAttribute('opacity')).toBe('0.6');
  });

  it('leaves a negative side empty', () => {
    const { node } = drawn({ crop: [-50_000, -25_000, -50_000, -25_000] });
    const [x, y, width, height] = place(node!);
    expect([x, width]).toEqual([50, 100]);
    expect(Math.round(y * 1000) / 1000).toBe(16.667);
    expect(Math.round(height * 1000) / 1000).toBe(66.667);
  });

  it('draws nothing when the crop leaves nothing', () => {
    expect(drawn({ crop: [60_000, 0, 40_000, 0] }).node === null).toBe(true);
  });

  it('is clipped to its geometry, outlined, and named', () => {
    const { box, node } = drawn({
      geom: 'ellipse',
      alt: 'Team photo',
      stroke: { type: 'solid', color: color('#000000'), width: emu(1), dash: 'solid' },
    });
    const clip = box.querySelector('clipPath')!;
    expect(node!.getAttribute('clip-path')).toBe(`url(#${clip.id})`);
    expect(clip.querySelector('path')!.getAttribute('d')!.includes('A 100 50')).toBe(true);
    const outline = [...box.querySelectorAll('path')].at(-1)!;
    expect(outline.getAttribute('stroke')).toBe('#000000');
    expect(box.getAttribute('role')).toBe('img');
    expect(box.getAttribute('aria-label')).toBe('Team photo');
  });

  it('is a quiet box while it loads, when it fails, and when the address does not load', () => {
    for (const state of ['loading', 'failed'] as const) {
      const { box, node, unmount } = drawn({}, () => state);
      expect(node === null).toBe(true);
      expect(box.querySelector('path')!.style.fill).toBe('var(--muted)');
      unmount();
    }
    const { box, node } = drawn({});
    fireEvent.error(node!);
    expect(box.querySelector('image') === null).toBe(true);
    expect(box.querySelector('path')!.style.fill).toBe('var(--muted)');
  });
});
