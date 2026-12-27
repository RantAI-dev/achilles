import { waitFor } from '@testing-library/react';
import {
  configureMermaidRendererForTest,
  getMermaidRendererFrameForTest,
  resetMermaidLoaderForTest,
} from '../mermaidLoader';

export interface SandboxRenderRequest {
  type: string;
  id: string;
  source: string;
  theme: 'light' | 'dark';
}

export interface FakeMermaidSandbox {
  requests: SandboxRenderRequest[];
  respondNext: (handler?: (req: SandboxRenderRequest) => { ok: true; svg: string } | { ok: false; error: string }) => Promise<SandboxRenderRequest>;
  setAutoResponder: (
    handler: (req: SandboxRenderRequest) => { ok: true; svg: string } | { ok: false; error: string },
  ) => void;
  cleanup: () => void;
}

/**
 * Configures the sandboxed Mermaid iframe with a test script URL and intercepts its `postMessage`
 * channel so DOM tests exercise the real iframe creation, sandbox attributes, and message validation.
 */
export function setupFakeMermaidSandbox(
  initialResponder?: (req: SandboxRenderRequest) => { ok: true; svg: string } | { ok: false; error: string },
): FakeMermaidSandbox {
  configureMermaidRendererForTest({
    assetUrlOverride: 'https://app.example.test/assets/mermaid.min.js',
    renderTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
  });

  const requests: SandboxRenderRequest[] = [];
  let responder =
    initialResponder ??
    ((req) => ({
      ok: true as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="60" data-theme="${req.theme}"><text>${req.source}</text></svg>`,
    }));
  let attachedFrame: HTMLIFrameElement | null = null;
  let fakeWin: Window | null = null;

  const ensureAttached = () => {
    const current = getMermaidRendererFrameForTest();
    if (!current || current === attachedFrame) return;
    attachedFrame = current;
    fakeWin = {
      postMessage(msg: SandboxRenderRequest) {
        requests.push(msg);
        if (msg.type === 'mermaid-render') {
          const reply = responder(msg);
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'mermaid-result', id: msg.id, ...reply },
                source: fakeWin as unknown as MessageEventSource,
              }),
            );
          });
        }
      },
    } as unknown as Window;
    Object.defineProperty(current, 'contentWindow', { value: fakeWin, configurable: true });
    queueMicrotask(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'mermaid-ready' },
          source: fakeWin as unknown as MessageEventSource,
        }),
      );
    });
  };

  const observer = new MutationObserver(() => ensureAttached());
  observer.observe(document.body, { childList: true });

  return {
    requests,
    async respondNext(override) {
      if (override) responder = override;
      const before = requests.length;
      await waitFor(() => {
        ensureAttached();
        if (requests.length <= before) throw new Error('waiting for render request');
      });
      return requests[requests.length - 1];
    },
    setAutoResponder(next) {
      responder = next;
    },
    cleanup() {
      observer.disconnect();
      resetMermaidLoaderForTest();
    },
  };
}
