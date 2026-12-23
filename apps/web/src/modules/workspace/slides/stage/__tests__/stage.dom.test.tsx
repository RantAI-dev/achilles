import { describe, expect, it, spyOn } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type { PictureSource } from '../pictures';
import { Stage } from '../Stage';
import { color, emu, page, shape, textBox } from './slideFixtures';

const noPictures = (): PictureSource => 'loading';

const boxOf = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-box="${id}"]`)!;
const pathOf = (root: ParentNode, id: string) => boxOf(root, id).querySelector('path')!;

describe('Stage layout', () => {
  it('lays the page out in CSS pixels and scales it with one transform', () => {
    render(<Stage page={page([shape('a')])} scale={0.5} imageUrl={noPictures} />);
    const inner = screen.getByRole('group', { name: 'Slide 3, Agenda' });
    expect(inner.style.width).toBe('960px');
    expect(inner.style.height).toBe('540px');
    expect(inner.style.transform).toBe('scale(0.5)');
    expect(inner.style.transformOrigin).toBe('0 0');
    expect(inner.parentElement!.style.width).toBe('480px');
    expect(inner.parentElement!.style.height).toBe('270px');
    const box = boxOf(inner, 'a');
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(['10px', '20px', '200px', '100px']);
  });

  it('draws the same inside at every scale', () => {
    const slide = page([shape('a', { text: textBox('Quarterly plan') })]);
    const { rerender } = render(<Stage page={slide} scale={1} imageUrl={noPictures} />);
    const before = screen.getByRole('group', { name: /Slide 3/ }).innerHTML;
    rerender(<Stage page={slide} scale={2.5} imageUrl={noPictures} />);
    expect(screen.getByRole('group', { name: /Slide 3/ }).innerHTML).toBe(before);
  });

  it('clips at the page edge unless told to show what stands out', () => {
    const slide = page([]);
    const { rerender } = render(<Stage page={slide} scale={1} imageUrl={noPictures} />);
    expect(screen.getByRole('group').style.overflow).toBe('hidden');
    rerender(<Stage page={slide} scale={1} overflow="show" imageUrl={noPictures} />);
    expect(screen.getByRole('group').style.overflow).toBe('visible');
  });

  it('draws the layers it is given inside the scaled page, above the boxes', () => {
    render(
      <Stage
        page={page([shape('a')])}
        scale={1}
        imageUrl={noPictures}
        layer={<div data-testid="own" />}
        peersLayer={<div data-testid="peers" />}
      />,
    );
    const inner = screen.getByRole('group', { name: /Slide 3/ });
    expect(screen.getByTestId('own').parentElement === inner).toBe(true);
    expect(inner.lastElementChild === screen.getByTestId('peers')).toBe(true);
  });
});

describe('boxes', () => {
  it('turns a box around its middle', () => {
    const { container } = render(<Stage page={page([shape('a', { rot: 90 * 60_000 })])} scale={1} imageUrl={noPictures} />);
    expect(boxOf(container, 'a').style.transform).toBe('rotate(90deg)');
  });

  it('mirrors the drawing but never the text', () => {
    const flips = page([
      shape('h', { flipH: true, text: textBox('Sideways') }),
      shape('v', { flipV: true, text: textBox('Upside') }),
      shape('hv', { flipH: true, flipV: true, text: textBox('Both') }),
    ]);
    const { container } = render(<Stage page={flips} scale={1} imageUrl={noPictures} />);
    const drawing = (id: string) => boxOf(container, id).querySelector('svg')!.style.transform;
    const text = (id: string) => boxOf(container, id).querySelector<HTMLElement>('[data-text]')!.style.transform;
    expect([drawing('h'), drawing('v'), drawing('hv')]).toEqual(['scale(-1, 1)', 'scale(1, -1)', 'scale(-1, -1)']);
    expect([text('h'), text('v'), text('hv')]).toEqual(['', 'rotate(180deg)', 'rotate(180deg)']);
  });

  it('fills and outlines with one path behind the text', () => {
    const slide = page([
      shape('solid', {
        fill: { type: 'solid', color: color('#336699', 40_000) },
        stroke: { type: 'solid', color: color('#000000'), width: emu(4), dash: 'dash' },
        text: textBox('On top'),
      }),
      shape('bare', { fill: { type: 'none' }, stroke: { type: 'solid', color: color('#ff0000'), width: 0, dash: 'solid' } }),
    ]);
    const { container } = render(<Stage page={slide} scale={1} imageUrl={noPictures} />);
    const solid = pathOf(container, 'solid');
    expect(boxOf(container, 'solid').querySelectorAll('path').length).toBe(1);
    expect(solid.getAttribute('fill')).toBe('#336699');
    expect(solid.getAttribute('fill-opacity')).toBe('0.4');
    expect(solid.getAttribute('stroke')).toBe('#000000');
    expect(solid.getAttribute('stroke-width')).toBe('4');
    expect(solid.getAttribute('stroke-dasharray')).toBe('16 12');
    const svg = boxOf(container, 'solid').firstElementChild!;
    expect(svg.tagName.toLowerCase()).toBe('svg');
    const bare = pathOf(container, 'bare');
    expect(bare.getAttribute('fill')).toBe('none');
    expect(bare.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(bare.getAttribute('stroke-width')).toBe('1');
  });

  it('fills an arc as a wedge and strokes only its curve', () => {
    const arc = shape('a', { geom: 'arc', stroke: { type: 'solid', color: color('#000000'), width: emu(1), dash: 'solid' } });
    const { container } = render(<Stage page={page([arc])} scale={1} imageUrl={noPictures} />);
    const [filled, stroked] = boxOf(container, 'a').querySelectorAll('path');
    expect([filled.getAttribute('fill'), filled.getAttribute('stroke')]).toEqual(['#336699', 'none']);
    expect([stroked.getAttribute('fill'), stroked.getAttribute('stroke')]).toEqual(['none', '#000000']);
    expect(filled.getAttribute('d')!.endsWith('Z')).toBe(true);
    expect(stroked.getAttribute('d')!.endsWith('Z')).toBe(false);
  });

  it('tells a box of the master from one of the slide with the same id', () => {
    const complaints = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { container } = render(<Stage page={page([shape('a', { from: 'master' }), shape('a')])} scale={1} imageUrl={noPictures} />);
      expect(container.querySelectorAll('[data-box="a"]').length).toBe(2);
      expect(complaints).not.toHaveBeenCalled();
    } finally {
      complaints.mockRestore();
    }
  });

  it('does not render a box again when its element did not change', () => {
    let reads = 0;
    const still = shape('still');
    const counted = Object.defineProperty({ ...still }, 'frame', {
      get: () => {
        reads += 1;
        return still.frame;
      },
    });
    const picture = () => ({ url: 'blob:same' }) as PictureSource;
    const { rerender } = render(<Stage page={page([counted, shape('b')])} scale={1} imageUrl={picture} onPage={() => {}} links="live" />);
    const first = reads;
    expect(first > 0).toBe(true);
    rerender(<Stage page={page([counted, shape('b', { rot: 60_000 })])} scale={2} imageUrl={() => picture()} onPage={() => {}} links="live" />);
    expect(reads).toBe(first);
  });
});

describe('screen readers', () => {
  it('names the page and each box, and hides the drawings', () => {
    const slide = page([
      shape('a', { alt: 'Revenue by region', name: 'Rectangle 1' }),
      shape('b', { name: 'Rectangle 2' }),
      shape('c', { kind: 'text', text: textBox('Real words') }),
    ]);
    const { container } = render(<Stage page={slide} scale={1} imageUrl={noPictures} />);
    expect(boxOf(container, 'a').getAttribute('aria-label')).toBe('Revenue by region');
    expect(boxOf(container, 'b').getAttribute('aria-label')).toBe('Rectangle 2, shape');
    expect(boxOf(container, 'c').getAttribute('aria-label')).toBe('Text box');
    expect(boxOf(container, 'a').getAttribute('role')).toBe('img');
    expect(boxOf(container, 'c').getAttribute('role')).toBe('group');
    expect(screen.getByText('Real words').closest('[aria-hidden]') === null).toBe(true);
    for (const svg of container.querySelectorAll('svg')) expect(svg.getAttribute('aria-hidden')).toBe('true');
  });

  it('names a layout without a number', () => {
    render(<Stage page={page([], { type: 'layout', number: null, name: 'Title and body' })} scale={1} imageUrl={noPictures} />);
    screen.getByRole('group', { name: 'Layout, Title and body' });
  });
});
