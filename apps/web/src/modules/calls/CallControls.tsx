import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PhoneOff } from 'lucide-react';
import type { MediaSession, MeetingReaction } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import { DeviceToggleButton } from '../meetings/stage/controls/DeviceToggleButton';

/** How long a failure stays on the bar. The bar is inside the fullscreen element, so this is seen there too. */
export const INLINE_ERROR_MS = 4000;

/** What the floating window and the full view need from CallDock: the media and the bar's actions. */
export interface CallBarState {
  media: MediaSession;
  videoCall: boolean;
  micOn: boolean;
  camOn: boolean;
  sharing: boolean;
  /** The line shown above the controls, or null. */
  notice: string | null;
  onError: (message: string) => void;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onToggleShare: () => void;
  onReact: (reaction: MeetingReaction) => void;
  onHangUp: () => void;
}

/** A one-line failure that clears itself. Calling `report` again restarts the time. */
export function useInlineError(ms = INLINE_ERROR_MS): { message: string | null; report: (text: string) => void } {
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const report = useCallback(
    (text: string) => {
      setMessage(text);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setMessage(null), ms);
    },
    [ms]
  );

  useEffect(() => () => clearTimeout(timer.current), []);
  return { message, report };
}

/** The slice of the bar a floating window needs; a meeting window has no share or react actions. */
export type FloatingCallBarState = Pick<
  CallBarState,
  'media' | 'videoCall' | 'micOn' | 'camOn' | 'notice' | 'onError' | 'onToggleMic' | 'onToggleCamera' | 'onHangUp'
>;

/** The mic and camera toggles. `compact` hides their labels, for the narrow floating window. */
export const CallDeviceButtons: React.FC<{ bar: FloatingCallBarState; compact?: boolean }> = ({ bar, compact = false }) => (
  <div className={cn('flex items-center gap-2', compact && '[&_span]:sr-only')}>
    <DeviceToggleButton
      kind="microphone"
      on={bar.micOn}
      onToggle={bar.onToggleMic}
      session={bar.media}
      onError={bar.onError}
      ariaLabel={bar.micOn ? 'Mute microphone' : 'Unmute microphone'}
    />
    {bar.videoCall && (
      <DeviceToggleButton
        kind="camera"
        on={bar.camOn}
        onToggle={bar.onToggleCamera}
        session={bar.media}
        onError={bar.onError}
        ariaLabel={bar.camOn ? 'Turn camera off' : 'Turn camera on'}
      />
    )}
  </div>
);

export const CallHangUp: React.FC<{ onHangUp: () => void; label?: string; text?: string }> = ({
  onHangUp,
  label = 'Hang up',
  text,
}) => (
  <Button variant="destructive" size="sm" aria-label={label} onClick={onHangUp}>
    <PhoneOff className="h-3.5 w-3.5" />
    {text ?? label}
  </Button>
);
