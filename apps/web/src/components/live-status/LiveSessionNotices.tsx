// What a document session says to the person, with the buttons its phase allows.
import React from 'react';
import type { DocNotice, DocPhase, DocSnapshot } from '../../lib/docSync/types';
import { Button } from '../ui/button';
import { CopyButton } from './CopyButton';
import { LiveNotice } from './LiveNotice';

function liveNoticeText(notice: DocNotice, noun: string, phase: DocPhase): string {
  switch (notice.kind) {
    case 'changeRefused':
      if (notice.why === 'tooLarge') return 'This change is too large to save.';
      if (notice.why === 'tooCostly') return 'Your last change was too complex to save. This is the last saved version.';
      return 'Your last change could not be saved.';
    case 'accessLost':
      if (!notice.canRead) return `This ${noun} is no longer available.`;
      // A copy without a socket is never told of a later raise, so it must not look live.
      if (phase !== 'readOnly') return `You can no longer edit this ${noun}.`;
      return `You can no longer edit this ${noun}, and this copy no longer updates. Reload the page to see the latest version.`;
    case 'signedOut':
      return 'Your session has ended. Sign in again to keep editing.';
    case 'connectionRefused':
      return 'The connection was refused.';
    case 'restored':
      return notice.by === 'me' ? 'Version restored.' : `This ${noun} was restored to an earlier version.`;
    case 'documentLimit':
      return 'Live editing is paused because 32 documents are open live. It starts again when you close one.';
    case 'temporarilyUnavailable':
      return 'Live editing is unavailable for a few minutes.';
    case 'cannotSend':
      return 'Your changes could not be sent.';
  }
}

interface Props {
  snapshot: DocSnapshot;
  noun: string;
  signInHref: string;
  /** The unsent changes as text, read at the click. */
  unsentText: () => string;
  /** The words on the button that copies them. */
  copyLabel?: string;
  onDismiss: () => void;
  onContinue: () => void;
  onRetry: () => void;
}

export const LiveSessionNotices: React.FC<Props> = ({
  snapshot,
  noun,
  signInHref,
  unsentText,
  copyLabel = 'Copy unsaved text',
  onDismiss,
  onContinue,
  onRetry,
}) => {
  const { phase, role, notice, unsent } = snapshot;
  const canContinue = phase === 'readOnly' && role === 'editor';
  const canRetry = phase === 'stopped';
  const canCopy = unsent > 0 && (phase === 'paused' || phase === 'stopped' || phase === 'readOnly');
  if (!notice && !canContinue && !canRetry && !canCopy) return null;
  return (
    <LiveNotice text={notice ? liveNoticeText(notice, noun, phase) : null} onDismiss={onDismiss}>
      {notice?.kind === 'signedOut' && (
        <a href={signInHref} className="font-medium text-link underline underline-offset-2">
          Sign in
        </a>
      )}
      {canContinue && (
        <Button type="button" variant="outline" size="sm" onClick={onContinue}>
          Continue editing
        </Button>
      )}
      {canRetry && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      )}
      {canCopy && <CopyButton label={copyLabel} getText={unsentText} />}
    </LiveNotice>
  );
};
