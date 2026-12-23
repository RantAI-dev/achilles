import { describe, expect, it } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Paragraph, Run, TextBox } from '../../deck';
import { Stage } from '../Stage';
import { emu, page, paragraph, paragraphStyle, runStyle, shape, textBox } from './slideFixtures';

const noPictures = () => 'loading' as const;

const draw = (body: Partial<TextBox>, props: { links?: 'live'; onPage?: (id: string) => void } = {}) =>
  render(<Stage page={page([shape('a', { text: textBox('x', body) })])} scale={1} imageUrl={noPictures} {...props} />);

const blocks = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-paragraph]')];
const withRuns = (runs: Run[], over: Partial<Paragraph> = {}) => paragraph('', { runs, ...over });
const run = (text: string, link: Extract<Run, { type: 'text' }>['link'] = null, style = runStyle()): Run => ({
  type: 'text',
  text,
  style,
  link,
});

describe('text', () => {
  it('draws paragraphs as blocks of styled spans, with breaks and the slide number', () => {
    const { container } = draw({
      paragraphs: [
        withRuns([run('Page '), { type: 'slideNumber', style: runStyle({ bold: true }), link: null }, { type: 'break' }, run('next')]),
        paragraph('Second'),
      ],
    });
    const [first, second] = blocks(container);
    expect(first.textContent).toBe('Page 3next');
    expect(first.querySelectorAll('br').length).toBe(1);
    expect(screen.getByText('3').style.fontWeight).toBe('700');
    expect(screen.getByText('Second').style.fontSize).toBe('24px');
    expect(first.style.whiteSpace).toBe('pre-wrap');
    expect(second.textContent).toBe('Second');
  });

  it('draws the slide number of a layout or master shown alone as #', () => {
    for (const type of ['layout', 'master'] as const) {
      const number = withRuns([{ type: 'slideNumber', style: runStyle(), link: null }]);
      const box = shape('a', { from: type, text: textBox('x', { paragraphs: [number] }) });
      const { container, unmount } = render(<Stage page={page([box], { type, number: null })} scale={1} imageUrl={noPictures} />);
      expect(blocks(container)[0].textContent).toBe('#');
      unmount();
    }
  });

  it('gives a line that ends in a break a line to stand on', () => {
    const { container } = draw({ paragraphs: [withRuns([run('One'), { type: 'break' }])] });
    expect(blocks(container)[0].querySelectorAll('br').length).toBe(2);
  });

  it('stands the sign left of the text by the hanging length', () => {
    const style = paragraphStyle({ indent: emu(30), hanging: emu(20) });
    const { container } = draw({ paragraphs: [paragraph('Item', { sign: '3.', style })] });
    const [block] = blocks(container);
    const sign = block.querySelector<HTMLElement>('[data-sign]')!;
    expect(block.style.paddingLeft).toBe('30px');
    expect(sign.textContent).toBe('3.');
    expect(sign.style.marginLeft).toBe('-20px');
    expect(sign.style.minWidth).toBe('20px');
    expect(block.firstElementChild === sign).toBe(true);
  });

  it('keeps an empty paragraph as high as its base style', () => {
    const { container } = draw({ paragraphs: [paragraph('', { base: runStyle({ size: 3000 }) })] });
    const [block] = blocks(container);
    expect(block.style.fontSize).toBe('40px');
    expect(block.querySelectorAll('br').length).toBe(1);
  });

  it('does not let the block hold small runs apart', () => {
    const { container } = draw({ paragraphs: [withRuns([run('small', null, runStyle({ size: 900 }))])] });
    expect(blocks(container)[0].style.fontSize).toBe('12px');
  });

  it('applies the fit of the box', () => {
    const { container } = draw({ paragraphs: [paragraph('Tight')], fit: [50_000, 25_000] });
    expect(screen.getByText('Tight').style.fontSize).toBe('12px');
    expect(blocks(container)[0].style.lineHeight).toBe('0.9');
  });

  it('holds the inset and the vertical alignment', () => {
    const inset = [emu(1), emu(2), emu(3), emu(4)] as const;
    for (const [vAlign, justify] of [['top', 'flex-start'], ['middle', 'center'], ['bottom', 'flex-end']] as const) {
      const { container, unmount } = draw({ inset, vAlign });
      const body = container.querySelector<HTMLElement>('[data-text-body]')!;
      expect(body.style.justifyContent).toBe(justify);
      expect(body.style.padding).toBe('2px 3px 4px 1px');
      // The text block may not shrink, or the box would squeeze it instead of letting it stand out.
      expect((body.firstElementChild as HTMLElement).style.flexShrink).toBe('0');
      unmount();
    }
  });

  it('keeps a hostile font name from adding styles', () => {
    draw({ paragraphs: [withRuns([run('Safe', null, runStyle({ font: 'x"; color: red; a: "' }))])] });
    const span = screen.getByText('Safe');
    expect(span.style.color).toBe('#111111');
    expect(span.style.fontFamily.includes('var(--font-sans)')).toBe(true);
  });
});

describe('links', () => {
  const linked = {
    paragraphs: [
      withRuns([
        run('site', { href: 'https://rantai.dev/' }),
        run('bad', { href: 'javascript:alert(1)' }),
        run('jump', { page: 'slide-9' }),
      ]),
    ],
  };

  it('are plain text on a stage that is not live', () => {
    const { container } = draw(linked, { onPage: () => {} });
    expect(container.querySelectorAll('a').length).toBe(0);
    expect(blocks(container)[0].textContent).toBe('sitebadjump');
  });

  it('open in a new tab, and a page link calls onPage', () => {
    const seen: string[] = [];
    const { container } = draw(linked, { links: 'live', onPage: (id) => seen.push(id) });
    expect(container.querySelectorAll('a').length).toBe(2);
    const site = screen.getByRole('link', { name: 'site' });
    expect(site.getAttribute('href')).toBe('https://rantai.dev/');
    expect(site.getAttribute('target')).toBe('_blank');
    expect(site.getAttribute('rel')).toBe('noopener noreferrer');
    expect(fireEvent.click(screen.getByRole('link', { name: 'jump' }))).toBe(false);
    expect(seen).toEqual(['slide-9']);
  });

  it('open a document of the app in a new tab', () => {
    draw({ paragraphs: [withRuns([run('plan', { href: '/drive/plan' })])] }, { links: 'live' });
    const plan = screen.getByRole('link', { name: 'plan' });
    expect([plan.getAttribute('href'), plan.getAttribute('target'), plan.getAttribute('rel')]).toEqual([
      '/drive/plan',
      '_blank',
      'noopener noreferrer',
    ]);
  });

  it('make a whole box a link under its words', () => {
    const boxed = shape('a', { link: { href: 'https://rantai.dev/' }, alt: 'Read more', text: textBox('Words') });
    const { container } = render(<Stage page={page([boxed])} scale={1} links="live" imageUrl={noPictures} />);
    const anchor = screen.getByRole('link', { name: 'Read more' });
    const text = container.querySelector<HTMLElement>('[data-text]')!;
    expect(anchor.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text.style.pointerEvents).toBe('none');
    // Named once, by the link.
    expect(container.querySelector('[data-box="a"]')!.hasAttribute('aria-label')).toBe(false);
  });

  it('leave a box as it is where its link cannot open', () => {
    const boxed = shape('a', { link: { page: 'slide-9' }, alt: 'Read more' });
    render(<Stage page={page([boxed])} scale={1} links="live" imageUrl={noPictures} />);
    screen.getByRole('img', { name: 'Read more' });
  });
});
