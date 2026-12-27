import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import { MermaidBlock } from '../MermaidBlock';
import {
  buildMermaidFrameSrcdoc,
  configureMermaidRendererForTest,
  getMermaidRendererFrameForTest,
  MAX_MERMAID_SOURCE_CHARS,
  MAX_MERMAID_SVG_BYTES,
  renderMermaidSvg,
  resetMermaidLoaderForTest,
} from '../mermaidLoader';

const realIntersectionObserver = globalThis.IntersectionObserver;

interface PostedRender {
  type: string;
  id: string;
  source: string;
  theme: 'light' | 'dark';
}

function attachFakeFrameWindow(frame: HTMLIFrameElement, posted: PostedRender[]): Window {
  const fakeWin = {
    postMessage(msg: PostedRender) {
      posted.push(msg);
    },
  } as unknown as Window;
  Object.defineProperty(frame, 'contentWindow', { value: fakeWin, configurable: true });
  return fakeWin;
}

function dispatchFrameMessage(source: Window | null, data: unknown): void {
  window.dispatchEvent(new MessageEvent('message', { data, source: source as MessageEventSource | null }));
}

beforeEach(() => {
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
  configureMermaidRendererForTest({
    assetUrlOverride: 'https://app.example.test/assets/mermaid.min.js',
    renderTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
  });
});

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  document.documentElement.classList.remove('dark');
  resetMermaidLoaderForTest();
});

describe('Mermaid sandboxed iframe renderer', () => {
  test('builds srcdoc with strict CSP as first head element, exact script URL, nonce, strict mode and canvas edgeLabelBackground', () => {
    const srcdoc = buildMermaidFrameSrcdoc('https://app.example.test/assets/mermaid.min.js', 'abc123nonce');
    const parsed = new window.DOMParser().parseFromString(srcdoc, 'text/html');
    const firstHeadEl = parsed.head.firstElementChild;
    expect(firstHeadEl?.tagName.toLowerCase()).toBe('meta');
    expect(firstHeadEl?.getAttribute('http-equiv')).toBe('Content-Security-Policy');

    const csp = firstHeadEl?.getAttribute('content') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain("script-src https://app.example.test/assets/mermaid.min.js 'nonce-abc123nonce'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("font-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");

    expect(srcdoc).toContain("securityLevel: 'strict'");
    expect(srcdoc).toContain('htmlLabels: false');
    expect(srcdoc).toContain("edgeLabelBackground: '#141414'");
    expect(srcdoc).toContain("edgeLabelBackground: '#ffffff'");
  });

  test('creates one sandbox="allow-scripts" iframe (never allow-same-origin), ignores wrong source/unknown id, and rejects oversized SVG', async () => {
    const posted: PostedRender[] = [];
    const pending = renderMermaidSvg('flowchart TD\nA-->B', false);

    await waitFor(() => {
      expect(getMermaidRendererFrameForTest()).toBeTruthy();
    });
    const frame = getMermaidRendererFrameForTest()!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');

    const frameWin = attachFakeFrameWindow(frame, posted);

    // Message from a different window must be ignored.
    const strangerWin = {} as Window;
    dispatchFrameMessage(strangerWin, { type: 'mermaid-ready' });
    expect(posted).toHaveLength(0);

    // Legitimate ready message starts rendering.
    dispatchFrameMessage(frameWin, { type: 'mermaid-ready' });
    expect(posted).toHaveLength(1);
    expect(posted[0].theme).toBe('light');

    // Message from wrong source or unknown id must be ignored.
    dispatchFrameMessage(strangerWin, {
      type: 'mermaid-result',
      id: posted[0].id,
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>hijacked</text></svg>',
    });
    dispatchFrameMessage(frameWin, {
      type: 'mermaid-result',
      id: 'unknown-id',
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>wrong</text></svg>',
    });

    // Oversized SVG answer is rejected.
    const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(MAX_MERMAID_SVG_BYTES + 10)}</svg>`;
    dispatchFrameMessage(frameWin, { type: 'mermaid-result', id: posted[0].id, ok: true, svg: hugeSvg });
    await expect(pending).rejects.toThrow(/size limit/i);
  });

  test('refuses diagrams over 20,000 characters without creating an iframe', async () => {
    const oversized = `flowchart TD\n${'A --> B\n'.repeat(Math.ceil(MAX_MERMAID_SOURCE_CHARS / 7))}`;
    await expect(renderMermaidSvg(oversized, false)).rejects.toThrow(/20,000/);
    expectAbsent(getMermaidRendererFrameForTest());
  });

  test('destroys stuck iframe on render timeout, reports error, and spawns a fresh iframe for the next diagram', async () => {
    configureMermaidRendererForTest({ renderTimeoutMs: 40 });
    const posted1: PostedRender[] = [];
    const first = renderMermaidSvg('flowchart TD\nA-->B', false);

    await waitFor(() => {
      expect(getMermaidRendererFrameForTest()).toBeTruthy();
    });
    const frame1 = getMermaidRendererFrameForTest()!;
    const win1 = attachFakeFrameWindow(frame1, posted1);
    dispatchFrameMessage(win1, { type: 'mermaid-ready' });
    expect(posted1).toHaveLength(1);

    await expect(first).rejects.toThrow(/timed out/i);
    expectAbsent(getMermaidRendererFrameForTest());
    expect(frame1.isConnected).toBe(false);

    // Next diagram spawns a brand-new iframe and succeeds.
    configureMermaidRendererForTest({ renderTimeoutMs: 5_000 });
    const posted2: PostedRender[] = [];
    const second = renderMermaidSvg('flowchart TD\nC-->D', true);
    await waitFor(() => {
      expect(getMermaidRendererFrameForTest()).toBeTruthy();
    });
    const frame2 = getMermaidRendererFrameForTest()!;
    expect(frame2 === frame1).toBe(false);
    const win2 = attachFakeFrameWindow(frame2, posted2);
    dispatchFrameMessage(win2, { type: 'mermaid-ready' });
    expect(posted2).toHaveLength(1);
    expect(posted2[0].theme).toBe('dark');

    const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text>ok</text></svg>';
    dispatchFrameMessage(win2, { type: 'mermaid-result', id: posted2[0].id, ok: true, svg: okSvg });
    expect(await second).toBe(okSvg);
  });

  test('fails gracefully when the iframe never becomes ready', async () => {
    configureMermaidRendererForTest({ readyTimeoutMs: 40 });
    const pending = renderMermaidSvg('flowchart TD\nA-->B', false);
    await expect(pending).rejects.toThrow(/failed to start/i);
    expectAbsent(getMermaidRendererFrameForTest());
  });

  test('drops queued jobs when aborted before being dispatched and rejects the aborted promise', async () => {
    const posted: PostedRender[] = [];
    const first = renderMermaidSvg('flowchart TD\nA-->B', false);
    const controller = new AbortController();
    const dropped = renderMermaidSvg('flowchart TD\nX-->Y', false, controller.signal);

    await waitFor(() => {
      expect(getMermaidRendererFrameForTest()).toBeTruthy();
    });
    const frame = getMermaidRendererFrameForTest()!;
    const win = attachFakeFrameWindow(frame, posted);

    // Cancel second job while still queued, before ready fires -> must settle by rejecting.
    controller.abort();
    await expect(dropped).rejects.toThrow(/cancelled/i);

    dispatchFrameMessage(win, { type: 'mermaid-ready' });
    expect(posted).toHaveLength(1);
    expect(posted[0].source).toContain('A-->B');

    const okSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>first</text></svg>';
    dispatchFrameMessage(win, { type: 'mermaid-result', id: posted[0].id, ok: true, svg: okSvg });
    expect(await first).toBe(okSvg);
    // Second cancelled diagram must never have been posted to the frame.
    expect(posted).toHaveLength(1);
  });

  test('rebuilds the renderer iframe if it was removed after becoming ready', async () => {
    const posted1: PostedRender[] = [];
    const first = renderMermaidSvg('flowchart TD\nA-->B', false);

    await waitFor(() => {
      expect(getMermaidRendererFrameForTest()).toBeTruthy();
    });
    const frame1 = getMermaidRendererFrameForTest()!;
    const win1 = attachFakeFrameWindow(frame1, posted1);
    dispatchFrameMessage(win1, { type: 'mermaid-ready' });
    dispatchFrameMessage(win1, {
      type: 'mermaid-result',
      id: posted1[0].id,
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>1</text></svg>',
    });
    await first;

    // Remove the ready iframe from DOM externally; the next render must rebuild a fresh iframe.
    frame1.remove();
    const posted2: PostedRender[] = [];
    const second = renderMermaidSvg('flowchart TD\nC-->D', false);

    await waitFor(() => {
      const current = getMermaidRendererFrameForTest();
      if (!current || current === frame1) throw new Error('waiting for rebuilt iframe');
    });
    const frame2 = getMermaidRendererFrameForTest()!;
    const win2 = attachFakeFrameWindow(frame2, posted2);
    dispatchFrameMessage(win2, { type: 'mermaid-ready' });
    const svg2 = '<svg xmlns="http://www.w3.org/2000/svg"><text>2</text></svg>';
    dispatchFrameMessage(win2, { type: 'mermaid-result', id: posted2[0].id, ok: true, svg: svg2 });
    expect(await second).toBe(svg2);
  });

  test('MermaidBlock starting empty renders when source arrives later and keeps last image while updating', async () => {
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

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    const revoked: string[] = [];
    URL.createObjectURL = mock(() => `blob:mmd-live-${++seq}`) as typeof URL.createObjectURL;
    URL.revokeObjectURL = mock((u: string) => void revoked.push(u)) as typeof URL.revokeObjectURL;

    try {
      // Starts completely empty (compact mode previously returned null without attaching ref).
      const { rerender, unmount } = render(<MermaidBlock source="" compact />);

      // Now source arrives -> IntersectionObserver observes the node and renders when visible.
      rerender(<MermaidBlock source={'flowchart TD\nA-->B'} compact />);
      for (const fire of triggers) fire();

      await waitFor(() => {
        expect(getMermaidRendererFrameForTest()).toBeTruthy();
      });
      const posted: PostedRender[] = [];
      const frame = getMermaidRendererFrameForTest()!;
      const win = attachFakeFrameWindow(frame, posted);
      dispatchFrameMessage(win, { type: 'mermaid-ready' });
      dispatchFrameMessage(win, {
        type: 'mermaid-result',
        id: posted[0].id,
        ok: true,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>v1</text></svg>',
      });

      const img1 = await screen.findByRole('img', { name: 'Mermaid diagram preview' });
      expect(img1.getAttribute('src')).toBe('blob:mmd-live-1');

      // Update source -> previous image stays visible without flickering to "Rendering diagram…".
      rerender(<MermaidBlock source={'flowchart TD\nA-->B-->C'} compact />);
      expect(screen.getByRole('img', { name: 'Mermaid diagram preview' }).getAttribute('src')).toBe('blob:mmd-live-1');
      expectAbsent(screen.queryByText('Rendering diagram…'));

      await waitFor(() => {
        expect(posted.length).toBe(2);
      });
      dispatchFrameMessage(win, {
        type: 'mermaid-result',
        id: posted[1].id,
        ok: true,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>v2</text></svg>',
      });

      await waitFor(() => {
        expect(screen.getByRole('img', { name: 'Mermaid diagram preview' }).getAttribute('src')).toBe('blob:mmd-live-2');
      });
      // Old blob URL revoked once replaced; new one revoked on unmount.
      expect(revoked).toContain('blob:mmd-live-1');
      unmount();
      expect(revoked).toContain('blob:mmd-live-2');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test('MermaidBlock renders diagram as an <img>, never inserts SVG into app DOM, and revokes blob URL on unmount', async () => {
    const posted: PostedRender[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    URL.createObjectURL = mock(() => {
      const url = `blob:mermaid-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = mock((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL;

    try {
      const { container, unmount } = render(<MermaidBlock source={'flowchart TD\nA-->B'} />);

      await waitFor(() => {
        expect(getMermaidRendererFrameForTest()).toBeTruthy();
      });
      const frame = getMermaidRendererFrameForTest()!;
      const win = attachFakeFrameWindow(frame, posted);
      dispatchFrameMessage(win, { type: 'mermaid-ready' });

      const svgPayload =
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><script>alert(1)</script><text>SAFE_IMG_ONLY</text></svg>';
      dispatchFrameMessage(win, { type: 'mermaid-result', id: posted[0].id, ok: true, svg: svgPayload });

      const img = await screen.findByRole('img', { name: 'Mermaid diagram' });
      expect(img.getAttribute('src')).toBe('blob:mermaid-1');
      // Zero <svg> elements or raw SVG text may ever enter the parent app DOM.
      expectAbsent(container.querySelector('svg'));
      expect(container.innerHTML).not.toContain('SAFE_IMG_ONLY');

      unmount();
      expect(revokedUrls).toContain('blob:mermaid-1');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
