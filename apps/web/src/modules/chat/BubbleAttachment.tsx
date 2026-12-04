import React, { useEffect, useRef, useState } from 'react';
import { Download, Image as ImageIcon, Loader2, Paperclip } from 'lucide-react';
import type { Attachment } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { formatFileSize } from './chatHelpers';
import { useAttachmentDownload } from './state/useChat';

interface BubbleAttachmentProps {
  conversationId: string;
  attachment: Attachment;
}

function isImageContentType(contentType: string): boolean {
  return contentType.trim().toLowerCase().startsWith('image/');
}

function triggerBlobDownload(url: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

const ImageAttachmentThumbnail: React.FC<BubbleAttachmentProps> = ({
  conversationId,
  attachment,
}) => {
  const downloadQuery = useAttachmentDownload(conversationId, attachment.blobId, {
    enabled: true,
  });

  if (downloadQuery.isError) {
    return (
      <FileAttachmentRow
        conversationId={conversationId}
        attachment={attachment}
      />
    );
  }

  if (!downloadQuery.data) {
    return (
      <div
        className="w-44 h-32 rounded-lg border border-border/60 bg-muted/60 flex flex-col items-center justify-center gap-1.5 text-muted-foreground"
        aria-label={`Loading ${attachment.filename}`}
      >
        <ImageIcon className="h-5 w-5 opacity-60" />
        <span className="text-[11px] truncate max-w-[140px] px-2">{attachment.filename}</span>
      </div>
    );
  }

  return (
    <a
      href={downloadQuery.data}
      download={attachment.filename}
      title={attachment.filename}
      className="block overflow-hidden rounded-lg border border-border/60 bg-muted/30 transition-opacity duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:opacity-95"
    >
      <img
        src={downloadQuery.data}
        alt={attachment.filename}
        className="max-w-[240px] max-h-[240px] w-auto h-auto object-cover block"
      />
    </a>
  );
};

const FileAttachmentRow: React.FC<BubbleAttachmentProps> = ({ conversationId, attachment }) => {
  const [requested, setRequested] = useState(false);
  const triggerNextRef = useRef(false);
  const downloadQuery = useAttachmentDownload(conversationId, attachment.blobId, {
    enabled: requested,
  });

  useEffect(() => {
    if (!triggerNextRef.current || !downloadQuery.data) return;
    triggerNextRef.current = false;
    triggerBlobDownload(downloadQuery.data, attachment.filename);
  }, [downloadQuery.data, attachment.filename]);

  const handleClick = () => {
    triggerNextRef.current = true;
    if (requested && downloadQuery.isError) {
      void downloadQuery.refetch();
      return;
    }
    if (requested && downloadQuery.data) {
      triggerNextRef.current = false;
      triggerBlobDownload(downloadQuery.data, attachment.filename);
      return;
    }
    setRequested(true);
  };

  return (
    <div className="inline-flex flex-col gap-1 max-w-full">
      <button
        type="button"
        onClick={handleClick}
        className="inline-flex items-center gap-2 rounded-lg border border-border/70 bg-card/85 px-2.5 py-1.5 text-xs text-foreground transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent cursor-pointer max-w-full"
      >
        <Paperclip className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <span className="font-medium truncate max-w-[180px]">{attachment.filename}</span>
        <span className="text-[11px] font-mono text-muted-foreground tabular-nums shrink-0">
          {formatFileSize(attachment.sizeBytes)}
        </span>
        {downloadQuery.isFetching ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground shrink-0" />
        ) : (
          <Download className="h-3.5 w-3.5 text-primary shrink-0" />
        )}
      </button>
      {downloadQuery.isError && (
        <span role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
          {formatMutationError(downloadQuery.error)}
        </span>
      )}
    </div>
  );
};

export const BubbleAttachment: React.FC<BubbleAttachmentProps> = ({
  conversationId,
  attachment,
}) => {
  if (isImageContentType(attachment.contentType)) {
    return <ImageAttachmentThumbnail conversationId={conversationId} attachment={attachment} />;
  }
  return <FileAttachmentRow conversationId={conversationId} attachment={attachment} />;
};
