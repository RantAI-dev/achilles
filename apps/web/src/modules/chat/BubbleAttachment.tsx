import React, { useEffect, useRef, useState } from 'react';
import { Download, FileText, Image as ImageIcon, Loader2 } from 'lucide-react';
import type { Attachment } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { formatFileSize, isImageContentType } from './chatHelpers';
import { useAttachmentDownload } from './state/useChat';
import { voiceSeconds } from '../../lib/voiceMessage';
import { VoiceMessage } from './VoiceMessage';

interface BubbleAttachmentProps {
  conversationId: string;
  attachment: Attachment;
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
        className="w-44 h-32 rounded-xl bg-background flex flex-col items-center justify-center gap-1.5 text-muted-foreground"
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
      className="block overflow-hidden rounded-xl bg-background transition-opacity duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:opacity-95"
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
        className="inline-flex max-w-full cursor-pointer items-center gap-2.5 rounded-xl bg-background py-2 pr-3.5 pl-2 text-left text-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="cal-tone-orange inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] bg-[var(--ce-bg)] text-[var(--ce-text)]">
          {downloadQuery.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
        </span>
        <span className="min-w-0">
          <span className="block max-w-[240px] truncate text-sm font-medium leading-snug">{attachment.filename}</span>
          <span className="block text-xs text-muted-foreground tabular-nums">{formatFileSize(attachment.sizeBytes)}</span>
        </span>
        <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
      </button>
      {downloadQuery.isError && (
        <span role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
          {formatMutationError(downloadQuery.error)}
        </span>
      )}
    </div>
  );
};

export const BubbleAttachment: React.FC<
  BubbleAttachmentProps & { senderId: string; sentAt: string; isSelf: boolean; userId: string }
> = ({ conversationId, attachment, ...sent }) => {
  const seconds = voiceSeconds(attachment);
  if (seconds !== null) {
    return <VoiceMessage conversationId={conversationId} attachment={attachment} seconds={seconds} {...sent} />;
  }
  if (isImageContentType(attachment.contentType)) {
    return <ImageAttachmentThumbnail conversationId={conversationId} attachment={attachment} />;
  }
  return <FileAttachmentRow conversationId={conversationId} attachment={attachment} />;
};
