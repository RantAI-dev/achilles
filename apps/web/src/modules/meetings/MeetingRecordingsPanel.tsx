import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Loader2 } from 'lucide-react';
import {
  getRecordingDownload,
  isPreparingRecording,
  triggerRecordingDownload,
  type MeetingRecordingResponse,
} from '../../api/clients/meetingRecordings';
import { formatUserFacingError, isApiError } from '../../api/errors';
import { useDeleteRecording, useMeetingRecordings } from '../../api/queries/useMeetingRecordings';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { formatBytes } from '../../lib/formatBytes';
import { cn } from '../../lib/cn';
import { RecordingPlayerDialog } from './RecordingPlayerDialog';
import {
  formatUnexpectedRecordingEnd,
  getRecordingStateVersion,
  isRecordingRemotelyDeleted,
  subscribeRecordingState,
} from './state/recordingState';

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

export function recordingDownloadFilename(
  recording: Pick<MeetingRecordingResponse, 'id' | 'contentType'>
): string {
  const extension = recording.contentType === 'video/webm' ? 'webm' : 'mp4';
  return `meeting-recording-${recording.id}.${extension}`;
}

export interface MeetingRecordingsPanelProps {
  meetingId: string;
  isHost?: boolean;
  viewerZone: string;
  showToast?: RecordingToast;
}

/** What a `processing` recording says about itself. */
function processingText(recording: MeetingRecordingResponse): string {
  if (!isPreparingRecording(recording)) return 'Processing...';
  if (recording.isDelayed) return 'Preparing takes longer than usual';
  if (!recording.expectedReadyAt) return 'Preparing...';
  // The server names the time in steps of 5 minutes and moves it on while it works.
  const steps = Math.round((Date.parse(recording.expectedReadyAt) - Date.now()) / (5 * 60_000));
  return `Preparing, ready in about ${Math.max(1, steps) * 5} minutes`;
}

/** What the recorder had to leave out. It names nobody and gives no reason. */
function missingSentences(recording: MeetingRecordingResponse): string[] {
  if (recording.status === 'failed') return [];
  return [
    recording.hasMissingPeople ? 'Some people are missing from this recording.' : null,
    recording.hasMissingPictures ? 'Some pictures are missing from this recording.' : null,
  ].filter((sentence) => sentence !== null);
}

function stateBadge(recording: MeetingRecordingResponse) {
  if (recording.status === 'processing') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        <Loader2 aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
        {processingText(recording)}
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
  const [playingEntry, setPlayingEntry] = useState<{
    meetingId: string;
    recording: MeetingRecordingResponse;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MeetingRecordingResponse | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [remoteDeletedNotice, setRemoteDeletedNotice] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const activeMeetingIdRef = useRef<string | null>(meetingId);
  activeMeetingIdRef.current = meetingId;
  // Bumps when the server confirms a recording delete over the live socket, so the effect below
  // re-runs on the frame itself rather than only when the list query changes.
  const recordingStateVersion = useSyncExternalStore(subscribeRecordingState, getRecordingStateVersion);

  const playing = playingEntry && playingEntry.meetingId === meetingId ? playingEntry.recording : null;
  const recordings = query.data?.pages.flatMap((page) => page.data) ?? [];
  const deleting = deleteMutation.isPending;
  const isPendingDeletable = recordings.some((r) => r.id === pendingDelete?.id && r.isDeletable);
  const locallyDeletedRef = useRef<Set<string>>(new Set());
  // Tracks a playing recording closed silently while this viewer had a local delete in flight,
  // so if that local delete fails after a remote delete frame landed, the viewer still gets notice.
  const silentlyClosedOnLocalDeleteRef = useRef<Set<string>>(new Set());
  // `${meetingId}:${recordingId}` of the playing recording once a loaded list has contained it.
  const seenPlayingRef = useRef<string | null>(null);

  // A remote delete drops the row from the list (live frame or refetch) but `playing` would keep
  // the dialog open on a stale recording. Two paths close it:
  // - Confirmed: the live socket named this recording deleted. That is fact even when the
  //   reconciling refetch fails, so neither query success nor pagination may hold it open.
  // - Inferred (no frame reached us): a loaded list that held the recording no longer does.
  //   Only once every page is loaded — absence from page 1 alone proves nothing, because a newer
  //   recording can push the playing one onto an unloaded page. The success + seen guards keep
  //   the initial load and a list that never contained the recording (another meeting) out.
  useEffect(() => {
    if (!playing) {
      seenPlayingRef.current = null;
      return;
    }
    const key = `${meetingId}:${playing.id}`;
    const remotelyDeleted = isRecordingRemotelyDeleted(meetingId, playing.id);
    if (!remotelyDeleted && recordings.some((recording) => recording.id === playing.id)) {
      seenPlayingRef.current = key;
      return;
    }
    if (!remotelyDeleted && (!query.isSuccess || query.hasNextPage || seenPlayingRef.current !== key)) {
      return;
    }
    seenPlayingRef.current = null;
    setPlayingEntry(null);
    if (locallyDeletedRef.current.has(playing.id)) {
      silentlyClosedOnLocalDeleteRef.current.add(playing.id);
    } else {
      setRemoteDeletedNotice(true);
      showToast?.('Recording deleted', 'This recording was deleted, so the player closed.', 'info');
    }
  }, [playing, recordings, query.isSuccess, query.hasNextPage, meetingId, showToast, recordingStateVersion]);

  useEffect(() => {
    activeMeetingIdRef.current = meetingId;
    seenPlayingRef.current = null;
    setPlayingEntry(null);
    setPendingDelete(null);
    setRemoteDeletedNotice(false);
    return () => {
      activeMeetingIdRef.current = null;
    };
  }, [meetingId]);

  // The confirmation belongs to a row that offers Delete. Once it does not, nothing may be sent.
  // A request already on its way is left to its own outcome.
  useEffect(() => {
    if (pendingDelete && !isPendingDeletable && !deleting) setPendingDelete(null);
  }, [pendingDelete, isPendingDeletable, deleting]);

  const handlePlay = (recording: MeetingRecordingResponse) => {
    setRemoteDeletedNotice(false);
    setPlayingEntry({ meetingId, recording });
  };

  // Focus landing spot when the opening Play button was deleted with its row: another surviving
  // Play button, else this panel itself (tabIndex -1) so focus never falls to document.body.
  const findFocusFallbackTarget = (): HTMLElement | null => {
    const root = panelRef.current;
    if (!root) return null;
    return root.querySelector<HTMLElement>('[data-recording-play]:not(:disabled)') ?? root;
  };

  const handleDownload = async (recording: MeetingRecordingResponse) => {
    setDownloadingId(recording.id);
    try {
      const res = await getRecordingDownload(transport, meetingId, recording.id, 'attachment');
      await triggerRecordingDownload(
        runtime.router.external('meetings'),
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
      setDownloadingId((current) => (current === recording.id ? null : current));
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    const targetMeetingId = meetingId;
    // Marked before the mutation so the invalidation refetch cannot beat the setPlayingEntry below
    // and toast a "deleted" notice for this viewer's own delete.
    locallyDeletedRef.current.add(target.id);
    try {
      await deleteMutation.mutateAsync({ meetingId: targetMeetingId, recordingId: target.id });
      silentlyClosedOnLocalDeleteRef.current.delete(target.id);
      if (playing?.id === target.id) setPlayingEntry(null);
      setPendingDelete((current) => (current?.id === target.id ? null : current));
    } catch (err) {
      locallyDeletedRef.current.delete(target.id);
      const closedSilently = silentlyClosedOnLocalDeleteRef.current.delete(target.id);
      if (isRecordingRemotelyDeleted(targetMeetingId, target.id)) {
        setPendingDelete((current) => (current?.id === target.id ? null : current));
        if (closedSilently && activeMeetingIdRef.current === targetMeetingId) {
          setRemoteDeletedNotice(true);
          showToast?.('Recording deleted', 'This recording was deleted, so the player closed.', 'info');
        }
        return;
      }
      if (activeMeetingIdRef.current !== targetMeetingId) return;
      // 409: the recording can no longer be deleted, so the list on screen is out of date.
      if (isApiError(err) && err.status === 409) {
        setPendingDelete((current) => (current?.id === target.id ? null : current));
        void query.refetch();
      }
      showToast?.(
        'Delete failed',
        formatUserFacingError(err, 'Could not delete the recording. Please try again.'),
        'info'
      );
    }
  };

  return (
    <div ref={panelRef} tabIndex={-1} className="flex flex-col gap-3 outline-none">
      {remoteDeletedNotice && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground"
        >
          <p>Recording deleted. This recording was deleted, so the player closed.</p>
          <Button type="button" variant="ghost" size="sm" onClick={() => setRemoteDeletedNotice(false)}>
            Dismiss
          </Button>
        </div>
      )}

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
            const showDelete = isHost && recording.isDeletable;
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
                {missingSentences(recording).map((sentence) => (
                  <p key={sentence} className="mt-1 text-xs text-muted-foreground">
                    {sentence}
                  </p>
                ))}
                {(recording.status === 'ready' || showDelete) && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {recording.status === 'ready' && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          data-recording-play=""
                          onClick={() => handlePlay(recording)}
                        >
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
                        onClick={(event) => {
                          deleteTriggerRef.current = event.currentTarget;
                          setPendingDelete(recording);
                        }}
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
          finalFocus={() => (deleteTriggerRef.current?.isConnected ? true : findFocusFallbackTarget())}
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
        onClose={() => setPlayingEntry(null)}
        focusFallbackTarget={findFocusFallbackTarget}
      />
    </div>
  );
};
