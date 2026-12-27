import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import { resetMermaidLoaderForTest } from '../mermaidLoader';
import { MarkdownView } from '../MarkdownView';
import type { MarkdownImages } from '../types';

const initializeCalls: Array<Record<string, unknown>> = [];
let mermaidRenderImpl: (id: string, source: string) => Promise<{ svg: string }> = async (id, source) => ({
  svg: `<svg data-testid="rendered-mermaid" data-id="${id}"><text>${source}</text></svg>`,
});

mock.module('mermaid', () => ({
  default: {
    initialize(config: Record<string, unknown>) {
      initializeCalls.push(config);
    },
    render(id: string, source: string) {
      return mermaidRenderImpl(id, source);
    },
  },
}));

const realIntersectionObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  // happy-dom defines IntersectionObserver without a layout engine, so fail-open as useNearViewport expects.
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
});

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  initializeCalls.length = 0;
  document.documentElement.classList.remove('dark');
  resetMermaidLoaderForTest();
  mermaidRenderImpl = async (id, source) => ({
    svg: `<svg data-testid="rendered-mermaid" data-id="${id}"><text>${source}</text></svg>`,
  });
});

describe('MarkdownView', () => {
  test('renders emptyText when source is empty and keeps headings at or below h3', () => {
    const { container, rerender } = render(<MarkdownView source="   " emptyText="No description yet." />);
    expect(screen.getByText('No description yet.')).toBeTruthy();

    rerender(
      <MarkdownView
        source={[
          '# Level 1',
          '## Level 2',
          '### Level 3',
          '#### Level 4',
          '- [x] Done task',
          '- [ ] Open task',
          '> Quoted line',
          '---',
          '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |',
        ].join('\n\n')}
      />,
    );

    expectAbsent(container.querySelector('h1'));
    expectAbsent(container.querySelector('h2'));
    expect(container.querySelector('h3')?.textContent).toBe('Level 1');
    expect(container.querySelector('h4')?.textContent).toBe('Level 2');
    expect(container.querySelector('h5')?.textContent).toBe('Level 3');
    expect(container.querySelector('h6')?.textContent).toBe('Level 4');

    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[0].getAttribute('aria-disabled')).toBe('true');
    expect(checkboxes[1].getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('blockquote')?.textContent).toContain('Quoted line');
    expect(container.querySelector('hr')).toBeTruthy();
    expect(container.querySelector('table')?.textContent).toContain('Col A');
  });

  test('renders single line breaks as visible <br> elements', () => {
    const { container } = render(<MarkdownView source={'First line\nSecond line\nThird line'} />);
    const breaks = container.querySelectorAll('p br');
    expect(breaks.length).toBe(2);
  });

  test('shows raw HTML as text and restricts links to http, https and mailto', () => {
    const source = [
      '<script>alert("xss")</script>',
      '<img src="https://evil.example/pixel.png" onerror="alert(1)">',
      '[Safe HTTPS](https://example.com/docs)',
      '[Safe HTTP](http://example.org)',
      '[Safe Mail](mailto:team@example.com)',
      '[Bad JS](javascript:alert(1))',
      '[Bad Data](data:text/html,<script>alert(1)</script>)',
      '[Bad Tel](tel:+1234567890)',
    ].join('\n\n');

    const { container } = render(<MarkdownView source={source} />);

    expectAbsent(container.querySelector('script'));
    expectAbsent(container.querySelector('img'));
    expect(container.textContent).toContain('<script>alert("xss")</script>');

    const httpsLink = screen.getByRole('link', { name: 'Safe HTTPS' });
    expect(httpsLink.getAttribute('href')).toBe('https://example.com/docs');
    expect(httpsLink.getAttribute('target')).toBe('_blank');
    expect(httpsLink.getAttribute('rel')).toBe('noopener noreferrer');

    const httpLink = screen.getByRole('link', { name: 'Safe HTTP' });
    expect(httpLink.getAttribute('href')).toBe('http://example.org');

    const mailLink = screen.getByRole('link', { name: 'Safe Mail' });
    expect(mailLink.getAttribute('href')).toBe('mailto:team@example.com');

    expectAbsent(screen.queryByRole('link', { name: 'Bad JS' }));
    expectAbsent(screen.queryByRole('link', { name: 'Bad Data' }));
    expectAbsent(screen.queryByRole('link', { name: 'Bad Tel' }));
    expect(screen.getByText('Bad JS')).toBeTruthy();
    expect(screen.getByText('Bad Data')).toBeTruthy();
    expect(screen.getByText('Bad Tel')).toBeTruthy();
  });

  test('never fetches remote images and shows them as links instead', () => {
    const resolve = mock(async () => ({ url: 'blob:never-called' }));
    const images: MarkdownImages = {
      upload: async () => ({ src: '', width: 1, height: 1 }),
      resolve,
    };

    const { container } = render(
      <MarkdownView
        source={'![Remote chart](https://tracker.example/open.png)\n\n![Evil](javascript:alert(1))'}
        images={images}
      />,
    );

    expectAbsent(container.querySelector('img'));
    expect(resolve).not.toHaveBeenCalled();

    const remoteLink = screen.getByRole('link', { name: 'Remote chart' });
    expect(remoteLink.getAttribute('href')).toBe('https://tracker.example/open.png');
    expect(remoteLink.getAttribute('rel')).toBe('noopener noreferrer');

    expectAbsent(screen.queryByRole('link', { name: 'Evil' }));
    expect(screen.getByText('Evil')).toBeTruthy();
  });

  test('resolves blob images via images.resolve, supports retry on error, lightbox dialog and release on unmount', async () => {
    const blobSrc = '/v1/blobs/11111111-1111-4111-8111-111111111111';
    const release = mock(() => {});
    let shouldFail = true;
    const resolve = mock(async (src: string, _signal: AbortSignal) => {
      if (shouldFail) throw new Error('network error');
      return { url: `blob:resolved:${src}`, release };
    });
    const images: MarkdownImages = {
      upload: async () => ({ src: blobSrc, width: 100, height: 100 }),
      resolve,
    };

    const { unmount } = render(<MarkdownView source={`![Architecture](${blobSrc})`} images={images} />);

    await screen.findByText('Image unavailable');
    expect(resolve).toHaveBeenCalledTimes(1);

    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const img = await screen.findByAltText('Architecture');
    expect(img.getAttribute('src')).toBe(`blob:resolved:${blobSrc}`);

    // Clicking the loaded image opens the Dialog lightbox.
    fireEvent.click(screen.getByRole('button', { name: 'View image: Architecture' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  test('does not fetch blob image when images prop is omitted', () => {
    const blobSrc = '/v1/blobs/11111111-1111-4111-8111-111111111111';
    const { container } = render(<MarkdownView source={`![Missing](${blobSrc})`} />);
    expectAbsent(container.querySelector('img'));
    expect(screen.getByText('Image unavailable')).toBeTruthy();
  });

  test('renders mermaid blocks with securityLevel strict, diagram/source toggle, dark mode and error fallback', async () => {
    const diagram = '```mermaid\nflowchart TD\n  A --> B\n```';
    const { container, rerender } = render(<MarkdownView source={diagram} />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="rendered-mermaid"]')).toBeTruthy();
    });
    expect(initializeCalls.length).toBeGreaterThan(0);
    expect(initializeCalls[0].securityLevel).toBe('strict');
    expect(initializeCalls[0].theme).toBe('base');

    // Toggle to source and back to diagram.
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expectAbsent(container.querySelector('[data-testid="rendered-mermaid"]'));
    expect(container.querySelector('pre code')?.textContent).toContain('flowchart TD');

    fireEvent.click(screen.getByRole('button', { name: 'Diagram' }));
    await waitFor(() => {
      expect(container.querySelector('[data-testid="rendered-mermaid"]')).toBeTruthy();
    });

    // Dark mode re-renders with dark theme and securityLevel still strict.
    document.documentElement.classList.add('dark');
    await waitFor(() => {
      expect(initializeCalls.some((cfg) => cfg.theme === 'dark' && cfg.securityLevel === 'strict')).toBe(true);
    });

    // Parse error shows source code block plus one short error line.
    mermaidRenderImpl = async () => {
      throw new Error('Parse error on line 1');
    };
    rerender(<MarkdownView source={'```mermaid\ngraph INVALID\n```'} />);

    await screen.findByText(/diagram could not be rendered/i);
    expect(container.querySelector('pre code')?.textContent).toContain('graph INVALID');
  });

  test('gates blob image resolution and mermaid loading until near the viewport', async () => {
    let triggerIntersect: (() => void) | null = null;
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe() {
        triggerIntersect = () => {
          this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        };
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    const blobSrc = '/v1/blobs/33333333-3333-4333-8333-333333333333';
    const resolve = mock(async () => ({ url: 'blob:viewport-img' }));
    const images: MarkdownImages = {
      upload: async () => ({ src: blobSrc, width: 100, height: 100 }),
      resolve,
    };

    render(<MarkdownView source={`![Deferred](${blobSrc})`} images={images} />);
    expect(resolve).not.toHaveBeenCalled();

    triggerIntersect?.();
    const img = await screen.findByAltText('Deferred');
    expect(img.getAttribute('src')).toBe('blob:viewport-img');
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test('highlights mentions longest name first and ignores code and links', () => {
    const mentions = [
      { id: 'u-short', name: 'Alice' },
      { id: 'u-long', name: 'Alice Smith' },
      { id: 'u-al', name: 'Al' },
    ];
    const source = [
      'Ping @Alice Smith and @Alice, but not @Albert or test@Alice.com.',
      '',
      'Inline code `@Alice Smith` and [@Alice](https://example.com) must stay plain.',
      '',
      '```txt',
      '@Alice Smith inside fenced code',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownView source={source} mentions={mentions} />);

    const highlighted = Array.from(container.querySelectorAll('[data-mention]'));
    expect(highlighted.map((el) => ({ id: el.getAttribute('data-mention'), text: el.textContent }))).toEqual([
      { id: 'u-long', text: '@Alice Smith' },
      { id: 'u-short', text: '@Alice' },
    ]);
  });
});
