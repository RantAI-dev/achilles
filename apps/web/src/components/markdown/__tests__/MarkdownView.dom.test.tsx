import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import { getMermaidRendererFrameForTest } from '../mermaidLoader';
import { MarkdownView } from '../MarkdownView';
import type { MarkdownImages } from '../types';
import { setupFakeMermaidSandbox, type FakeMermaidSandbox } from './fakeMermaidSandbox';

const realIntersectionObserver = globalThis.IntersectionObserver;
let sandbox: FakeMermaidSandbox;

beforeEach(() => {
  // happy-dom defines IntersectionObserver without a layout engine, so fail-open as useNearViewport expects.
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
  sandbox = setupFakeMermaidSandbox();
});

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  document.documentElement.classList.remove('dark');
  sandbox.cleanup();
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

  test('renders in-app root-relative and fragment links in the same tab and rejects protocol-relative or backslash paths', () => {
    const source = [
      '[Open task](/tasks?item=42)',
      '[Jump](#details)',
      '[ProtoRel](//evil.example/a)',
      '[Backslash](/\\evil.example/a)',
      '[WithSpace](/tasks?item=1 2)',
    ].join('\n\n');

    render(<MarkdownView source={source} />);

    const taskLink = screen.getByRole('link', { name: 'Open task' });
    expect(taskLink.getAttribute('href')).toBe('/tasks?item=42');
    expect(taskLink.getAttribute('target')).toBeNull();
    expect(taskLink.getAttribute('rel')).toBeNull();

    const fragLink = screen.getByRole('link', { name: 'Jump' });
    expect(fragLink.getAttribute('href')).toBe('#details');
    expect(fragLink.getAttribute('target')).toBeNull();

    expectAbsent(screen.queryByRole('link', { name: 'ProtoRel' }));
    expectAbsent(screen.queryByRole('link', { name: 'Backslash' }));
    expectAbsent(screen.queryByRole('link', { name: 'WithSpace' }));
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

  test('renders a linked blob image without nesting a lightbox button inside the link', async () => {
    const blobSrc = '/v1/blobs/11111111-1111-4111-8111-111111111111';
    const images: MarkdownImages = {
      upload: async () => ({ src: blobSrc, width: 100, height: 100 }),
      resolve: async () => ({ url: 'blob:linked-logo' }),
    };

    const { container } = render(
      <MarkdownView source={`[![logo](${blobSrc})](https://example.com)`} images={images} />,
    );

    const img = await screen.findByAltText('logo');
    const anchor = container.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com');
    expect(anchor?.contains(img)).toBe(true);
    expectAbsent(anchor?.querySelector('button') ?? null);
  });

  test('does not fetch blob image when images prop is omitted', () => {
    const blobSrc = '/v1/blobs/11111111-1111-4111-8111-111111111111';
    const { container } = render(<MarkdownView source={`![Missing](${blobSrc})`} />);
    expectAbsent(container.querySelector('img'));
    expect(screen.getByText('Image unavailable')).toBeTruthy();
  });

  test('renders mermaid blocks as <img> via sandboxed iframe, supports diagram/source toggle, dark mode and error fallback', async () => {
    const diagram = '```mermaid\nflowchart TD\n  A --> B\n```';
    const { container, rerender } = render(<MarkdownView source={diagram} />);

    const img = await screen.findByRole('img', { name: 'Mermaid diagram' });
    expect(img.getAttribute('src')).toMatch(/^(?:blob:|data:image\/svg\+xml)/);
    expectAbsent(container.querySelector('svg'));
    expect(getMermaidRendererFrameForTest()?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(sandbox.requests[0].theme).toBe('light');

    // Toggle to source and back to diagram.
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expectAbsent(screen.queryByRole('img', { name: 'Mermaid diagram' }));
    expect(container.querySelector('pre code')?.textContent).toContain('flowchart TD');

    fireEvent.click(screen.getByRole('button', { name: 'Diagram' }));
    await screen.findByRole('img', { name: 'Mermaid diagram' });

    // Dark mode re-renders with dark theme.
    document.documentElement.classList.add('dark');
    await waitFor(() => {
      expect(sandbox.requests.some((req) => req.theme === 'dark')).toBe(true);
    });

    // Parse error shows source code block plus one short error line.
    sandbox.setAutoResponder(() => ({ ok: false, error: 'Diagram syntax error.' }));
    rerender(<MarkdownView source={'```mermaid\ngraph INVALID\n```'} />);

    await screen.findByText('Diagram syntax error.');
    expect(container.querySelector('pre code')?.textContent).toContain('graph INVALID');
  });

  test('gates blob image resolution and mermaid loading until near the viewport', async () => {
    const triggers: Array<() => void> = [];
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe() {
        triggers.push(() => {
          this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        });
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

    const source = `![Deferred](${blobSrc})\n\n\`\`\`mermaid\nflowchart TD\n  A --> B\n\`\`\``;
    render(<MarkdownView source={source} images={images} />);

    // Before entering viewport, neither the blob image nor the Mermaid sandbox may load.
    expect(resolve).not.toHaveBeenCalled();
    expect(sandbox.requests).toHaveLength(0);
    expectAbsent(getMermaidRendererFrameForTest());

    // Once near the viewport, both the blob image and the Mermaid diagram load.
    for (const fire of triggers) fire();
    const img = await screen.findByAltText('Deferred');
    expect(img.getAttribute('src')).toBe('blob:viewport-img');
    expect(resolve).toHaveBeenCalledTimes(1);

    const diagramImg = await screen.findByRole('img', { name: 'Mermaid diagram' });
    expect(diagramImg.getAttribute('src')).toMatch(/^(?:blob:|data:image\/svg\+xml)/);
    expect(sandbox.requests).toHaveLength(1);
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

  test('shows mentions with Markdown characters literally without breaking other Markdown or touching code', () => {
    const mentions = [
      { id: 'u-alice', name: 'Alice *Pro* Smith' },
      { id: 'u-cara', name: 'Cara [Admin](https://evil.example)' },
      { id: 'u-eve', name: 'Eve <img src=x onerror=alert(1)>' },
    ];
    const source = [
      'Ping @Alice *Pro* Smith, @Cara [Admin](https://evil.example), and @Eve <img src=x onerror=alert(1)> with **bold**, *italic*, and [docs](https://ok.example).',
      '',
      'Inline code `@Alice *Pro* Smith` and `@Cara [Admin](https://evil.example)` stay literal code.',
      '',
      '```txt',
      '@Alice *Pro* Smith',
      '@Cara [Admin](https://evil.example)',
      '```',
      '',
      '    @Alice *Pro* Smith',
      '',
      '[Profile of @Alice *Pro* Smith](https://ok.example/profile)',
    ].join('\n');

    const { container } = render(<MarkdownView source={source} mentions={mentions} />);

    const spans = Array.from(container.querySelectorAll('[data-mention]'));
    expect(spans.map((el) => el.getAttribute('data-mention'))).toEqual(['u-alice', 'u-cara', 'u-eve']);
    expect(spans.map((el) => el.textContent)).toEqual([
      '@Alice *Pro* Smith',
      '@Cara [Admin](https://evil.example)',
      '@Eve <img src=x onerror=alert(1)>',
    ]);

    const links = Array.from(container.querySelectorAll('a')).map((a) => ({
      href: a.getAttribute('href'),
      text: a.textContent,
    }));
    expect(links).toEqual([
      { href: 'https://ok.example', text: 'docs' },
      { href: 'https://ok.example/profile', text: 'Profile of @Alice *Pro* Smith' },
    ]);
    expectAbsent(container.querySelector('img'));
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(Array.from(container.querySelectorAll('em')).map((el) => el.textContent)).toEqual(['italic']);

    const inlineCodes = Array.from(container.querySelectorAll('p code')).map((el) => el.textContent);
    expect(inlineCodes).toEqual(['@Alice *Pro* Smith', '@Cara [Admin](https://evil.example)']);
    const blockCodes = Array.from(container.querySelectorAll('pre code')).map((el) => el.textContent?.trim());
    expect(blockCodes).toEqual([
      '@Alice *Pro* Smith\n@Cara [Admin](https://evil.example)',
      '@Alice *Pro* Smith',
    ]);
  });

  test('a linked image never puts a box in a paragraph or a link in a link', () => {
    const { container } = render(
      <MarkdownView
        source={
          '[![logo](/v1/blobs/0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa1)](https://ok.example)\n\n[![far](https://img.example/a.png)](https://ok.example/far)'
        }
      />,
    );
    expectAbsent(container.querySelector('p div'));
    expectAbsent(container.querySelector('a a'));
    expect(Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      'https://ok.example',
      'https://ok.example/far',
    ]);
  });

  test('shields a mention after a blockquote that leaves its code fence open', () => {
    const { container } = render(
      <MarkdownView
        source={'> ```\n> code\n\nHi @[Admin](https://evil.example)'}
        mentions={[{ id: 'u-x', name: '[Admin](https://evil.example)' }]}
      />,
    );
    expect(container.querySelector('[data-mention="u-x"]')?.textContent).toBe('@[Admin](https://evil.example)');
    expectAbsent(container.querySelector('a'));
  });

  test('leaves out the empty lines the editor keeps at the end, but not those between paragraphs', () => {
    const { container } = render(<MarkdownView source={'Above\n\n&nbsp;\n\nBelow\n\n&nbsp;\n\n&nbsp;'} />);
    expect(Array.from(container.querySelectorAll('p')).map((el) => el.textContent)).toEqual(['Above', '\u00a0', 'Below']);
  });

  test('puts a mentioned name back in link titles, image alt text, HTML and footnote labels', () => {
    const { container } = render(
      <MarkdownView
        source={[
          'Hello @Alex, see [docs](https://ok.example "for @Alex") and ![photo of @Alex](https://ok.example/a.png).',
          '',
          '<b title="@Alex">bold</b> note[^@Alex]',
          '',
          '[^@Alex]: Written twice.',
        ].join('\n')}
        mentions={[{ id: 'u-alex', name: 'Alex' }]}
      />,
    );

    expect(container.querySelectorAll('[data-mention="u-alex"]')).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/[\uE000\uE001]|MDM/);
    expect(container.innerHTML).toContain('photo of @Alex');
    expect(container.textContent).toContain('Written twice.');
  });

  test('MarkdownView and its viewer dependencies do not import TipTap or Mermaid JS', async () => {
    const viewerFiles = [
      '../MarkdownView.tsx',
      '../MermaidBlock.tsx',
      '../mermaidLoader.ts',
      '../ViewerImage.tsx',
      '../mentionShield.ts',
      '../remarkPlugins.ts',
      '../taskListItem.ts',
      '../urlPolicy.ts',
      '../editorStyles.ts',
      '../index.ts',
      '../LazyMarkdownEditor.tsx',
    ];
    for (const rel of viewerFiles) {
      const text = await Bun.file(new URL(rel, import.meta.url)).text();
      expect(text).not.toMatch(/from\s+['"]@tiptap\//);
      expect(text).not.toMatch(/from\s+['"]mermaid['"]/);
      expect(text).not.toMatch(/import\(['"]mermaid['"]\)/);
    }
  });
});
