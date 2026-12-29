import React from 'react';
import { Download, Loader2, Play, Trash2 } from 'lucide-react';
import { isPreparingRecording, type MeetingRecordingResponse } from '../../api/clients/meetingRecordings';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { formatBytes } from '../../lib/formatBytes';
import { formatRecordingDate, formatRecordingDuration } from './MeetingRecordingsPanel';
import { formatUnexpectedRecordingEnd } from './state/recordingState';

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

const BADGE = 'inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium';

function stateBadge(recording: MeetingRecordingResponse) {
  if (recording.status === 'processing') {
    return (
      <span className={`${BADGE} text-muted-foreground`}>
        <Loader2 aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
        {processingText(recording)}
      </span>
    );
  }
  if (recording.status === 'ready') return <span className={`${BADGE} text-foreground`}>Ready</span>;
  if (recording.status === 'failed') return <span className={`${BADGE} bg-destructive/10 text-destructive`}>Failed</span>;
  if (recording.status === 'stopping') return <span className={`${BADGE} text-muted-foreground`}>Stopping...</span>;
  return <span className={`${BADGE} text-muted-foreground`}>Recording in progress</span>;
}

export interface RecordingItemProps {
  recording: MeetingRecordingResponse;
  layout: 'list' | 'cards';
  viewerZone: string;
  canDelete: boolean;
  downloading: boolean;
  onPlay: () => void;
  onDownload: () => void;
  onDelete: (trigger: HTMLElement) => void;
}

/** One recording: a row in the side panel, or a video card on the page of a past meeting. */
export const RecordingItem: React.FC<RecordingItemProps> = ({
  recording,
  layout,
  viewerZone,
  canDelete,
  downloading,
  onPlay,
  onDownload,
  onDelete,
}) => {
  const ready = recording.status === 'ready';
  const duration = formatRecordingDuration(recording.durationSeconds);
  const size = formatBytes(recording.sizeBytes);
  const failureReason =
    recording.status === 'failed'
      ? (formatUnexpectedRecordingEnd('failed', recording.endReason) ?? 'Recording failed.')
      : null;
  const notes = [failureReason, ...missingSentences(recording)].filter((line): line is string => Boolean(line));
  const date = formatRecordingDate(recording.createdAt, viewerZone);

  if (layout === 'cards') {
    return (
      <li className="group flex min-w-0 flex-col gap-2">
        <div className="relative aspect-video overflow-hidden rounded-[10px] bg-zinc-900 dark:bg-zinc-800">
          {ready ? (
            <button
              type="button"
              aria-label="Play"
              data-recording-play=""
              onClick={onPlay}
              className="absolute inset-0 grid place-items-center outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white transition-[transform,background-color] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:scale-105 group-hover:bg-white/25 motion-reduce:transition-none">
                <Play aria-hidden="true" className="ml-0.5 h-5 w-5 fill-current" />
              </span>
            </button>
          ) : (
            <div className="absolute inset-0 grid place-items-center p-3 text-center">{stateBadge(recording)}</div>
          )}
          {ready && duration && (
            <span className="pointer-events-none absolute bottom-2 right-2 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white">
              {duration}
            </span>
          )}
        </div>
        <div className="flex min-w-0 items-start gap-1">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-foreground">{date}</p>
            {ready && size && <p className="text-xs text-muted-foreground">{size}</p>}
            {notes.map((line) => (
              <p key={line} className="text-xs text-muted-foreground">{line}</p>
            ))}
          </div>
          {ready && (
            <Tooltip content="Download">
              <Button type="button" variant="ghost" size="iconSm" aria-label="Download" className="text-muted-foreground" disabled={downloading} onClick={onDownload}>
                <Download className="h-4 w-4" />
              </Button>
            </Tooltip>
          )}
          {canDelete && (
            <Tooltip content="Delete">
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                aria-label="Delete"
                className="text-muted-foreground hover:text-destructive"
                onClick={(event) => onDelete(event.currentTarget)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </Tooltip>
          )}
        </div>
      </li>
    );
  }

  const meta = ready ? [duration, size].filter(Boolean).join(' · ') : '';
  return (
    <li className="rounded-lg bg-muted/50 p-3 text-card-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">{date}</p>
        {stateBadge(recording)}
      </div>
      {meta && <p className="mt-1 text-xs text-muted-foreground">{meta}</p>}
      {notes.map((line) => (
        <p key={line} className="mt-1 text-xs text-muted-foreground">{line}</p>
      ))}
      {(ready || canDelete) && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {ready && (
            <>
              <Button type="button" size="sm" data-recording-play="" onClick={onPlay}>
                Play
              </Button>
              <Button type="button" variant="secondary" size="sm" disabled={downloading} onClick={onDownload}>
                Download
              </Button>
            </>
          )}
          {canDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive"
              onClick={(event) => onDelete(event.currentTarget)}
            >
              Delete
            </Button>
          )}
        </div>
      )}
    </li>
  );
};
