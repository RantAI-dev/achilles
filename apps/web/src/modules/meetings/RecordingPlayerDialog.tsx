import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getRecordingDownload,
  resolveRecordingPlaybackSrc,
  triggerRecordingDownload,
  type MeetingRecordingResponse,
} from '../../api/clients/meetingRecordings';
import { formatUserFacingError, isApiError } from '../../api/errors';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { formatBytes } from '../../lib/formatBytes';
import {
  formatRecordingDate,
  formatRecordingDuration,
  recordingDownloadFilename,
  type RecordingToast,
} from './MeetingRecordingsPanel';

const MAX_LINK_RETRIES = 2;
const EXPIRY_SAFETY_MS = 15_000;

function parseExpiryMs(expiresAt: string): number {
  const ms = Date.parse(expiresAt);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

interface PendingRestore {
  currentTime: number;
  playbackRate: number;
  paused: boolean;
}

export interface RecordingPlayerDialogProps {
  meetingId: string;
  recording: MeetingRecordingResponse | null;
  viewerZone: string;
  showToast?: RecordingToast;
  onClose: () => void;
  /** Where focus goes when the Play button that opened the dialog is gone (remote delete). */
  focusFallbackTarget?: () => HTMLElement | null;
  /** The download endpoint reports the playing recording is gone (404): close as deleted. */
  onRecordingGone?: () => void;
}

/** A 404 from the download endpoint: the recording no longer exists, whatever the list cache says. */
function isRecordingGone(err: unknown): boolean {
  return isApiError(err) && err.status === 404;
}

/**
 * Plays one ready recording with the native video controls (no player library, no `crossOrigin`,
 * so presigned URLs stream directly). Playback links expire after a few minutes, so an error or a
 * seek past the expiry renews the link — at most twice automatically — and restores the position,
 * rate, and paused state the viewer was in.
 */
export const RecordingPlayerDialog: React.FC<RecordingPlayerDialogProps> = ({
  meetingId,
  recording,
  viewerZone,
  showToast,
  onClose,
  focusFallbackTarget,
  onRecordingGone,
}) => {
  const transport = useFeatureTransport('meetings');
  const runtime = useRuntime();
  const [src, setSrc] = useState<string | undefined>(undefined);
  const [loadSeq, setLoadSeq] = useState(0);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const retryCountRef = useRef(0);
  const renewingRef = useRef(false);
  const renewAbortRef = useRef<AbortController | null>(null);
  const pendingRestoreRef = useRef<PendingRestore | null>(null);
  const revokeRef = useRef<(() => void) | null>(null);
  const pendingRevokeRef = useRef<(() => void) | null>(null);
  const expiresAtMsRef = useRef(Number.POSITIVE_INFINITY);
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
  const recordingGoneRef = useRef(onRecordingGone);
  recordingGoneRef.current = onRecordingGone;

  const open = recording !== null;
  const recordingId = recording?.id ?? null;

  useEffect(() => {
    if (!recordingId) return;
    retryCountRef.current = 0;
    renewingRef.current = false;
    pendingRestoreRef.current = null;
    expiresAtMsRef.current = Number.POSITIVE_INFINITY;
    setPlaybackError(null);
    setSrc(undefined);
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const res = await getRecordingDownload(
          transportRef.current,
          meetingIdRef.current,
          recordingId,
          'inline',
          controller.signal
        );
        const resolved = await resolveRecordingPlaybackSrc(externalRef.current, res.download.url, controller.signal);
        if (cancelled || controller.signal.aborted) {
          resolved.revoke();
          return;
        }
        revokeRef.current?.();
        revokeRef.current = resolved.revoke;
        expiresAtMsRef.current = parseExpiryMs(res.download.expiresAt);
        setSrc(resolved.src);
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        if (isRecordingGone(err)) {
          recordingGoneRef.current?.();
          return;
        }
        setPlaybackError(
          formatUserFacingError(err, 'Could not load the recording. Please try again.')
        );
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // transport and external are read through refs: the router hands out fresh wrappers per call.
  }, [recordingId, meetingId]);

  // A renewal in flight for the previous recording must not swap this recording's src.
  useEffect(() => {
    return () => {
      renewAbortRef.current?.abort();
      renewAbortRef.current = null;
    };
  }, [recordingId]);

  // Return focus to the Play button that opened the dialog (or the panel fallback when that
  // button is gone), and release the playback URL on close.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      triggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!open && wasOpenRef.current) {
      renewAbortRef.current?.abort();
      renewAbortRef.current = null;
      renewingRef.current = false;
      pendingRevokeRef.current?.();
      pendingRevokeRef.current = null;
      revokeRef.current?.();
      revokeRef.current = null;
      setSrc(undefined);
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

  useEffect(
    () => () => {
      renewAbortRef.current?.abort();
      renewAbortRef.current = null;
      pendingRevokeRef.current?.();
      pendingRevokeRef.current = null;
      revokeRef.current?.();
      revokeRef.current = null;
    },
    []
  );

  // Runs after React commits a renewed src: reload the element, then release the previous URL.
  // Reloading or revoking earlier would still hit the old src in the DOM. loadSeq covers a
  // renewed URL that happens to be identical to the previous one.
  useEffect(() => {
    if (!src) return;
    try {
      videoRef.current?.load();
    } catch {
      // Loading is best-effort here; the new src still applies on the next play.
    }
    const previous = pendingRevokeRef.current;
    pendingRevokeRef.current = null;
    if (previous && previous !== revokeRef.current) previous();
  }, [src, loadSeq]);

  const renewPlayback = useCallback(async () => {
    const current = recordingRef.current;
    if (!current || renewingRef.current) return;
    if (retryCountRef.current >= MAX_LINK_RETRIES) {
      setPlaybackError('The playback link expired. Use Try again to keep watching.');
      return;
    }
    renewingRef.current = true;
    retryCountRef.current += 1;
    const video = videoRef.current;
    pendingRestoreRef.current = video
      ? { currentTime: video.currentTime || 0, playbackRate: video.playbackRate || 1, paused: video.paused }
      : null;
    renewAbortRef.current?.abort();
    const controller = new AbortController();
    renewAbortRef.current = controller;
    try {
      const res = await getRecordingDownload(
        transportRef.current,
        meetingIdRef.current,
        current.id,
        'inline',
        controller.signal
      );
      if (controller.signal.aborted) return;
      const resolved = await resolveRecordingPlaybackSrc(externalRef.current, res.download.url, controller.signal);
      if (controller.signal.aborted) {
        resolved.revoke();
        return;
      }
      // Keep the previous URL alive until the [src, loadSeq] effect runs after React commits
      // the new src; revoking or calling load() now would still hit the old src in the DOM.
      pendingRevokeRef.current = revokeRef.current;
      revokeRef.current = resolved.revoke;
      expiresAtMsRef.current = parseExpiryMs(res.download.expiresAt);
      setPlaybackError(null);
      setSrc(resolved.src);
      setLoadSeq((seq) => seq + 1);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (isRecordingGone(err)) {
          recordingGoneRef.current?.();
        } else {
          setPlaybackError(
            formatUserFacingError(err, 'Could not refresh the playback link. Use Try again to keep watching.')
          );
        }
      }
    } finally {
      if (renewAbortRef.current === controller) {
        renewAbortRef.current = null;
        renewingRef.current = false;
      }
    }
  }, []);

  const handleTryAgain = () => {
    retryCountRef.current = 0;
    setPlaybackError(null);
    void renewPlayback();
  };

  const handleVideoError = () => {
    if (renewingRef.current || !recordingRef.current) return;
    if (retryCountRef.current >= MAX_LINK_RETRIES) {
      setPlaybackError('The playback link expired. Use Try again to keep watching.');
      return;
    }
    void renewPlayback();
  };

  const handleSeeking = () => {
    if (renewingRef.current || !recordingRef.current) return;
    if (Date.now() < expiresAtMsRef.current - EXPIRY_SAFETY_MS) return;
    if (retryCountRef.current >= MAX_LINK_RETRIES) return;
    void renewPlayback();
  };

  const handleLoadedMetadata = () => {
    const saved = pendingRestoreRef.current;
    if (!saved) return;
    pendingRestoreRef.current = null;
    const video = videoRef.current;
    if (!video) return;
    try {
      video.currentTime = saved.currentTime;
    } catch {
      // A viewer past the end of a shorter fresh file simply restarts from the element's own time.
    }
    try {
      video.playbackRate = saved.playbackRate;
    } catch {
      // Rate restore is best-effort; playback itself continues at the default rate.
    }
    if (!saved.paused && typeof video.play === 'function') {
      try {
        void video.play().catch(() => {});
      } catch {
        // Autoplay refusals leave the video paused with its position restored.
      }
    }
  };

  const handlePlaying = () => {
    if (expiresAtMsRef.current > Date.now() + EXPIRY_SAFETY_MS) {
      retryCountRef.current = 0;
    }
    setPlaybackError(null);
  };

  const handleDownload = async () => {
    const current = recordingRef.current;
    if (!current || downloading) return;
    setDownloading(true);
    try {
      const res = await getRecordingDownload(transportRef.current, meetingIdRef.current, current.id, 'attachment');
      await triggerRecordingDownload(
        externalRef.current,
        res.download.url,
        recordingDownloadFilename(current)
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
            ref={videoRef}
            controls
            playsInline
            preload="metadata"
            src={src}
            onError={handleVideoError}
            onSeeking={handleSeeking}
            onLoadedMetadata={handleLoadedMetadata}
            onPlaying={handlePlaying}
            className="aspect-video w-full rounded-md bg-black"
          />
          {!src && !playbackError && <p className="text-sm text-muted-foreground">Loading recording...</p>}
          {playbackError && (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm text-destructive">{playbackError}</p>
              <Button type="button" variant="outline" size="sm" onClick={handleTryAgain}>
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
