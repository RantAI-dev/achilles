// Isolated Mermaid renderer running inside one shared hidden sandboxed iframe (`sandbox="allow-scripts"`,
// never `allow-same-origin`) with a strict CSP meta tag. Never imports Mermaid into the app bundle
// and never inserts SVG into the parent DOM (callers render the validated SVG as an <img>).
import { useEffect, useState } from 'react';
import { randomUuid } from '../../lib/randomUuid';

export const MAX_MERMAID_SOURCE_CHARS = 20_000;
export const MAX_MERMAID_EDGES = 500;
export const MAX_MERMAID_SVG_BYTES = 1_000_000;
const DEFAULT_RENDER_TIMEOUT_MS = 5_000;
// Covers the 3 MB script download on a slow connection, not just start-up.
const DEFAULT_READY_TIMEOUT_MS = 30_000;

const SYSTEM_FONT_STACK =
  "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

interface PendingJob {
  id: string;
  source: string;
  dark: boolean;
  cancelled: boolean;
  settled: boolean;
  resolve: (svg: string) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

interface RendererConfig {
  renderTimeoutMs: number;
  readyTimeoutMs: number;
  assetUrlOverride: string | null;
}

const config: RendererConfig = {
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
  assetUrlOverride: null,
};

let frame: HTMLIFrameElement | null = null;
let frameReady = false;
let readyTimer: ReturnType<typeof setTimeout> | null = null;
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let activeJob: PendingJob | null = null;
let messageListenerAttached = false;
let resolvedScriptUrlPromise: Promise<string> | null = null;
const queue: PendingJob[] = [];

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function resolveMermaidScriptUrl(): Promise<string> {
  if (config.assetUrlOverride) {
    return new URL(config.assetUrlOverride, window.location.href).href;
  }
  if (!resolvedScriptUrlPromise) {
    resolvedScriptUrlPromise = import('./mermaidAssetUrl').then((mod) =>
      new URL(mod.default, window.location.href).href,
    );
  }
  return resolvedScriptUrlPromise;
}

/** Builds the sandboxed iframe `srcdoc` with the CSP `<meta>` as the very first element in `<head>`. */
export function buildMermaidFrameSrcdoc(absoluteMermaidUrl: string, nonce: string): string {
  if (/[\s;'"<>]/.test(absoluteMermaidUrl) || !/^https?:\/\//i.test(absoluteMermaidUrl)) {
    throw new Error('Invalid Mermaid script URL.');
  }
  const safeUrl = escapeHtmlAttr(absoluteMermaidUrl);
  const safeNonce = escapeHtmlAttr(nonce);
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    `script-src ${safeUrl} 'nonce-${safeNonce}'`,
    "connect-src 'none'",
    "font-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');

  const bootScript = `(function(){
  var FONT = ${JSON.stringify(SYSTEM_FONT_STACK)};
  var MAX_TEXT = ${MAX_MERMAID_SOURCE_CHARS};
  var MAX_EDGES = ${MAX_MERMAID_EDGES};
  var seq = 0;

  function themeVars(theme) {
    if (theme === 'dark') {
      return {
        theme: 'dark',
        themeVariables: {
          background: '#141414',
          edgeLabelBackground: '#141414',
          primaryColor: '#1f2630',
          primaryTextColor: '#ededed',
          primaryBorderColor: '#4a9ee0',
          lineColor: '#8a8a8a',
          secondaryColor: '#262626',
          tertiaryColor: '#1a1a1a',
          clusterBkg: '#1a1a1a',
          clusterBorder: '#333333',
          textColor: '#ededed',
          fontFamily: FONT
        }
      };
    }
    return {
      theme: 'base',
      themeVariables: {
        background: '#ffffff',
        edgeLabelBackground: '#ffffff',
        primaryColor: '#f1f1f1',
        primaryTextColor: '#111111',
        primaryBorderColor: '#5c5c5c',
        lineColor: '#6b6b6b',
        secondaryColor: '#fafafa',
        tertiaryColor: '#f3f3f2',
        clusterBkg: '#f7f7f7',
        clusterBorder: '#d4d4d4',
        textColor: '#111111',
        fontFamily: FONT
      }
    };
  }

  function normalizeSvg(rawSvg) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(rawSvg, 'image/svg+xml');
    var svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== 'svg') return rawSvg;
    if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    var vb = svg.getAttribute('viewBox');
    if (vb) {
      var parts = vb.trim().split(/[\\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        var w = svg.getAttribute('width');
        var h = svg.getAttribute('height');
        if (!w || w.indexOf('%') !== -1) svg.setAttribute('width', String(Math.ceil(parts[2])));
        if (!h || h.indexOf('%') !== -1) svg.setAttribute('height', String(Math.ceil(parts[3])));
      }
    }
    return new XMLSerializer().serializeToString(svg);
  }

  window.addEventListener('message', function(event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'mermaid-render') return;
    var id = typeof msg.id === 'string' ? msg.id : '';
    var source = typeof msg.source === 'string' ? msg.source : '';
    var theme = msg.theme === 'dark' ? 'dark' : 'light';
    if (!id) return;
    if (!window.mermaid) {
      window.parent.postMessage({ type: 'mermaid-result', id: id, ok: false, error: 'Mermaid failed to load.' }, '*');
      return;
    }
    try {
      var cfg = themeVars(theme);
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        class: { htmlLabels: false },
        state: { htmlLabels: false },
        maxTextSize: MAX_TEXT,
        maxEdges: MAX_EDGES,
        suppressErrorRendering: true,
        theme: cfg.theme,
        themeVariables: cfg.themeVariables
      });
      seq += 1;
      var renderId = 'mmd-sandbox-' + seq;
      Promise.resolve(window.mermaid.render(renderId, source))
        .then(function(res) {
          var el = document.getElementById('d' + renderId);
          if (el) el.remove();
          var out = res && typeof res.svg === 'string' ? normalizeSvg(res.svg) : '';
          window.parent.postMessage({ type: 'mermaid-result', id: id, ok: true, svg: out }, '*');
        })
        .catch(function(err) {
          var el = document.getElementById('d' + renderId);
          if (el) el.remove();
          var text = err && typeof err.message === 'string' ? err.message : '';
          var reason = /max.*edge/i.test(text)
            ? 'Diagram has too many edges.'
            : /max.*text|size/i.test(text)
              ? 'Diagram is too large.'
              : 'Diagram syntax error.';
          window.parent.postMessage({ type: 'mermaid-result', id: id, ok: false, error: reason }, '*');
        });
    } catch (err) {
      window.parent.postMessage({ type: 'mermaid-result', id: id, ok: false, error: 'Diagram syntax error.' }, '*');
    }
  });

  window.addEventListener('load', function() {
    if (window.mermaid) {
      window.parent.postMessage({ type: 'mermaid-ready' }, '*');
    } else {
      window.parent.postMessage({ type: 'mermaid-boot-error' }, '*');
    }
  });
})();`;

  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<style>html,body{margin:0;padding:0;font-family:${SYSTEM_FONT_STACK};}</style>`,
    `<script src="${safeUrl}"></script>`,
    `<script nonce="${safeNonce}">${bootScript}</script>`,
    '</head>',
    '<body></body>',
    '</html>',
  ].join('');
}

function clearTimers(): void {
  if (readyTimer !== null) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
  if (renderTimer !== null) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
}

function destroyFrame(): void {
  clearTimers();
  if (frame) {
    frame.remove();
    frame = null;
  }
  frameReady = false;
}

function settleResolve(job: PendingJob, svg: string): void {
  if (job.settled) return;
  job.settled = true;
  job.cleanupAbort?.();
  job.resolve(svg);
}

function settleReject(job: PendingJob, err: Error): void {
  if (job.settled) return;
  job.settled = true;
  job.cleanupAbort?.();
  job.reject(err);
}

function failAllQueued(message: string): void {
  const err = new Error(message);
  if (activeJob) {
    const job = activeJob;
    activeJob = null;
    settleReject(job, err);
  }
  while (queue.length > 0) {
    const job = queue.shift()!;
    settleReject(job, err);
  }
}

function handleMessage(event: MessageEvent): void {
  // Strictly accept messages only from our current renderer iframe window.
  if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'mermaid-ready') {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    frameReady = true;
    pumpQueue();
    return;
  }

  if (data.type === 'mermaid-boot-error') {
    destroyFrame();
    failAllQueued('Diagram renderer could not start.');
    return;
  }

  if (data.type === 'mermaid-result') {
    if (!activeJob || typeof data.id !== 'string' || data.id !== activeJob.id) return;
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    const job = activeJob;
    activeJob = null;

    if (!job.cancelled && !job.settled) {
      if (data.ok === true) {
        if (typeof data.svg !== 'string' || data.svg.length === 0) {
          settleReject(job, new Error('Diagram returned empty output.'));
        } else if (data.svg.length > MAX_MERMAID_SVG_BYTES) {
          settleReject(job, new Error('Diagram output exceeded the size limit.'));
        } else if (!/^\s*<svg[\s>]/i.test(data.svg)) {
          settleReject(job, new Error('Diagram returned invalid SVG output.'));
        } else {
          settleResolve(job, data.svg);
        }
      } else {
        const msg =
          typeof data.error === 'string' && data.error.trim().length > 0 && data.error.length <= 200
            ? data.error.trim()
            : 'Diagram syntax error.';
        settleReject(job, new Error(msg));
      }
    } else {
      job.cleanupAbort?.();
    }
    pumpQueue();
  }
}

function ensureMessageListener(): void {
  if (messageListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('message', handleMessage);
  messageListenerAttached = true;
}

async function ensureFrame(): Promise<void> {
  if (frame) return;
  ensureMessageListener();

  let scriptUrl: string;
  try {
    scriptUrl = await resolveMermaidScriptUrl();
  } catch {
    failAllQueued('Diagram renderer could not load.');
    return;
  }

  // Another call may have created the frame or cancelled all work while awaiting the URL.
  if (frame || (queue.length === 0 && !activeJob)) return;

  const nonce = randomUuid().replace(/-/g, '');
  let srcdoc: string;
  try {
    srcdoc = buildMermaidFrameSrcdoc(scriptUrl, nonce);
  } catch {
    failAllQueued('Diagram renderer could not start.');
    return;
  }

  const el = document.createElement('iframe');
  // Strict sandbox: scripts only, NEVER allow-same-origin.
  el.setAttribute('sandbox', 'allow-scripts');
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('tabindex', '-1');
  el.dataset.mermaidRenderer = 'true';
  el.style.cssText =
    'position:fixed;left:-10000px;top:-10000px;width:1200px;height:800px;border:0;opacity:0;pointer-events:none;';
  el.srcdoc = srcdoc;
  frame = el;
  frameReady = false;
  document.body.appendChild(el);

  readyTimer = setTimeout(() => {
    readyTimer = null;
    if (!frameReady) {
      destroyFrame();
      failAllQueued('Diagram renderer failed to start.');
    }
  }, config.readyTimeoutMs);
}

function pumpQueue(): void {
  if (activeJob) return;
  while (queue.length > 0 && (queue[0].cancelled || queue[0].settled)) {
    const dropped = queue.shift()!;
    dropped.cleanupAbort?.();
  }
  if (queue.length === 0) return;
  // If the shared frame was removed from the DOM or lost its window after becoming ready, rebuild it.
  if (frame && (!frame.isConnected || !frame.contentWindow)) {
    destroyFrame();
  }
  if (!frame) {
    void ensureFrame();
    return;
  }
  if (!frameReady || !frame.contentWindow) return;

  const next = queue.shift()!;
  activeJob = next;
  frame.contentWindow.postMessage(
    {
      type: 'mermaid-render',
      id: next.id,
      source: next.source,
      theme: next.dark ? 'dark' : 'light',
    },
    '*',
  );

  renderTimer = setTimeout(() => {
    renderTimer = null;
    const timedOut = activeJob;
    activeJob = null;
    destroyFrame();
    if (timedOut) {
      settleReject(timedOut, new Error('Diagram rendering timed out.'));
    }
    if (queue.length > 0) {
      pumpQueue();
    }
  }, config.renderTimeoutMs);
}

/** Renders a Mermaid definition inside the isolated sandboxed iframe and returns a validated SVG string. */
export function renderMermaidSvg(
  source: string,
  dark: boolean,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Diagram rendering cancelled.'));
  }
  if (source.length > MAX_MERMAID_SOURCE_CHARS) {
    return Promise.reject(
      new Error(`Diagram is too large (maximum ${MAX_MERMAID_SOURCE_CHARS.toLocaleString('en-US')} characters).`),
    );
  }
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return Promise.reject(new Error('Diagram rendering requires a browser.'));
  }

  return new Promise<string>((resolve, reject) => {
    const job: PendingJob = {
      id: randomUuid(),
      source,
      dark,
      cancelled: false,
      settled: false,
      resolve,
      reject,
    };

    if (signal) {
      const onAbort = () => {
        job.cancelled = true;
        const idx = queue.indexOf(job);
        if (idx >= 0) {
          queue.splice(idx, 1);
        }
        settleReject(job, new Error('Diagram rendering cancelled.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      job.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    queue.push(job);
    pumpQueue();
  });
}

/** Observes the app's `.dark` class on `<html>` without coupling to app store context. */
export function useIsDarkMode(): boolean {
  const read = () =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  const [dark, setDark] = useState(read);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    setDark(read());
    const observer = new MutationObserver(() => setDark(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  return dark;
}

/** Test-only hooks to inspect/configure the isolated renderer without touching production paths. */
export function configureMermaidRendererForTest(overrides: Partial<RendererConfig> = {}): void {
  if (overrides.renderTimeoutMs !== undefined) config.renderTimeoutMs = overrides.renderTimeoutMs;
  if (overrides.readyTimeoutMs !== undefined) config.readyTimeoutMs = overrides.readyTimeoutMs;
  if (overrides.assetUrlOverride !== undefined) config.assetUrlOverride = overrides.assetUrlOverride;
}

export function resetMermaidLoaderForTest(): void {
  destroyFrame();
  while (queue.length > 0) {
    const job = queue.shift()!;
    job.cleanupAbort?.();
  }
  if (activeJob) {
    activeJob.cleanupAbort?.();
    activeJob = null;
  }
  if (messageListenerAttached && typeof window !== 'undefined') {
    window.removeEventListener('message', handleMessage);
    messageListenerAttached = false;
  }
  resolvedScriptUrlPromise = null;
  config.renderTimeoutMs = DEFAULT_RENDER_TIMEOUT_MS;
  config.readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS;
  config.assetUrlOverride = null;
}

export function getMermaidRendererFrameForTest(): HTMLIFrameElement | null {
  return frame;
}
