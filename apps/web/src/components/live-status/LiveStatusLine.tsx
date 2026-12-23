// One line that says where a live document stands. A polite live region, so it speaks on a change.
import React, { useEffect, useState } from 'react';
import { cn } from '../../lib/cn';
import type { DocSnapshot } from '../../lib/docSync/types';

/** A shorter cut is not worth a warning. */
const RECONNECT_WARNING_MS = 2000;

/** `noun` is the word for the thing, such as "document". */
export function liveStatusText(snapshot: DocSnapshot, noun: string, reconnectingLong: boolean): string {
  const { phase, online, unsent, role } = snapshot;
  if (role === 'viewer') return 'View only';
  if (role === 'commenter') return 'Comment only';
  if (phase === 'paused' || phase === 'readOnly' || phase === 'stopped') return 'Read-only';
  if (!online) return 'You are offline. Changes are only in this tab';
  if (phase === 'loading') return `Loading ${noun}…`;
  if (phase === 'reconnecting' && reconnectingLong) return 'Reconnecting. Not saved yet';
  if (phase === 'live' && unsent === 0) return 'Saved';
  if (phase === 'joining' || (phase === 'reconnecting' && unsent === 0)) return 'Connecting…';
  return 'Saving…';
}

function useLasting(holds: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    if (!holds) return;
    const timer = setTimeout(() => setLasted(true), ms);
    return () => {
      clearTimeout(timer);
      setLasted(false);
    };
  }, [holds, ms]);
  return holds && lasted;
}

export const LiveStatusLine: React.FC<{ snapshot: DocSnapshot; noun: string; className?: string }> = ({
  snapshot,
  noun,
  className,
}) => {
  const long = useLasting(snapshot.phase === 'reconnecting', RECONNECT_WARNING_MS);
  return (
    <p role="status" className={cn('text-xs text-muted-foreground', className)}>
      {liveStatusText(snapshot, noun, long)}
    </p>
  );
};
