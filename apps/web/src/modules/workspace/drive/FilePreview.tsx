import React, { useEffect, useRef, useState } from 'react';
import { resolveInlineMediaSrc } from '../../../api/clients/fileDownload';
import { formatMutationError } from '../../../api/errors';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { Button } from '../../../components/ui/button';
import { useMediaRenewal, type MediaFailure } from '../../../lib/mediaRenewal/useMediaRenewal';
import { filePreviewKind, isTextFileKind, normalizedContentType, TEXT_PREVIEW_MAX_BYTES } from './filePreviewKind';
import { PdfPreview } from './PdfPreview';
import { TextPreview } from './TextPreview';
import { isShareLinkEndError, type MintFileDownload } from './useAssetDownload';
import { inlineFileLinkOptions, useInlineFileUrl, type InlineFileKey } from './useInlineFileUrl';

interface FilePreviewProps {
  contentType: string | null;
  filename: string;
  sizeBytes: number | null;
  fileKey: InlineFileKey;
  mint: MintFileDownload;
  onDownload: () => void;
  /** Tells the file view the link ended, with the error registry's wording for the refusal. */
  onLinkEnd: (message: string) => void;
}

/** The download-only card: why there is no preview here, and the way to the bytes. */
const DownloadOnlyCard: React.FC<{ message: string; onDownload: () => void }> = ({ message, onDownload }) => (
  <div className="flex min-h-40 flex-col items-center justify-center gap-4 rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
    <p className="max-w-md text-sm text-muted-foreground">{message}</p>
    <Button type="button" variant="default" size="md" onClick={onDownload} aria-label="Download file">
      Download file
    </Button>
  </div>
);

/** The reserved stage of an image or video, the same height while it loads and once it shows (no layout shift). */
const MEDIA_STAGE =
  'flex h-[min(60vh,32rem)] min-h-56 w-full items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30';

interface MediaPreviewProps {
  mint: MintFileDownload;
  fileKey: InlineFileKey;
  /** The declared type, which picks the blob's type when a demo URL is held as an object URL. */
  mediaType: string;
  filename: string;
  onDownload: () => void;
  onLinkEnd: (message: string) => void;
}

/**
 * The element's `src` for a file's inline URL: a real URL as it is, a demo URL as a held `blob:` URL
 * (resolveInlineMediaSrc). The hold is released when the URL changes or the view unmounts.
 */
export function useMediaSrc(url: string | null, mediaType: string, onFailed: () => void): string | null {
  const external = useRuntime().router.external('workspace');
  const externalRef = useRef(external);
  externalRef.current = external;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    let release: (() => void) | null = null;
    resolveInlineMediaSrc(externalRef.current, url, mediaType, controller.signal).then(
      (resolved) => {
        if (controller.signal.aborted) {
          resolved.revoke();
          return;
        }
        release = resolved.revoke;
        setSrc(resolved.src);
      },
      () => {
        if (!controller.signal.aborted) onFailedRef.current();
      },
    );
    return () => {
      controller.abort();
      release?.();
      setSrc(null);
    };
  }, [url, mediaType]);

  return src;
}

/**
 * An image's inline URL from the cache, read again once when the element reports an error (an
 * expired presigned URL), then the download-only card. A share link that ended is reported instead.
 */
function useInlineUrl({ mint, fileKey, mediaType, onLinkEnd }: Pick<MediaPreviewProps, 'mint' | 'fileKey' | 'mediaType' | 'onLinkEnd'>) {
  const onLinkEndRef = useRef(onLinkEnd);
  onLinkEndRef.current = onLinkEnd;
  const { data, error, isError, refetch } = useInlineFileUrl(fileKey, mint);
  const [failed, setFailed] = useState(false);
  const retriedRef = useRef(false);
  const keyText = `${fileKey.assetId}|${fileKey.versionId}|${fileKey.shareLinkId}`;
  const keyRef = useRef(keyText);
  keyRef.current = keyText;
  const src = useMediaSrc(data ?? null, mediaType, () => setFailed(true));

  useEffect(() => {
    retriedRef.current = false;
    setFailed(false);
  }, [keyText]);

  useEffect(() => {
    if (!isError) return;
    if (isShareLinkEndError(error)) onLinkEndRef.current(formatMutationError(error));
    else setFailed(true);
  }, [isError, error]);

  const handleError = () => {
    if (retriedRef.current) {
      setFailed(true);
      return;
    }
    retriedRef.current = true;
    const forKey = keyText;
    const shown = data;
    // A re-mint within the same second signs the same URL, so the element reloads nothing and fires
    // no second error: the card has to come from here.
    void refetch().then((res) => {
      if (keyRef.current === forKey && res.data === shown) setFailed(true);
    });
  };

  return { url: src, failed, handleError };
}

const ImagePreview: React.FC<MediaPreviewProps> = ({ mint, fileKey, mediaType, filename, onDownload, onLinkEnd }) => {
  const { url, failed, handleError } = useInlineUrl({ mint, fileKey, mediaType, onLinkEnd });
  if (failed) {
    return <DownloadOnlyCard message="This image could not be loaded here. Download it to see it." onDownload={onDownload} />;
  }
  return (
    <div className={MEDIA_STAGE}>
      {url ? (
        <img src={url} alt={filename} className="h-full w-full object-contain" onError={handleError} />
      ) : (
        <p role="status" className="px-6 py-10 text-sm text-muted-foreground">
          Loading preview…
        </p>
      )}
    </div>
  );
};

const PLAYER_TEXT = {
  video: {
    unplayable: 'This video could not be loaded here. Download it to watch it.',
    stopped: 'The video stopped loading. Try again to go on where you were.',
    stage: MEDIA_STAGE,
    element: 'h-full w-full object-contain',
  },
  audio: {
    unplayable: 'This audio could not be loaded here. Download it to listen to it.',
    stopped: 'The audio stopped loading. Try again to go on where you were.',
    stage: 'flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/30 px-6',
    element: 'w-full max-w-xl',
  },
};

/**
 * The video or audio player: the first link comes from the cache, a renewal mints a new one into it.
 * Media that never loaded ends in the download-only card; media that did keeps its player and place.
 */
const PlayerPreview: React.FC<MediaPreviewProps & { tag: 'video' | 'audio' }> = ({
  tag: Player,
  mint,
  fileKey,
  mediaType,
  filename,
  onDownload,
  onLinkEnd,
}) => {
  const external = useRuntime().router.external('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const [problem, setProblem] = useState<'unplayable' | 'stopped' | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const linkSource = async (signal: AbortSignal, fresh: boolean) => {
    const options = inlineFileLinkOptions(queryClient, epoch, fileKey, mint);
    const link = await queryClient.fetchQuery(fresh ? { ...options, staleTime: 0 } : options);
    const resolved = await resolveInlineMediaSrc(external, link.url, mediaType, signal);
    return { ...resolved, expiresAtMs: link.expiresAt };
  };

  const handleFailure = (failure: MediaFailure) => {
    if (failure.reason !== 'exhausted' && isShareLinkEndError(failure.error)) {
      onLinkEnd(formatMutationError(failure.error));
      return;
    }
    setProblem(failure.reason !== 'load' && failure.hasLoaded ? 'stopped' : 'unplayable');
  };

  const playback = useMediaRenewal({
    mediaKey: `${epoch}|${fileKey.assetId}|${fileKey.versionId}|${fileKey.shareLinkId}`,
    load: (signal) => linkSource(signal, false),
    renew: (signal) => linkSource(signal, true),
    onFailure: handleFailure,
    onRecovered: () => setProblem(null),
    renewalsBeforeFirstLoad: 1,
  });

  const handleTryAgain = () => {
    // The button goes away with the message, and focus would fall to the page.
    stageRef.current?.querySelector<HTMLElement>(Player)?.focus();
    playback.tryAgain();
  };

  const text = PLAYER_TEXT[Player];
  if (problem === 'unplayable') return <DownloadOnlyCard message={text.unplayable} onDownload={onDownload} />;
  return (
    <div className="flex flex-col gap-3">
      <div ref={stageRef} className={text.stage}>
        {playback.src ? (
          <Player controls preload="metadata" {...playback.mediaProps} aria-label={filename} className={text.element} />
        ) : (
          <p role="status" className="px-6 py-10 text-sm text-muted-foreground">
            Loading preview…
          </p>
        )}
      </div>
      {problem === 'stopped' && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-destructive">
            {text.stopped}
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={handleTryAgain}>
              Try again
            </Button>
            {/* Named apart from the header's Download. */}
            <Button type="button" variant="secondary" size="sm" onClick={onDownload} aria-label="Download file">
              Download
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};

/** The preview under a Drive file's header, picked by filePreviewKind; never an iframe or embed. */
export const FilePreview: React.FC<FilePreviewProps> = ({
  contentType,
  filename,
  sizeBytes,
  fileKey,
  mint,
  onDownload,
  onLinkEnd,
}) => {
  const kind = filePreviewKind({ contentType, filename, sizeBytes });
  const media = { mint, fileKey, mediaType: normalizedContentType(contentType), filename, onDownload, onLinkEnd };
  if (kind === 'image') return <ImagePreview {...media} />;
  if (kind === 'video' || kind === 'audio') return <PlayerPreview tag={kind} {...media} />;
  if (kind === 'text') return <TextPreview mint={mint} fileKey={fileKey} onLinkEnd={onLinkEnd} />;
  if (kind === 'pdf') {
    // Keyed on the version and link as well as the asset: FileView is keyed by asset id only,
    // so a version change inside one mount must still remount (and re-pin) the PDF preview.
    const pdfKey = `${fileKey.assetId}:${fileKey.versionId ?? ''}:${fileKey.shareLinkId ?? ''}`;
    return <PdfPreview key={pdfKey} mint={mint} fileKey={fileKey} filename={filename} sizeBytes={sizeBytes} onDownload={onDownload} onLinkEnd={onLinkEnd} />;
  }
  if (kind === 'office') {
    return (
      <DownloadOnlyCard
        message="This Office file has no preview here. Download it to open it in your Office app."
        onDownload={onDownload}
      />
    );
  }
  const tooLargeForText =
    isTextFileKind(contentType, filename) && sizeBytes !== null && sizeBytes > TEXT_PREVIEW_MAX_BYTES;
  return (
    <DownloadOnlyCard
      message={
        tooLargeForText
          ? 'This text file is too large to preview here. Download it to read it.'
          : 'There is no preview for this type of file here. Download it to open it.'
      }
      onDownload={onDownload}
    />
  );
};
