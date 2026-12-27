import React, { useEffect, useRef, useState } from 'react';
import {
  getRecordingDownload,
  resolveRecordingPlaybackSrc,
  triggerRecordingDownload,
  type MeetingRecordingResponse,
} from '../../api/clients/meetingRecordings';
import { formatUserFacingError } from '../../api/errors';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { formatBytes } from '../../lib/formatBytes';
import { parseExpiryMs, useMediaRenewal, type MediaFailure } from '../../lib/mediaRenewal/useMediaRenewal';
import {
  formatRecordingDate,
  formatRecordingDuration,
  recordingDownloadFilename,
  type RecordingToast,
} from './MeetingRecordingsPanel';

function playbackErrorText(failure: MediaFailure): string {
  if (failure.reason === 'exhausted') return 'The playback link expired. Use Try again to keep watching.';
  return formatUserFacingError(
    failure.error,
    failure.reason === 'load'
      ? 'Could not load the recording. Please try again.'
      : 'Could not refresh the playback link. Use Try again to keep watching.'
  );
}

export interface RecordingPlayerDialogProps {
  meetingId: string;
  recording: MeetingRecordingResponse | null;
  viewerZone: string;
  showToast?: RecordingToast;
  onClose: () => void;
  /** Where focus goes when the Play button that opened the dialog is gone (remote delete). */
  focusFallbackTarget?: () => HTMLElement | null;
}

/**
 * Plays one ready recording with the native video controls (no player library, no `crossOrigin`,
 * so presigned URLs stream directly). Playback links expire after a few minutes, so
 * useMediaRenewal renews them and restores the viewer's place.
 */
export const RecordingPlayerDialog: React.FC<RecordingPlayerDialogProps> = ({
  meetingId,
  recording,
  viewerZone,
  showToast,
  onClose,
  focusFallbackTarget,
}) => {
  const transport = useFeatureTransport('meetings');
  const runtime = useRuntime();
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const transportRef = useRef(transport);
  transportRef.current = transport;
  const externalRef = useRef(runtime.router.external('meetings'));
  externalRef.current = runtime.router.external('meetings');
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const focusFallbackRef = useRef(focusFallbackTarget);
  focusFallbackRef.current = focusFallbackTarget;

  const open = recording !== null;
  const recordingId = recording?.id ?? null;

  // transport and external are read through refs: the router hands out fresh wrappers per call.
  const playback = useMediaRenewal({
    mediaKey: recordingId === null ? null : `${meetingId}|${recordingId}`,
    renew: async (signal) => {
      const res = await getRecordingDownload(
        transportRef.current,
        meetingIdRef.current,
        recordingId!,
        'inline',
        signal
      );
      signal.throwIfAborted();
      const resolved = await resolveRecordingPlaybackSrc(
        externalRef.current,
        res.download.url,
        signal,
        res.recording.contentType
      );
      return { ...resolved, expiresAtMs: parseExpiryMs(res.download.expiresAt) };
    },
    onFailure: (failure) => setPlaybackError(playbackErrorText(failure)),
    onRecovered: () => setPlaybackError(null),
  });

  // Return focus to the Play button that opened the dialog (or the panel fallback when that
  // button is gone).
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      triggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!open && wasOpenRef.current) {
      const trigger = triggerRef.current;
      triggerRef.current = null;
      if (trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      } else {
        // The trigger left the DOM (its row was deleted remotely): land on a surviving
        // control in the panel instead of dropping focus to document.body.
        const fallback = focusFallbackRef.current?.();
        if (fallback?.isConnected) fallback.focus({ preventScroll: true });
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  const handleDownload = async () => {
    const current = recordingRef.current;
    if (!current || downloading) return;
    setDownloading(true);
    try {
      const res = await getRecordingDownload(transportRef.current, meetingIdRef.current, current.id, 'attachment');
      await triggerRecordingDownload(
        externalRef.current,
        res.download.url,
        recordingDownloadFilename(res.recording),
        res.recording.contentType
      );
    } catch (err) {
      showToast?.(
        'Download failed',
        formatUserFacingError(err, 'Could not download the recording. Please try again.'),
        'info'
      );
    } finally {
      setDownloading(false);
    }
  };

  const description = recording
    ? [
        formatRecordingDate(recording.createdAt, viewerZone),
        formatRecordingDuration(recording.durationSeconds),
        formatBytes(recording.sizeBytes),
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent title="Recording" description={description} className="max-w-3xl">
        <div className="flex flex-col gap-3 px-5 py-4">
          <video
            controls
            playsInline
            preload="metadata"
            {...playback.mediaProps}
            className="aspect-video w-full rounded-md bg-black"
          />
          {!playback.src && !playbackError && <p className="text-sm text-muted-foreground">Loading recording...</p>}
          {playbackError && (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm text-destructive">{playbackError}</p>
              <Button type="button" variant="outline" size="sm" onClick={playback.tryAgain}>
                Try again
              </Button>
            </div>
          )}
          <div className="flex justify-end">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={downloading || !recording}
              onClick={() => void handleDownload()}
            >
              Download
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
