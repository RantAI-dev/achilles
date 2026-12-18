import React from 'react';
import { File } from 'lucide-react';
import { ASSET_META, AssetIcon } from '../../../components/ui/AssetBadge';
import { formatBytes } from '../../../lib/formatBytes';
import { formatRelative } from '../../../lib/notifications/relativeTime';
import type { AssetResponse } from '../../../api/clients/workspace';
import type { WorkspaceAssetType } from '../../../types/achilles';
import { filenameExtension, normalizedContentType } from './filePreviewKind';

/** The icon of one server kind; plain files have no editor icon, so they get a plain file glyph. */
export const AssetKindIcon: React.FC<{ kind: string }> = ({ kind }) => {
  if (kind in ASSET_META) {
    return <AssetIcon type={kind as WorkspaceAssetType} size="sm" />;
  }
  return (
    <span className="h-7 w-7 rounded-md border border-border bg-muted/60 inline-flex shrink-0 items-center justify-center">
      <File className="h-3.5 w-3.5 text-muted-foreground" />
    </span>
  );
};

/** The short type name of one content type, for a file card's meta line ("PNG", "PDF"). */
const TYPE_LABELS: Record<string, string> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/webp': 'WEBP',
  'image/gif': 'GIF',
  'application/pdf': 'PDF',
  'video/mp4': 'MP4',
  'video/webm': 'WEBM',
  'audio/mpeg': 'MP3',
  'audio/ogg': 'OGG',
  'audio/wav': 'WAV',
  'audio/mp4': 'M4A',
  'text/plain': 'TXT',
  'text/csv': 'CSV',
  'text/markdown': 'MD',
  'application/json': 'JSON',
  'application/zip': 'ZIP',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
  'application/msword': 'DOC',
  'application/vnd.ms-excel': 'XLS',
  'application/vnd.ms-powerpoint': 'PPT',
};

/** The short type of one Drive file, from its declared type, else its name's extension. */
export function fileTypeLabel(contentType: string | null | undefined, filename: string): string {
  const declared = normalizedContentType(contentType);
  const known = TYPE_LABELS[declared];
  if (known) return known;
  if (declared !== '' && declared !== 'application/octet-stream') {
    const subtype = declared.split('/')[1] ?? '';
    if (subtype !== '' && subtype.length <= 10) return subtype.toUpperCase();
  }
  // filenameExtension yields nothing for a trailing dot or a hidden name, so those (and an
  // extension too long to stay a short label) read as a plain File.
  const extension = filenameExtension(filename);
  return extension !== '' && extension.length <= 10 ? extension.toUpperCase() : 'File';
}

/** The meta line of one file card ("PNG · 1.5 KB"), or null for an asset with no file facts. */
export function fileSummaryLabel(
  summary: NonNullable<AssetResponse['fileSummary']> | null | undefined,
  title: string
): string | null {
  if (!summary) return null;
  const size = formatBytes(summary.sizeBytes);
  const type = fileTypeLabel(summary.contentType, title);
  return size === '' ? type : `${type} · ${size}`;
}

/** The place chip of a file in no Space the viewer can see: their own Drive, or someone else's. */
export function placeLabel(ownerId: string, currentUserId: string): string {
  return ownerId === currentUserId ? 'My Drive' : 'Shared with Me';
}

/** The full date behind a relative Modified label, for its `title`. */
export function fullDateLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

/** A server timestamp as the Drive shows times ("12m", "3d"), with the full date on hover. */
export const ModifiedLabel: React.FC<{ updatedAt: string; className?: string }> = ({
  updatedAt,
  className,
}) => (
  <span className={className} title={fullDateLabel(updatedAt)}>
    {formatRelative(updatedAt, new Date()) || updatedAt}
  </span>
);
