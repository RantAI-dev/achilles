import React, { useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { useRuntime } from '../../../api/RuntimeProvider';
import { Button } from '../../../components/ui/button';
import { PDF_PREVIEW_MAX_BYTES } from './filePreviewKind';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from './pdfJs';
import { isShareLinkEndError, type MintFileDownload } from './useAssetDownload';
import { useInlineFileUrl, type InlineFileKey } from './useInlineFileUrl';

interface PdfPreviewProps {
  mint: MintFileDownload;
  fileKey: InlineFileKey;
  filename: string;
  sizeBytes: number | null;
  onDownload: () => void;
  /** Tells the file view the link ended, with the error registry's wording for the refusal. */
  onLinkEnd: (message: string) => void;
}

type PdfPhase = 'loading' | 'ready' | 'failed';

/** Canvas pixel ceiling for one page: 16M px (~64 MiB of RGBA) bounds memory on tall pages. */
const PDF_MAX_CANVAS_PIXELS = 16_000_000;

/** The same-origin decoder URLs under a vite base (`/` or `/app/`): pdf.js fetches `<base>pdfjs/…`. */
export function pdfjsAssetUrls(base: string) {
  const assetBase = `${base || '/'}pdfjs/`;
  return {
    wasmUrl: `${assetBase}wasm/`,
    cMapUrl: `${assetBase}cmaps/`,
    standardFontDataUrl: `${assetBase}standard_fonts/`,
    iccUrl: `${assetBase}iccs/`,
  };
}

/** The same height the image and video stages reserve, so the page does not shift as a PDF loads. */
const PDF_STAGE =
  'flex h-[min(60vh,32rem)] min-h-56 w-full items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30';

/** The download-only card, with the reason there is no preview here. */
const PdfDownloadOnlyCard: React.FC<{ message: string; onDownload: () => void }> = ({ message, onDownload }) => (
  <div className="flex min-h-40 flex-col items-center justify-center gap-4 rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
    <p className="max-w-md text-sm text-muted-foreground">{message}</p>
    <Button type="button" variant="default" size="md" onClick={onDownload} aria-label="Download file">
      Download file
    </Button>
  </div>
);

/**
 * A PDF on a canvas, from its attachment bytes. pdf.js loads lazily behind `./pdfJs` only when
 * this mounts, and renders page by page with the bare canvas API: no viewer, annotation or text
 * layer and no interactive forms (AnnotationMode.ENABLE draws only static annotation appearance
 * streams: highlights, stamps, filled values), so no embedded script ever runs. Any failure
 * (password, damage, a refused fetch) is the download-only card, never pdf.js's own words.
 */
export const PdfPreview: React.FC<PdfPreviewProps> = ({ mint, fileKey, filename, sizeBytes, onDownload, onLinkEnd }) => {
  const external = useRuntime().router.external('workspace');
  const externalRef = useRef(external);
  externalRef.current = external;
  const onLinkEndRef = useRef(onLinkEnd);
  onLinkEndRef.current = onLinkEnd;
  const tooLarge =
    sizeBytes !== null && Number.isFinite(sizeBytes) && sizeBytes > PDF_PREVIEW_MAX_BYTES;
  const { data, error, isError, refetch } = useInlineFileUrl(fileKey, mint, !tooLarge, 'attachment');
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  // Pin the first URL this mounted view gets: FileView is keyed by asset id, so one mount is
  // one file, and a background re-mint must not restart the load (a second download, page 1).
  // The one exception is a refused fetch below, which re-pins to a fresh URL exactly once.
  const [pinnedUrl, setPinnedUrl] = useState<string | null>(null);
  if (pinnedUrl === null && data) setPinnedUrl(data);
  const url = pinnedUrl;
  const [phase, setPhase] = useState<PdfPhase>('loading');
  const [bytesTooLarge, setBytesTooLarge] = useState(false);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const annotationModeRef = useRef(0);
  const loadTokenRef = useRef(0);
  const renderTokenRef = useRef(0);
  const retriedRef = useRef(false);

  useEffect(() => {
    if (!isError) return;
    // A background re-mint failing after a URL is held must not replace a shown page.
    if (pinnedUrl !== null) return;
    if (isShareLinkEndError(error)) onLinkEndRef.current(formatMutationError(error));
    else setPhase('failed');
  }, [isError, error, pinnedUrl]);

  // Load the document once per minted URL: lazy pdf.js, the passthrough fetch through the
  // router (so the demo door's bytes arrive the same way), then getDocument on the bytes.
  useEffect(() => {
    if (tooLarge || url === null) return;
    const controller = new AbortController();
    const token = ++loadTokenRef.current;
    // Cleanup bumps the token in the same step as it aborts, so the token alone names a
    // superseded load; the abort still cancels the fetch itself.
    const stale = () => loadTokenRef.current !== token;
    setPhase('loading');
    setBytesTooLarge(false);
    setDoc(null);
    setNumPages(0);
    setPage(1);
    void (async () => {
      try {
        const pdfjs = await import('./pdfJs');
        if (stale()) return;
        // ENABLE (never ENABLE_FORMS / ENABLE_STORAGE): static appearance streams only.
        annotationModeRef.current = pdfjs.AnnotationMode.ENABLE;
        const res = await externalRef.current(url, { signal: controller.signal });
        if (!res.ok) {
          // A cached URL can outlive its 300 s signing life inside the query's stale window, so
          // a refusal is not yet fatal: re-mint once, and restart the load only on a changed URL.
          // An abort never reaches here (the fetch rejects instead), so this stays one retry.
          if (!retriedRef.current && !stale()) {
            retriedRef.current = true;
            const fresh = (await refetchRef.current()).data;
            if (fresh && fresh !== url) {
              setPinnedUrl(fresh);
              return;
            }
          }
          throw new Error('download refused');
        }
        // A declared length over the cap refuses before the body is read; the byte check
        // below still binds when the header is absent or lies under.
        const declaredLength = Number(res.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > PDF_PREVIEW_MAX_BYTES) {
          setBytesTooLarge(true);
          void res.body?.cancel();
          return;
        }
        const bytes = await res.arrayBuffer();
        if (stale()) return;
        // The declared size can be null or wrong; the cap binds on the bytes actually fetched.
        if (bytes.byteLength > PDF_PREVIEW_MAX_BYTES) {
          setBytesTooLarge(true);
          return;
        }
        // isEvalSupported is not a v6 DocumentInitParameters field (eval support was removed
        // upstream); it is still passed so the no-eval contract holds by construction.
        // maxImageSize / canvasMaxAreaInBytes are DocumentInitParameters in pdf.js v6.
        // maxImageSize 64M px: a 600 dpi A4 scan is ~35 Mpx; 64 Mpx still bounds one image at ~256 MB RGBA.
        // The worker downsizes offscreen canvases past ~64 MiB instead of guessing.
        // The decoder data (wasm image decoders, CMaps, standard fonts, ICC profiles) is
        // served same-origin from `pdfjs/…` by the vite plugin in vite/pdfjsAssets.ts.
        // useWasm stays true: in v6 a failed wasm decode falls back to importing
        // `<name>_nowasm_fallback.js` under wasmUrl, which is same-origin and not emitted,
        // so it 404s in the worker instead of loading code from elsewhere; useWasm:false
        // would go straight to that JS fallback.
        const params = {
          data: new Uint8Array(bytes),
          isEvalSupported: false,
          enableXfa: false,
          maxImageSize: 64_000_000,
          canvasMaxAreaInBytes: 64 * 1024 * 1024,
          useWasm: true,
          cMapPacked: true,
          ...pdfjsAssetUrls(import.meta.env.BASE_URL || '/'),
        };
        const loadingTask = pdfjs.getDocument(params);
        loadingTaskRef.current = loadingTask;
        const loaded = await loadingTask.promise;
        if (stale()) return;
        setDoc(loaded);
        setNumPages(loaded.numPages);
      } catch {
        if (stale()) return;
        setPhase('failed');
      }
    })();
    return () => {
      controller.abort();
      loadTokenRef.current += 1;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      const loadingTask = loadingTaskRef.current;
      loadingTaskRef.current = null;
      void loadingTask?.destroy()?.catch(() => {});
    };
  }, [url, tooLarge]);

  // Render only the current page, sized to the stage at device-pixel ratio; a page change
  // cancels the in-flight task before the next one starts.
  useEffect(() => {
    if (doc === null) return;
    const token = ++renderTokenRef.current;
    const stale = () => renderTokenRef.current !== token;
    void (async () => {
      try {
        const pageProxy = await doc.getPage(page);
        if (stale()) return;
        const canvas = canvasRef.current;
        if (canvas === null) throw new Error('no canvas');
        const base = pageProxy.getViewport({ scale: 1 });
        const stageWidth = stageRef.current?.clientWidth || canvas.clientWidth || base.width;
        const stageHeight = stageRef.current?.clientHeight || canvas.clientHeight || base.height;
        // Fit the stage both ways: width alone asks a 5x4000 pt page for a 1200x960000 canvas.
        const fitScale = Math.min(
          stageWidth > 0 ? stageWidth / base.width : 1,
          stageHeight > 0 ? stageHeight / base.height : 1,
        );
        // DPR past 2 buys little legibility and squares the pixel cost.
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        let scale = fitScale * ratio;
        // Lower the scale until the backing store fits the pixel budget.
        if (base.width > 0 && base.height > 0) {
          const budgetScale = Math.sqrt(PDF_MAX_CANVAS_PIXELS / (base.width * base.height));
          if (scale > budgetScale) scale = budgetScale;
        }
        const viewport = pageProxy.getViewport({ scale });
        // Render offscreen and copy only once it resolves: the visible canvas keeps the
        // old page's frame (and size) until the new page is actually drawn.
        const offscreen = document.createElement('canvas');
        offscreen.width = Math.max(1, Math.floor(viewport.width));
        offscreen.height = Math.max(1, Math.floor(viewport.height));
        const task = pageProxy.render({
          canvas: offscreen,
          viewport,
          annotationMode: annotationModeRef.current,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (stale()) return;
        canvas.width = offscreen.width;
        canvas.height = offscreen.height;
        let context: CanvasRenderingContext2D | null = null;
        try {
          context = canvas.getContext('2d');
        } catch {
          context = null;
        }
        context?.drawImage(offscreen, 0, 0);
        setPhase('ready');
      } catch {
        if (stale()) return;
        setPhase('failed');
      }
    })();
    return () => {
      renderTokenRef.current += 1;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
    };
  }, [doc, page]);

  if (tooLarge || bytesTooLarge) {
    return (
      <PdfDownloadOnlyCard
        message="This PDF is too large to preview here. Download it to read it."
        onDownload={onDownload}
      />
    );
  }
  if (phase === 'failed') {
    return (
      <PdfDownloadOnlyCard
        message="This PDF could not be shown here. Download it to read it."
        onDownload={onDownload}
      />
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className={PDF_STAGE} ref={stageRef}>
        {phase === 'loading' ? (
          <p role="status" className="px-6 py-10 text-sm text-muted-foreground">
            Loading preview…
          </p>
        ) : null}
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={`${filename}, page ${page} of ${numPages}`}
          className={phase === 'ready' ? 'block h-full w-full object-contain' : 'hidden'}
        />
      </div>
      {/* The row is reserved while loading so nothing shifts; aria-disabled (not
          disabled) keeps a focused button focusable when a turn reaches a bound. */}
      <div className="flex h-8 items-center justify-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            if (phase === 'ready') setPage((current) => Math.max(1, current - 1));
          }}
          aria-disabled={phase !== 'ready' || page <= 1}
          className={phase !== 'ready' || page <= 1 ? 'opacity-50' : undefined}
          aria-label="Previous page"
        >
          Previous
        </Button>
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {phase === 'ready' ? `Page ${page} of ${numPages}` : 'Page — of —'}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            if (phase === 'ready') setPage((current) => Math.min(numPages, current + 1));
          }}
          aria-disabled={phase !== 'ready' || page >= numPages}
          className={phase !== 'ready' || page >= numPages ? 'opacity-50' : undefined}
          aria-label="Next page"
        >
          Next
        </Button>
      </div>
    </div>
  );
};
