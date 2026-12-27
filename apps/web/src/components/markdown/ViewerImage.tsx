import React, { useEffect, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useNearViewport } from '../../lib/useNearViewport';
import { Dialog, DialogContent } from '../ui/dialog';
import type { MarkdownImages } from './types';
import { isAllowedLinkUrl, isBlobImageSrc, isInAppLinkUrl } from './urlPolicy';

interface ViewerImageProps {
  src: string;
  alt?: string;
  title?: string;
  images?: MarkdownImages;
  /** When false (e.g., inside the editor), clicking the image does not open the lightbox dialog. */
  lightbox?: boolean;
  /** The image stands in a Markdown link, so it must not add a link of its own. */
  insideLink?: boolean;
  width?: number | null;
  height?: number | null;
  className?: string;
}

type ResolveState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'error' };

/**
 * Renders a Markdown image safely:
 * - Only `^/v1/blobs/<uuid>$` with `images` provided is resolved via `images.resolve` near the viewport.
 * - Any other URL is rendered as a safe link (or plain text) and NEVER fetched.
 */
export const ViewerImage: React.FC<ViewerImageProps> = ({
  src,
  alt,
  title,
  images,
  lightbox = true,
  insideLink = false,
  width,
  height,
  className,
}) => {
  const isBlob = isBlobImageSrc(src);

  // Any non-blob image address is shown as a link (or plain text if disallowed scheme) and never fetched.
  if (!isBlob) {
    const label = alt?.trim() || src;
    // Inside a link the outer address wins; a link cannot hold another link.
    if (!insideLink && isAllowedLinkUrl(src)) {
      const inApp = isInAppLinkUrl(src);
      return (
        <a
          href={src}
          title={title}
          target={inApp ? undefined : '_blank'}
          rel={inApp ? undefined : 'noopener noreferrer'}
          className="text-link underline underline-offset-2 break-all"
        >
          {label}
        </a>
      );
    }
    return <span className="text-fg-2 break-all">{label}</span>;
  }

  // Blob image without an image resolver: never emit an unauthenticated <img src="/v1/blobs/..."> request.
  if (!images) {
    return (
      <div
        role="img"
        aria-label={alt || 'Image unavailable'}
        className={cn(
          'flex min-h-20 flex-col items-center justify-center gap-1 rounded-md border border-border bg-muted/40 px-3 py-4 text-center text-xs text-fg-2',
          className,
        )}
      >
        <span>Image unavailable</span>
        {alt && <span className="text-fg-3">{alt}</span>}
      </div>
    );
  }

  return (
    <ResolvedBlobImage
      src={src}
      alt={alt}
      title={title}
      images={images}
      lightbox={lightbox}
      width={width}
      height={height}
      className={className}
    />
  );
};

interface ResolvedBlobImageProps {
  src: string;
  alt?: string;
  title?: string;
  images: MarkdownImages;
  lightbox: boolean;
  width?: number | null;
  height?: number | null;
  className?: string;
}

const ResolvedBlobImage: React.FC<ResolvedBlobImageProps> = ({
  src,
  alt,
  title,
  images,
  lightbox,
  width,
  height,
  className,
}) => {
  const { ref, near } = useNearViewport<HTMLDivElement>('240px');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ResolveState>({ status: 'idle' });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!near) return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    let cancelled = false;
    setState({ status: 'loading' });

    images
      .resolve(src, controller.signal)
      .then((res) => {
        if (cancelled) {
          res.release?.();
          return;
        }
        release = res.release;
        setState({ status: 'ready', url: res.url });
      })
      .catch(() => {
        if (cancelled) return;
        setState({ status: 'error' });
      });

    return () => {
      cancelled = true;
      controller.abort();
      release?.();
    };
  }, [near, src, images, attempt]);

  const boxStyle: React.CSSProperties = {
    width: width ?? undefined,
    maxWidth: '100%',
    aspectRatio: width && height ? `${width} / ${height}` : '16 / 9',
  };

  if (state.status === 'error') {
    return (
      <div
        ref={ref}
        role="img"
        aria-label={alt || 'Image unavailable'}
        className={cn(
          'flex min-h-20 flex-col items-center justify-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-4 text-center text-xs text-fg-2',
          className,
        )}
      >
        <span>Image unavailable</span>
        {alt && <span className="max-w-full truncate text-fg-3">{alt}</span>}
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <RotateCw className="h-3 w-3" aria-hidden="true" />
          Retry
        </button>
      </div>
    );
  }

  if (state.status === 'ready') {
    const imgEl = (
      <img
        src={state.url}
        alt={alt ?? ''}
        title={title}
        width={width ?? undefined}
        height={height ?? undefined}
        draggable={false}
        onError={() => setState({ status: 'error' })}
        className="block h-auto max-w-full rounded-md border border-border"
      />
    );

    return (
      <div ref={ref} className={cn('inline-block max-w-full', className)}>
        {lightbox ? (
          <>
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-label={alt ? `View image: ${alt}` : 'View image'}
              className="block max-w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {imgEl}
            </button>
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogContent
                title={alt || 'Image preview'}
                className="max-w-4xl overflow-hidden"
              >
                <div className="flex max-h-[80vh] items-center justify-center overflow-auto bg-muted/30 p-4">
                  <img
                    src={state.url}
                    alt={alt ?? ''}
                    title={title}
                    className="max-h-[72vh] w-auto max-w-full rounded-md object-contain"
                  />
                </div>
              </DialogContent>
            </Dialog>
          </>
        ) : (
          imgEl
        )}
      </div>
    );
  }

  return (
    <div
      ref={ref}
      role="img"
      aria-label={alt || 'Loading image'}
      style={boxStyle}
      className={cn(
        'flex min-h-20 max-h-64 w-full max-w-md items-center justify-center rounded-md border border-border bg-muted/50 px-3 text-center text-xs text-fg-3',
        className,
      )}
    >
      {alt ? <span className="truncate">{alt}</span> : null}
    </div>
  );
};
