import React, { useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { Button } from '../../../components/ui/button';
import { filePreviewKind, isTextFileKind, TEXT_PREVIEW_MAX_BYTES } from './filePreviewKind';
import { TextPreview } from './TextPreview';
import { isShareLinkEndError, type MintFileDownload } from './useAssetDownload';

interface FilePreviewProps {
  contentType: string | null;
  filename: string;
  sizeBytes: number | null;
  mint: MintFileDownload;
  onDownload: () => void;
  /** Tells the file view the link ended, with the error registry's wording for the refusal. */
  onLinkEnd: (message: string) => void;
}

/** The download-only card: why there is no preview here, and the way to the bytes. */
const DownloadOnlyCard: React.FC<{ message: string; onDownload: () => void }> = ({ message, onDownload }) => (
  <div className="flex min-h-40 flex-col items-center justify-center gap-4 rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
    <p className="max-w-md text-sm text-muted-foreground">{message}</p>
    <Button type="button" variant="default" size="md" onClick={onDownload}>
      Download
    </Button>
  </div>
);

interface MediaPreviewProps {
  mint: MintFileDownload;
  filename: string;
  onDownload: () => void;
  onLinkEnd: (message: string) => void;
}

/**
 * One inline URL from the minter, re-minted once when the element reports an error (an expired
 * presigned URL), then the download-only card. A share link that ended is reported instead.
 */
function useInlineUrl({ mint, onLinkEnd }: Omit<MediaPreviewProps, 'filename' | 'onDownload'>) {
  const onLinkEndRef = useRef(onLinkEnd);
  onLinkEndRef.current = onLinkEnd;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const retriedRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    retriedRef.current = false;
    setUrl(null);
    setFailed(false);
    void (async () => {
      try {
        const target = await mint('inline', controller.signal);
        if (!controller.signal.aborted) setUrl(target.url);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isShareLinkEndError(err)) onLinkEndRef.current(formatMutationError(err));
        else setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [mint]);

  const handleError = () => {
    if (retriedRef.current) {
      setFailed(true);
      return;
    }
    retriedRef.current = true;
    void (async () => {
      try {
        const target = await mint('inline');
        setUrl(target.url);
      } catch (err) {
        if (isShareLinkEndError(err)) onLinkEndRef.current(formatMutationError(err));
        else setFailed(true);
      }
    })();
  };

  return { url, failed, handleError };
}

const ImagePreview: React.FC<MediaPreviewProps> = ({ mint, filename, onDownload, onLinkEnd }) => {
  const { url, failed, handleError } = useInlineUrl({ mint, onLinkEnd });
  if (failed) {
    return <DownloadOnlyCard message="This image could not be loaded here. Download it to see it." onDownload={onDownload} />;
  }
  return (
    <div className="flex min-h-40 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30">
      {url ? (
        <img src={url} alt={filename} className="max-h-[60vh] w-auto max-w-full object-contain" onError={handleError} />
      ) : (
        <p role="status" className="px-6 py-10 text-sm text-muted-foreground">
          Loading preview…
        </p>
      )}
    </div>
  );
};

const VideoPreview: React.FC<MediaPreviewProps> = ({ mint, filename, onDownload, onLinkEnd }) => {
  const { url, failed, handleError } = useInlineUrl({ mint, onLinkEnd });
  if (failed) {
    return <DownloadOnlyCard message="This video could not be loaded here. Download it to watch it." onDownload={onDownload} />;
  }
  return (
    <div className="flex min-h-40 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30">
      {url ? (
        <video controls preload="metadata" src={url} aria-label={filename} className="max-h-[60vh] w-full" onError={handleError} />
      ) : (
        <p role="status" className="px-6 py-10 text-sm text-muted-foreground">
          Loading preview…
        </p>
      )}
    </div>
  );
};

const AudioPreview: React.FC<MediaPreviewProps> = ({ mint, filename, onDownload, onLinkEnd }) => {
  const { url, failed, handleError } = useInlineUrl({ mint, onLinkEnd });
  if (failed) {
    return <DownloadOnlyCard message="This audio could not be loaded here. Download it to listen to it." onDownload={onDownload} />;
  }
  return (
    <div className="flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/30 px-6">
      {url ? (
        <audio controls preload="metadata" src={url} aria-label={filename} className="w-full max-w-xl" onError={handleError} />
      ) : (
        <p role="status" className="py-10 text-sm text-muted-foreground">
          Loading preview…
        </p>
      )}
    </div>
  );
};

/** The preview under a Drive file's header, picked by filePreviewKind; never an iframe or embed. */
export const FilePreview: React.FC<FilePreviewProps> = ({ contentType, filename, sizeBytes, mint, onDownload, onLinkEnd }) => {
  const kind = filePreviewKind({ contentType, filename, sizeBytes });
  if (kind === 'image') return <ImagePreview mint={mint} filename={filename} onDownload={onDownload} onLinkEnd={onLinkEnd} />;
  if (kind === 'video') return <VideoPreview mint={mint} filename={filename} onDownload={onDownload} onLinkEnd={onLinkEnd} />;
  if (kind === 'audio') return <AudioPreview mint={mint} filename={filename} onDownload={onDownload} onLinkEnd={onLinkEnd} />;
  if (kind === 'text') return <TextPreview mint={mint} onLinkEnd={onLinkEnd} />;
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
