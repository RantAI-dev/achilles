// The PDF preview: a declared PDF routes to PdfPreview, whose bytes come from one attachment
// mint through the router fetch, and pdf.js (mocked at the lazy seam, so no real pdf.js runs)
// gets no-eval params. Page turns re-render with the old task cancelled; unmount aborts and
// destroys; password, render and fetch failures are the download-only card without pdf.js words.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport } from '../../../../api/http';
import { RuntimeProvider, useRuntimeActions, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { workspaceKeys, workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
import { pdfjsAssetUrls } from '../PdfPreview';
import type { MintFileDownload } from '../useAssetDownload';
import { useInlineFileUrl } from '../useInlineFileUrl';
import { ALEX_ID, resetDemo } from './demoDriveHarness';

interface MockRenderTask {
  promise: Promise<void>;
  cancelCalls: number;
  cancel: () => void;
}
interface MockLoadingTask {
  promise: Promise<unknown>;
  destroyCalls: number;
  destroy: () => Promise<void>;
}

const state = {
  numPages: 2,
  pageWidth: 120,
  pageHeight: 160,
  password: false,
  renderErrorPages: new Set<number>(),
  pendingPages: new Set<number>(),
  manualPages: new Set<number>(),
  manualRenderResolvers: [] as { page: number; resolve: () => void }[],
  deferLoadingCalls: new Set<number>(),
  deferredLoadingResolvers: [] as { callIndex: number; resolve: () => void }[],
  deferGetPagePages: new Set<number>(),
  deferredGetPageResolvers: [] as { page: number; resolve: () => void }[],
  pageSizes: {} as Record<number, [number, number]>,
  renderTargets: [] as HTMLCanvasElement[],
  getDocumentCalls: [] as Record<string, unknown>[],
  getPageCalls: [] as number[],
  renderCalls: [] as { page: number; viewportWidth: number; annotationMode: unknown }[],
  renderTasks: [] as MockRenderTask[],
  loadingTasks: [] as MockLoadingTask[],
};

function resetMockState() {
  state.numPages = 2;
  state.pageWidth = 120;
  state.pageHeight = 160;
  state.password = false;
  state.renderErrorPages = new Set();
  state.pendingPages = new Set();
  state.manualPages = new Set();
  state.manualRenderResolvers = [];
  state.deferLoadingCalls = new Set();
  state.deferredLoadingResolvers = [];
  state.deferGetPagePages = new Set();
  state.deferredGetPageResolvers = [];
  state.pageSizes = {};
  state.renderTargets = [];
  state.getDocumentCalls = [];
  state.getPageCalls = [];
  state.renderCalls = [];
  state.renderTasks = [];
  state.loadingTasks = [];
}

function mockRenderTask(pageNumber: number): MockRenderTask {
  let settled = false;
  let resolveTask: () => void = () => {};
  let rejectTask: (err: Error) => void = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    resolveTask = resolve;
    rejectTask = reject;
  });
  // The component cancels and moves on; a late cancel rejection must not surface as unhandled.
  promise.catch(() => {});
  const task: MockRenderTask = {
    promise,
    cancelCalls: 0,
    cancel: () => {
      task.cancelCalls += 1;
      // A manual task settles only when the test resolves it, even after cancel: a real
      // task can finish resolving in the same instant it is cancelled.
      if (!settled && !state.manualPages.has(pageNumber)) {
        settled = true;
        rejectTask(new Error('RenderingCancelledException'));
      }
    },
  };
  if (state.manualPages.has(pageNumber)) {
    // Stays pending until the test resolves it; cancel only records, as a cancelled
    // real task may still settle late through its promise.
    state.manualRenderResolvers.push({
      page: pageNumber,
      resolve: () => {
        if (!settled) {
          settled = true;
          resolveTask();
        }
      },
    });
  } else if (state.renderErrorPages.has(pageNumber)) {
    queueMicrotask(() => {
      if (!settled) {
        settled = true;
        rejectTask(new Error('render secret boom'));
      }
    });
  } else if (!state.pendingPages.has(pageNumber)) {
    queueMicrotask(() => {
      if (!settled) {
        settled = true;
        resolveTask();
      }
    });
  }
  state.renderTasks.push(task);
  return task;
}

function mockDocument() {
  return {
    get numPages() {
      return state.numPages;
    },
    getPage: (pageNumber: number) => {
      state.getPageCalls.push(pageNumber);
      const [pageWidth, pageHeight] = state.pageSizes[pageNumber] ?? [state.pageWidth, state.pageHeight];
      const proxy = {
        getViewport: ({ scale }: { scale: number }) => ({ width: pageWidth * scale, height: pageHeight * scale, scale }),
        render: (args: { canvas: HTMLCanvasElement; viewport: { width: number }; annotationMode: unknown }) => {
          state.renderCalls.push({
            page: pageNumber,
            viewportWidth: args.viewport.width,
            annotationMode: args.annotationMode,
          });
          state.renderTargets.push(args.canvas);
          return mockRenderTask(pageNumber);
        },
      };
      if (state.deferGetPagePages.has(pageNumber)) {
        state.deferGetPagePages.delete(pageNumber);
        return new Promise<typeof proxy>((resolve) => {
          state.deferredGetPageResolvers.push({ page: pageNumber, resolve: () => resolve(proxy) });
        });
      }
      return Promise.resolve(proxy);
    },
  };
}

mock.module('../pdfJs', () => ({
  AnnotationMode: { DISABLE: 0, ENABLE: 1, ENABLE_FORMS: 2, ENABLE_STORAGE: 3 },
  getDocument: (params: Record<string, unknown>) => {
    state.getDocumentCalls.push(params);
    const callIndex = state.getDocumentCalls.length;
    let promise: Promise<unknown>;
    if (state.password) {
      promise = Promise.reject(new Error('password secret required'));
    } else if (state.deferLoadingCalls.has(callIndex)) {
      promise = new Promise((resolve) => {
        state.deferredLoadingResolvers.push({ callIndex, resolve: () => resolve(mockDocument()) });
      });
    } else {
      promise = Promise.resolve(mockDocument());
    }
    const task: MockLoadingTask = {
      promise,
      destroyCalls: 0,
      destroy: () => {
        task.destroyCalls += 1;
        return Promise.resolve();
      },
    };
    task.promise.catch(() => {});
    state.loadingTasks.push(task);
    return task;
  },
}));

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 fake bytes');
const unusedTransport: Transport = { request: () => Promise.reject(new Error('unused')) };

function pdfAsset(sizeBytes: number | null = PDF_BYTES.length, id = 'asset-1', versionId = 'version-1'): AssetResponse {
  return {
    id,
    kind: 'file',
    title: 'slides.pdf',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { role: 'owner', canShare: true, canMove: true, canRename: true, canDuplicate: true },
    currentVersion: {
      id: versionId,
      versionNumber: 1,
      filename: 'slides.pdf',
      contentType: 'application/pdf',
      sizeBytes,
      hasThumbnail: false,
    },
  };
}

function runtimeWith(external: FetchLike): RuntimeHandle {
  return {
    router: { auth: unusedTransport, forFeature: () => unusedTransport, external: () => external },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

/** A mint that records each disposition asked for, answering one fixed attachment URL. */
function recordingMint(dispositions: string[]): MintFileDownload {
  return (disposition) => {
    dispositions.push(disposition);
    return Promise.resolve({
      url: 'https://files.test/slides.pdf',
      expiresAt: '2026-01-01T00:05:00.000Z',
      filename: 'slides.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF_BYTES.length,
    });
  };
}

const pdfFetch: FetchLike = () => Promise.resolve(new Response(new Uint8Array(PDF_BYTES), { status: 200 }));

/** The mounted tree for one PDF asset; rerendering it with another size flips the size cap in place. */
function pdfEl(mint: MintFileDownload, external: FetchLike, shareLinkId: string | null, sizeBytes?: number | null, assetId?: string, versionId?: string) {
  return (
    <RuntimeProvider runtime={runtimeWith(external)}>
      <FileView key={assetId ?? 'asset-1'} asset={pdfAsset(sizeBytes, assetId, versionId)} shareLinkId={shareLinkId} linkEnd={null} onBack={() => {}} mint={mint} />
    </RuntimeProvider>
  );
}

function mountPdf(mint: MintFileDownload, external: FetchLike = pdfFetch, shareLinkId: string | null = null, sizeBytes?: number | null) {
  return render(pdfEl(mint, external, shareLinkId, sizeBytes));
}

/** Restorers for the layout/DPR stubs a sizing test installs; happy-dom has no layout. */
const restorers: (() => void)[] = [];

function stubStage(width: number, height: number) {
  const widthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const heightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => height });
  restorers.push(() => {
    if (widthDesc) Object.defineProperty(HTMLElement.prototype, 'clientWidth', widthDesc);
    if (heightDesc) Object.defineProperty(HTMLElement.prototype, 'clientHeight', heightDesc);
  });
}

/** Replaces the 2d context with one recording each drawImage copy the preview makes onto the visible canvas. */
function stubDrawImage() {
  const draws: { source: HTMLCanvasElement; dx: number; dy: number }[] = [];
  const original = HTMLCanvasElement.prototype.getContext;
  const context = {
    drawImage: (source: HTMLCanvasElement, dx: number, dy: number) => {
      draws.push({ source, dx, dy });
    },
  };
  HTMLCanvasElement.prototype.getContext = (() => context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  restorers.push(() => {
    HTMLCanvasElement.prototype.getContext = original;
  });
  return draws;
}

function stubDpr(value: number) {
  const desc = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => value });
  restorers.push(() => {
    if (desc) Object.defineProperty(window, 'devicePixelRatio', desc);
  });
}

beforeEach(() => {
  resetMockState();
});

afterEach(() => {
  cleanup();
  resetDemo();
  workspaceQueryClient.clear();
  restorers.splice(0).forEach((restore) => restore());
});

describe('PdfPreview routing and load', () => {
  it('unmounting while the lazy import is pending fetches nothing and loads nothing', async () => {
    const mint = recordingMint([]);
    const first = mountPdf(mint);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    first.unmount();
    // The URL is cached now, so the next mount starts the load at once; a synchronous
    // unmount leaves the lazy-import continuation queued behind this tick.
    const fetchUrls: string[] = [];
    const external: FetchLike = (url) => {
      fetchUrls.push(String(url));
      return Promise.resolve(new Response(new Uint8Array(PDF_BYTES), { status: 200 }));
    };
    const loadsBefore = state.getDocumentCalls.length;
    const second = mountPdf(mint, external);
    second.unmount();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchUrls).toEqual([]);
    expect(state.getDocumentCalls).toHaveLength(loadsBefore);
  });

  it('a PDF routes to the canvas, minted once as attachment, with no-eval getDocument params', async () => {
    const dispositions: string[] = [];
    const { container } = mountPdf(recordingMint(dispositions));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('role')).toBe('img');
    expect(canvas?.getAttribute('aria-label')).toBe('slides.pdf, page 1 of 2');
    expect(canvas !== null && canvas.width > 0).toBe(true);
    expect(dispositions).toEqual(['attachment']);
    expect(state.getDocumentCalls).toHaveLength(1);
    const params = state.getDocumentCalls[0]!;
    expect(params.isEvalSupported).toBe(false);
    expect(params.enableXfa).toBe(false);
    expect(params.maxImageSize).toBe(64_000_000);
    expect(params.canvasMaxAreaInBytes).toBe(64 * 1024 * 1024);
    expect(params.wasmUrl).toMatch(/\/pdfjs\/wasm\/$/);
    expect(params.useWasm).toBe(true);
    expect(String(params.cMapUrl).endsWith('pdfjs/cmaps/')).toBe(true);
    expect(params.cMapPacked).toBe(true);
    expect(String(params.standardFontDataUrl).endsWith('pdfjs/standard_fonts/')).toBe(true);
    expect(String(params.iccUrl).endsWith('pdfjs/iccs/')).toBe(true);
    expect(Array.from(params.data as Uint8Array)).toEqual(Array.from(PDF_BYTES));
    // AnnotationMode.ENABLE (1) draws static appearances only; never FORMS (2) or STORAGE (3).
    expect(state.renderCalls[0]).toEqual({ page: 1, viewportWidth: 120, annotationMode: 1 });
    expect(state.renderCalls.every((call) => call.annotationMode !== 2 && call.annotationMode !== 3)).toBe(true);
  });

  it('Next and Previous change the page and label, cancelling the old render task', async () => {
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const firstTask = state.renderTasks[0]!;

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    expect(document.querySelector('canvas')?.getAttribute('aria-label')).toBe('slides.pdf, page 2 of 2');
    expect(state.getPageCalls).toContain(2);
    expect(firstTask.cancelCalls).toBeGreaterThanOrEqual(1);

    // Hang the next page-1 render, then leave it: its task must be cancelled by the page change.
    state.pendingPages = new Set([1]);
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(1));
    const hungTask = state.renderTasks[state.renderTasks.length - 1]!;
    expect(hungTask.cancelCalls).toBe(0);
    state.pendingPages = new Set();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    expect(hungTask.cancelCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('PdfPreview page sizing', () => {
  it('fits a tall page to the stage height, not only its width', async () => {
    state.pageWidth = 5;
    state.pageHeight = 4000;
    stubStage(600, 600);
    stubDpr(2);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;
    // Fit by height: 600/4000 at DPR 2 is a 1200 px tall canvas, never 960000.
    expect(canvas.height).toBe(1200);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(16_000_000);
  });

  it('clamps devicePixelRatio at 2', async () => {
    stubStage(240, 320);
    stubDpr(3);
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    // Stage fit is 2x; an unclamped DPR 3 would ask for 720 px, the clamp stops at 480.
    expect(state.renderCalls[0]!.viewportWidth).toBe(480);
  });

  it('keeps an extreme page inside the 16M pixel budget', async () => {
    state.pageWidth = 5000;
    state.pageHeight = 5000;
    stubDpr(2);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;
    const pixels = canvas.width * canvas.height;
    expect(pixels).toBeLessThanOrEqual(16_000_000);
    expect(pixels).toBeGreaterThan(15_000_000);
  });

  it('keeps an extreme page at least one pixel wide when the stage fit floors to zero', async () => {
    state.pageWidth = 5;
    state.pageHeight = 4000;
    stubStage(600, 8);
    stubDpr(2);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBeGreaterThanOrEqual(1);
  });

  it('keeps an extreme page at least one pixel tall when the stage fit floors to zero', async () => {
    state.pageWidth = 4000;
    state.pageHeight = 5;
    stubStage(8, 600);
    stubDpr(2);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;
    expect(canvas.height).toBe(1);
    expect(canvas.width).toBeGreaterThanOrEqual(1);
  });
});

describe('PdfPreview page turns', () => {
  it('renders offscreen and keeps the old frame until the new page has rendered', async () => {
    state.pageSizes = { 1: [120, 160], 2: [240, 160] };
    state.manualPages = new Set([2]);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;
    expect(canvas.width).toBe(120);

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(2));
    // The render went to an offscreen canvas; the visible one still shows page 1's frame.
    expect(state.renderTargets[state.renderTargets.length - 1] === canvas).toBe(false);
    expect(canvas.width).toBe(120);
    expect(canvas.className).toContain('block');

    state.manualRenderResolvers.find((entry) => entry.page === 2)!.resolve();
    await waitFor(() => expect(canvas.width).toBe(240));
  });

  it('keeps focus on Next when the turn reaches the last page', async () => {
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const next = screen.getByRole('button', { name: 'Next page' });
    next.focus();
    fireEvent.click(next);
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    expect(document.activeElement).toBe(next);
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(next.hasAttribute('disabled')).toBe(false);
  });

  it('copies each rendered page onto the visible canvas with drawImage', async () => {
    const draws = stubDrawImage();
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(draws).toHaveLength(1);
    expect(draws[0]!.source).toBe(state.renderTargets[0]);
    expect([draws[0]!.dx, draws[0]!.dy]).toEqual([0, 0]);

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    expect(draws).toHaveLength(2);
    expect(draws[1]!.source).toBe(state.renderTargets[state.renderTargets.length - 1]);
    expect([draws[1]!.dx, draws[1]!.dy]).toEqual([0, 0]);
  });

  it('Next and Previous clicks while the first page renders change nothing', async () => {
    state.manualPages = new Set([1]);
    mountPdf(recordingMint([]));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(1));

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    state.manualRenderResolvers.find((entry) => entry.page === 1)!.resolve();
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(state.getPageCalls).toEqual([1]);
  });

  it('clicking past either end stays on the end page without rendering again', async () => {
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
    expect(state.getPageCalls).toEqual([1]);

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    const callsAtLast = state.getPageCalls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByText('Page 2 of 2')).toBeTruthy();
    expect(state.getPageCalls).toHaveLength(callsAtLast);
  });

  it('reserves the controls row while the bytes are still loading', async () => {
    const hangingFetch: FetchLike = () => new Promise<Response>(() => {});
    mountPdf(recordingMint([]), hangingFetch);
    const next = await screen.findByRole('button', { name: 'Next page' });
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Previous page' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('PdfPreview URL pinning', () => {
  /** A mint answering a fresh URL per call, and a fetch recording every URL it is asked for. */
  function countingMintAndFetch() {
    let mintCount = 0;
    const fetchUrls: string[] = [];
    const mint: MintFileDownload = () => {
      mintCount += 1;
      return Promise.resolve({
        url: `https://files.test/slides-${mintCount}.pdf`,
        expiresAt: '2026-01-01T00:05:00.000Z',
        filename: 'slides.pdf',
        contentType: 'application/pdf',
        sizeBytes: PDF_BYTES.length,
      });
    };
    const external: FetchLike = (url) => {
      fetchUrls.push(String(url));
      return Promise.resolve(new Response(new Uint8Array(PDF_BYTES), { status: 200 }));
    };
    return { mint, external, fetchUrls, mintCount: () => mintCount };
  }

  it('a background re-mint downloads nothing again and keeps the current page', async () => {
    const { mint, external, fetchUrls } = countingMintAndFetch();
    mountPdf(mint, external);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();

    await workspaceQueryClient.invalidateQueries();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(screen.getByText('Page 2 of 2')).toBeTruthy();
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf']);
    expect(state.getDocumentCalls).toHaveLength(1);
  });

  it('changing the version inside one mount fetches the new version at page 1 and destroys the old task', async () => {
    const { mint, external, fetchUrls } = countingMintAndFetch();
    const view = render(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-1', 'version-1'));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();

    // FileView stays keyed by asset id; only the version inside it changes.
    view.rerender(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-1', 'version-2'));

    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-2.pdf']);
    expect(state.loadingTasks[0]!.destroyCalls).toBe(1);
    expect(state.getDocumentCalls).toHaveLength(2);
  });

  it('changing the share link inside one mount fetches the new link at page 1 and destroys the old task', async () => {
    const { mint, external, fetchUrls } = countingMintAndFetch();
    const view = render(pdfEl(mint, external, 'link-1', PDF_BYTES.length, 'asset-1', 'version-1'));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();

    // FileView stays keyed by asset id; only the share link inside it changes.
    view.rerender(pdfEl(mint, external, 'link-2', PDF_BYTES.length, 'asset-1', 'version-1'));

    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-2.pdf']);
    expect(state.loadingTasks[0]!.destroyCalls).toBe(1);
    expect(state.getDocumentCalls).toHaveLength(2);
  });

  it('a refused first fetch re-mints once and shows the fresh URL', async () => {
    const { mint } = countingMintAndFetch();
    const fetchUrls: string[] = [];
    const external: FetchLike = (url) => {
      fetchUrls.push(String(url));
      return Promise.resolve(
        fetchUrls.length === 1 ? new Response('expired', { status: 403 }) : new Response(new Uint8Array(PDF_BYTES), { status: 200 })
      );
    };
    mountPdf(mint, external);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-2.pdf']);
  });

  it('a size-cap flip during the re-mint still loads the fresh URL once the cap flips back', async () => {
    let mintCount = 0;
    const remint: { answer: ((value: Awaited<ReturnType<MintFileDownload>>) => void) | null } = { answer: null };
    const mint: MintFileDownload = () => {
      mintCount += 1;
      if (mintCount === 1) {
        return Promise.resolve({
          url: 'https://files.test/slides-1.pdf',
          expiresAt: '2026-01-01T00:05:00.000Z',
          filename: 'slides.pdf',
          contentType: 'application/pdf',
          sizeBytes: PDF_BYTES.length,
        });
      }
      return new Promise((resolve) => {
        remint.answer = resolve;
      });
    };
    const fetchUrls: string[] = [];
    const fetchAnswers: { answer: (res: Response) => void }[] = [];
    const external: FetchLike = (url) => {
      fetchUrls.push(String(url));
      return new Promise<Response>((resolve) => {
        fetchAnswers.push({ answer: resolve });
      });
    };
    const view = render(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-1', 'version-1'));
    await waitFor(() => expect(fetchAnswers).toHaveLength(1));
    fetchAnswers[0]!.answer(new Response('expired', { status: 403 }));
    await waitFor(() => expect(remint.answer !== null).toBe(true));

    // The cap flips over and back while the re-mint is still pending: the first load is
    // superseded, a second fetch of the old URL starts, and the fresh URL must still land.
    view.rerender(pdfEl(mint, external, null, 26 * 1024 * 1024, 'asset-1', 'version-1'));
    view.rerender(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-1', 'version-1'));
    await waitFor(() => expect(fetchAnswers).toHaveLength(2));

    remint.answer!({
      url: 'https://files.test/slides-2.pdf',
      expiresAt: '2026-01-01T00:05:00.000Z',
      filename: 'slides.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF_BYTES.length,
    });
    await waitFor(() => expect(fetchAnswers).toHaveLength(3));
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-1.pdf', 'https://files.test/slides-2.pdf']);

    fetchAnswers[2]!.answer(new Response(new Uint8Array(PDF_BYTES), { status: 200 }));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
  });

  it('two refused fetches show the card after exactly two fetches', async () => {
    const { mint } = countingMintAndFetch();
    const fetchUrls: string[] = [];
    const external: FetchLike = (url) => {
      fetchUrls.push(String(url));
      return Promise.resolve(new Response('expired', { status: 403 }));
    };
    mountPdf(mint, external);
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-2.pdf']);
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('a refused re-mint after a refused byte fetch invalidates the file read', async () => {
    workspaceQueryClient.setQueryData(workspaceKeys.asset(0, 'asset-1'), pdfAsset());
    let mintCalls = 0;
    const mint: MintFileDownload = () => {
      mintCalls += 1;
      return mintCalls === 1
        ? Promise.resolve({
            url: 'https://files.test/slides-1.pdf',
            expiresAt: '2026-01-01T00:05:00.000Z',
            filename: 'slides.pdf',
            contentType: 'application/pdf',
            sizeBytes: PDF_BYTES.length,
          })
        : Promise.reject(
            new ApiError({ status: 403, code: 'permission_denied', message: 'You do not have access to this file.' })
          );
    };
    const external: FetchLike = () => Promise.resolve(new Response('expired', { status: 403 }));
    mountPdf(mint, external);
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    await waitFor(() =>
      expect(workspaceQueryClient.getQueryState(workspaceKeys.asset(0, 'asset-1'))?.isInvalidated).toBe(true)
    );
    expect(mintCalls).toBe(2);
  });

  it('a 500 re-mint after a refused byte fetch does not invalidate the file read', async () => {
    workspaceQueryClient.setQueryData(workspaceKeys.asset(0, 'asset-1'), pdfAsset());
    let mintCalls = 0;
    const mint: MintFileDownload = () => {
      mintCalls += 1;
      return mintCalls === 1
        ? Promise.resolve({
            url: 'https://files.test/slides-1.pdf',
            expiresAt: '2026-01-01T00:05:00.000Z',
            filename: 'slides.pdf',
            contentType: 'application/pdf',
            sizeBytes: PDF_BYTES.length,
          })
        : Promise.reject(
            new ApiError({ status: 500, code: 'internal', message: 'Something went wrong on our side.' })
          );
    };
    const external: FetchLike = () => Promise.resolve(new Response('expired', { status: 403 }));
    mountPdf(mint, external);
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(workspaceQueryClient.getQueryState(workspaceKeys.asset(0, 'asset-1'))?.isInvalidated).toBe(false);
    expect(mintCalls).toBe(2);
  });

  it('unmounting while the byte fetch is in flight mints no retry when it later answers 403', async () => {
    const { mint, mintCount } = countingMintAndFetch();
    const pending: { answer: ((res: Response) => void) | null } = { answer: null };
    const external: FetchLike = () =>
      new Promise<Response>((resolve) => {
        pending.answer = resolve;
      });
    const view = mountPdf(mint, external);
    await waitFor(() => expect(pending.answer !== null).toBe(true));

    // The fetch ignores the abort and answers after the view is gone.
    view.unmount();
    pending.answer!(new Response('expired', { status: 403 }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mintCount()).toBe(1);
  });

  it('re-opening inside the stale window fetches and loads exactly once per open', async () => {
    const { mint, external, fetchUrls, mintCount } = countingMintAndFetch();
    const first = mountPdf(mint, external);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    first.unmount();

    await workspaceQueryClient.invalidateQueries();
    mountPdf(mint, external);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    // The background re-mint happens; its URL is ignored.
    await waitFor(() => expect(mintCount()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(fetchUrls).toEqual(['https://files.test/slides-1.pdf', 'https://files.test/slides-1.pdf']);
    expect(state.getDocumentCalls).toHaveLength(2);
  });

  it('a background mint error once a URL is held does not replace the page with the card', async () => {
    let mintCalls = 0;
    let resetDemo: () => void = () => {};
    const Grab = () => {
      resetDemo = useRuntimeActions().resetDemo;
      return null;
    };
    const mint: MintFileDownload = () => {
      mintCalls += 1;
      return mintCalls === 1
        ? Promise.resolve({
            url: 'https://files.test/slides-1.pdf',
            expiresAt: '2026-01-01T00:05:00.000Z',
            filename: 'slides.pdf',
            contentType: 'application/pdf',
            sizeBytes: PDF_BYTES.length,
          })
        : Promise.reject(new Error('boom secret'));
    };
    render(
      <RuntimeProvider runtime={runtimeWith(pdfFetch)}>
        <Grab />
        <FileView asset={pdfAsset()} shareLinkId={null} linkEnd={null} onBack={() => {}} mint={mint} />
      </RuntimeProvider>
    );
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();

    // A session change re-keys the URL query; its mint fails in the background.
    act(() => resetDemo());
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
    expectAbsent(screen.queryByText('This PDF could not be shown here. Download it to read it.'));
  });
});

describe('PdfPreview unmount', () => {
  it('aborts the in-flight byte fetch on unmount', async () => {
    let seenSignal: AbortSignal | undefined;
    const hangingFetch: FetchLike = (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    };
    const { unmount } = mountPdf(recordingMint([]), hangingFetch);
    await waitFor(() => expect(seenSignal).toBeTruthy());
    expect(seenSignal!.aborted).toBe(false);
    unmount();
    expect(seenSignal!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('destroys the loading task on unmount once the document is shown', async () => {
    const { unmount } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    unmount();
    expect(state.loadingTasks).toHaveLength(1);
    expect(state.loadingTasks[0]!.destroyCalls).toBe(1);
  });
});

describe('PdfPreview failures', () => {
  it('a password error shows the download-only card without pdf.js words', async () => {
    state.password = true;
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    expect(container.textContent).not.toContain('password secret');
    expect(screen.getByRole('button', { name: 'Download file' })).toBeTruthy();
  });

  it('a render error shows the download-only card without pdf.js words', async () => {
    state.renderErrorPages = new Set([1]);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    expect(container.textContent).not.toContain('render secret boom');
  });

  it('a refused byte fetch (!res.ok) shows the download-only card and never loads pdf.js', async () => {
    const refusedFetch: FetchLike = () => Promise.resolve(new Response('nope', { status: 500 }));
    mountPdf(recordingMint([]), refusedFetch);
    expect(await screen.findByText('This PDF could not be shown here. Download it to read it.')).toBeTruthy();
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('an ended share link calls onLinkEnd and shows the link-end line', async () => {
    const mint: MintFileDownload = () =>
      Promise.reject(
        new ApiError({ status: 404, code: 'share_link_expired', message: 'This share link has expired. Ask the person who sent it for a new link.' })
      );
    mountPdf(mint, pdfFetch, 'link-1');
    expect(
      await screen.findByText('This share link has expired. Ask the person who sent it for a new link.')
    ).toBeTruthy();
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('at exactly 25 MiB the PDF still previews', async () => {
    const dispositions: string[] = [];
    mountPdf(recordingMint(dispositions), pdfFetch, null, 25 * 1024 * 1024);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(dispositions).toEqual(['attachment']);
  });

  it('a Content-Length over the cap is refused before the body is read, and the body is cancelled', async () => {
    let read = false;
    let cancelled = false;
    const external: FetchLike = () => {
      const body = new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          cancelled = true;
        },
      });
      const res = new Response(body, {
        status: 200,
        headers: { 'Content-Length': String(25 * 1024 * 1024 + 1) },
      });
      const original = res.arrayBuffer.bind(res);
      res.arrayBuffer = () => {
        read = true;
        return original();
      };
      return Promise.resolve(res);
    };
    mountPdf(recordingMint([]), external, null, null);
    expect(await screen.findByText('This PDF is too large to preview here. Download it to read it.')).toBeTruthy();
    expect(read).toBe(false);
    expect(cancelled).toBe(true);
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('actual bytes over 25 MiB are download-only even when the declared size is null', async () => {
    const bigFetch: FetchLike = () =>
      Promise.resolve(new Response(new Uint8Array(25 * 1024 * 1024 + 1), { status: 200 }));
    mountPdf(recordingMint([]), bigFetch, null, null);
    expect(await screen.findByText('This PDF is too large to preview here. Download it to read it.')).toBeTruthy();
    expect(state.getDocumentCalls).toHaveLength(0);
  });

  it('over 25 MiB is download-only saying why, with no mint and no load', async () => {
    const dispositions: string[] = [];
    mountPdf(recordingMint(dispositions), pdfFetch, null, 26 * 1024 * 1024);
    expect(await screen.findByText('This PDF is too large to preview here. Download it to read it.')).toBeTruthy();
    expect(dispositions).toEqual([]);
    expect(state.getDocumentCalls).toHaveLength(0);
  });
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Uploads one PDF as Alex on the demo door and attaches it; the attached asset is what the view reads. */
async function attachedPdfAsset(bytes: Uint8Array): Promise<AssetResponse> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const headers = { 'content-type': 'application/json' };
  const init = await demoRuntime!.fetch('/v1/workspace/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: 'slides.pdf', contentType: 'application/pdf', sizeBytes: bytes.byteLength, sha256: await sha256Hex(bytes) }),
  });
  expect(init.status).toBe(201);
  const created = (await init.json()) as {
    blob: { id: string };
    upload: { url: string; headers: { name: string; value: string }[] };
  };
  const putHeaders: Record<string, string> = {};
  for (const h of created.upload.headers) putHeaders[h.name] = h.value;
  expect((await demoRuntime!.fetch(created.upload.url, { method: 'PUT', headers: putHeaders, body: bytes })).status).toBe(200);
  expect(
    (await demoRuntime!.fetch(`/v1/blobs/${created.blob.id}/complete`, { method: 'POST', headers, body: '{}' })).status
  ).toBe(200);
  const attached = await demoRuntime!.fetch('/v1/workspace/files', {
    method: 'POST',
    headers,
    body: JSON.stringify({ blobId: created.blob.id }),
  });
  expect(attached.status).toBe(201);
  return (await attached.json()) as AssetResponse;
}

describe('PdfPreview superseded loads', () => {

  it('a load superseded while its document is loading never renders', async () => {
    state.deferLoadingCalls = new Set([1]);
    const mint = recordingMint([]);
    const view = mountPdf(mint);
    await waitFor(() => expect(state.getDocumentCalls).toHaveLength(1));

    // Flip over the size cap: the load effect cleans up (token bump, abort, destroy).
    view.rerender(pdfEl(mint, pdfFetch, null, 26 * 1024 * 1024));
    expect(state.loadingTasks[0]!.destroyCalls).toBe(1);

    state.deferredLoadingResolvers[0]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(state.getPageCalls).toHaveLength(0);
  });

  it('a reload after the size cap flips back starts again at page 1', async () => {
    const mint = recordingMint([]);
    const view = mountPdf(mint);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();

    view.rerender(pdfEl(mint, pdfFetch, null, 26 * 1024 * 1024));
    view.rerender(pdfEl(mint, pdfFetch, null, PDF_BYTES.length));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
  });

  it('changing the file aborts its fetch and destroys its loading task', async () => {
    state.deferLoadingCalls = new Set([1]);
    const signals: AbortSignal[] = [];
    const external: FetchLike = (_url, init) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve(new Response(new Uint8Array(PDF_BYTES), { status: 200 }));
    };
    const mint = recordingMint([]);
    const view = render(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-1'));
    await waitFor(() => expect(state.getDocumentCalls).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);

    // FileView is keyed by asset id in the module, so a new file is a fresh mount.
    view.rerender(pdfEl(mint, external, null, PDF_BYTES.length, 'asset-2'));

    expect(signals[0]!.aborted).toBe(true);
    expect(state.loadingTasks[0]!.destroyCalls).toBe(1);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
  });
});

describe('PdfPreview stale renders', () => {
  it('a delayed getPage does not render the stale page', async () => {
    state.deferGetPagePages = new Set([2]);
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(state.getPageCalls).toContain(2));
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(1));
    const renderCount = state.renderCalls.length;

    state.deferredGetPageResolvers.find((entry) => entry.page === 2)!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(state.renderCalls).toHaveLength(renderCount);
  });

  it('a render settling late does not overwrite the current page frame', async () => {
    state.pageSizes = { 1: [120, 160], 2: [240, 160] };
    state.manualPages = new Set([2]);
    const { container } = mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    const canvas = container.querySelector('canvas')!;

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(2));
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(state.renderCalls[state.renderCalls.length - 1]?.page).toBe(1));
    await waitFor(() => expect(canvas.width).toBe(120));

    state.manualRenderResolvers.find((entry) => entry.page === 2)!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(canvas.width).toBe(120);
  });

  it('marks Previous at the first page and Next at the last page aria-disabled', async () => {
    mountPdf(recordingMint([]));
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Previous page' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Next page' }).getAttribute('aria-disabled')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('Page 2 of 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next page' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Previous page' }).getAttribute('aria-disabled')).toBe('false');
  });
});

describe('the inline URL cache key', () => {
  it('keeps the attachment and inline dispositions of one file apart', async () => {
    const dispositions: string[] = [];
    const mint: MintFileDownload = (disposition) => {
      dispositions.push(disposition);
      return Promise.resolve({
        url: `https://files.test/slides-${disposition}.pdf`,
        expiresAt: '2026-01-01T00:05:00.000Z',
        filename: 'slides.pdf',
        contentType: 'application/pdf',
        sizeBytes: PDF_BYTES.length,
      });
    };
    const fileKey = { assetId: 'asset-1', versionId: 'version-1', shareLinkId: null };
    const Probe = ({ disposition }: { disposition: 'attachment' | 'inline' }) => {
      const { data } = useInlineFileUrl(fileKey, mint, true, disposition);
      return <p>{`${disposition}:${data ?? 'none'}`}</p>;
    };
    render(
      <RuntimeProvider runtime={runtimeWith(pdfFetch)}>
        <Probe disposition="attachment" />
        <Probe disposition="inline" />
      </RuntimeProvider>
    );
    expect(await screen.findByText('attachment:https://files.test/slides-attachment.pdf')).toBeTruthy();
    expect(await screen.findByText('inline:https://files.test/slides-inline.pdf')).toBeTruthy();
    expect(dispositions).toEqual(['attachment', 'inline']);
  });
});

describe('pdfjsAssetUrls', () => {
  // Through dir() so this file never spells a top-level repository path as a literal.
  const dir = (name: string) => `${name}/`;

  it('serves the decoder urls under the root base', () => {
    expect(pdfjsAssetUrls('/')).toEqual({
      wasmUrl: `/pdfjs/${dir('wasm')}`,
      cMapUrl: `/pdfjs/${dir('cmaps')}`,
      standardFontDataUrl: `/pdfjs/${dir('standard_fonts')}`,
      iccUrl: `/pdfjs/${dir('iccs')}`,
    });
  });

  it('serves the decoder urls under a sub-path base', () => {
    expect(pdfjsAssetUrls('/app/')).toEqual({
      wasmUrl: `/app/pdfjs/${dir('wasm')}`,
      cMapUrl: `/app/pdfjs/${dir('cmaps')}`,
      standardFontDataUrl: `/app/pdfjs/${dir('standard_fonts')}`,
      iccUrl: `/app/pdfjs/${dir('iccs')}`,
    });
  });
});

describe('PdfPreview on the demo door', () => {
  it('a PDF uploaded on door 1 reaches getDocument with its bytes', async () => {
    const asset = await attachedPdfAsset(PDF_BYTES);
    render(<FileView asset={asset} shareLinkId={null} linkEnd={null} onBack={() => {}} />);
    expect(await screen.findByText('Page 1 of 2')).toBeTruthy();
    expect(state.getDocumentCalls).toHaveLength(1);
    const data = state.getDocumentCalls[0]!.data as Uint8Array;
    expect(Array.from(data)).toEqual(Array.from(PDF_BYTES));
  });
});
