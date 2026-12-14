import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  getRecordingDownload,
  triggerRecordingDownload,
  type MeetingRecordingResponse,
} from '../../api/clients/meetingRecordings';
import { formatUserFacingError } from '../../api/errors';
import { useDeleteRecording, useMeetingRecordings } from '../../api/queries/useMeetingRecordings';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { cn } from '../../lib/cn';
import { RecordingPlayerDialog } from './RecordingPlayerDialog';
import { formatUnexpectedRecordingEnd } from './state/recordingState';

export type RecordingToast = (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void;

/** `0:06`, `42:04`, or `1:05:12` once the recording runs past an hour. Empty when unknown. */
export function formatRecordingDuration(durationSeconds: number | null | undefined): string {
  if (durationSeconds == null || !Number.isFinite(durationSeconds) || durationSeconds < 0) return '';
  const total = Math.floor(durationSeconds);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  return `${minutes}:${ss}`;
}

/** `39 KB`, `380 MB`, `1.2 GB`. Empty when unknown. */
export function formatBytes(sizeBytes: number | null | undefined): string {
  if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return '';
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = sizeBytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${units[unit]}`;
}

/** The recording date and time in the viewer's timezone. */
export function formatRecordingDate(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

export function recordingDownloadFilename(recording: Pick<MeetingRecordingResponse, 'id'>): string {
  return `meeting-recording-${recording.id}.mp4`;
}

export interface MeetingRecordingsPanelProps {
  meetingId: string;
  isHost?: boolean;
  viewerZone: string;
  showToast?: RecordingToast;
}

function stateBadge(recording: MeetingRecordingResponse) {
  if (recording.status === 'processing') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin motion-reduce:animate-none" />
        Processing...
      </span>
    );
  }
  if (recording.status === 'ready') {
    return (
      <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-foreground">
        Ready
      </span>
    );
  }
  if (recording.status === 'failed') {
    return (
      <span className="inline-flex rounded-full border border-destructive/40 px-2 py-0.5 text-[11px] font-medium text-destructive">
        Failed
      </span>
    );
  }
  if (recording.status === 'stopping') {
    return (
      <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        Stopping...
      </span>
    );
  }
  return (
    <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
      Recording in progress
    </span>
  );
}

/**
 * Every recording of this meeting, newest first: live and processing states, playable files with
 * length and size, plain-word failure reasons, playback, download, and host deletion. Reads work
 * whenever the meetings door is available, even with recording capture switched off.
 */
export const MeetingRecordingsPanel: React.FC<MeetingRecordingsPanelProps> = ({
  meetingId,
  isHost = false,
  viewerZone,
  showToast,
}) => {
  const transport = useFeatureTransport('meetings');
  const runtime = useRuntime();
  const query = useMeetingRecordings(meetingId);
  const deleteMutation = useDeleteRecording();
  const [playing, setPlaying] = useState<MeetingRecordingResponse | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MeetingRecordingResponse | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const recordings = query.data?.pages.flatMap((page) => page.data) ?? [];
  const deleting = deleteMutation.isPending;

  const handleDownload = async (recording: MeetingRecordingResponse) => {
    setDownloadingId(recording.id);
    try {
      const res = await getRecordingDownload(transport, meetingId, recording.id, 'attachment');
      await triggerRecordingDownload(
        runtime.router.external('meetings'),
        res.download.url,
        recordingDownloadFilename(recording)
      );
    } catch (err) {
      showToast?.(
        'Download failed',
        formatUserFacingError(err, 'Could not download the recording. Please try again.'),
        'info'
      );
    } finally {
      setDownloadingId((current) => (current === recording.id ? null : current));
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    try {
      await deleteMutation.mutateAsync({ meetingId, recordingId: pendingDelete.id });
      if (playing?.id === pendingDelete.id) setPlaying(null);
      setPendingDelete(null);
    } catch (err) {
      showToast?.(
        'Delete failed',
        formatUserFacingError(err, 'Could not delete the recording. Please try again.'),
        'info'
      );
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {query.isPending && <p className="text-sm text-muted-foreground">Loading recordings...</p>}

      {query.isError && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-muted-foreground">Could not load recordings.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </div>
      )}

      {query.isSuccess && recordings.length === 0 && (
        <p className="text-sm text-muted-foreground">No recordings yet.</p>
      )}

      {recordings.length > 0 && (
        <ul className="flex flex-col gap-2">
          {recordings.map((recording) => {
            const duration = formatRecordingDuration(recording.durationSeconds);
            const size = formatBytes(recording.sizeBytes);
            const meta = recording.status === 'ready' ? [duration, size].filter(Boolean).join(' · ') : '';
            const failureReason =
              recording.status === 'failed'
                ? (formatUnexpectedRecordingEnd('failed', recording.endReason) ?? 'Recording failed.')
                : null;
            const showDelete = isHost && (recording.status === 'ready' || recording.status === 'failed');
            return (
              <li
                key={recording.id}
                className="rounded-md border border-border bg-card p-3 text-card-foreground"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">
                    {formatRecordingDate(recording.createdAt, viewerZone)}
                  </p>
                  {stateBadge(recording)}
                </div>
                {meta && <p className="mt-1 text-xs text-muted-foreground">{meta}</p>}
                {failureReason && <p className="mt-1 text-xs text-muted-foreground">{failureReason}</p>}
                {(recording.status === 'ready' || showDelete) && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {recording.status === 'ready' && (
                      <>
                        <Button type="button" size="sm" onClick={() => setPlaying(recording)}>
                          Play
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={downloadingId === recording.id}
                          onClick={() => void handleDownload(recording)}
                        >
                          Download
                        </Button>
                      </>
                    )}
                    {showDelete && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setPendingDelete(recording)}
                      >
                        Delete
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {query.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
          className="self-start"
        >
          {query.isFetchingNextPage ? 'Loading...' : 'Load more'}
        </Button>
      )}

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <DialogContent
          title="Delete recording?"
          description="This permanently deletes the recording for everyone in the meeting."
        >
          <div className={cn('flex justify-end gap-2 px-5 py-4')}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => setPendingDelete(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? 'Deleting...' : 'Delete'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <RecordingPlayerDialog
        meetingId={meetingId}
        recording={playing}
        viewerZone={viewerZone}
        showToast={showToast}
        onClose={() => setPlaying(null)}
      />
    </div>
  );
};
