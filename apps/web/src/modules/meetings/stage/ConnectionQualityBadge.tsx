import React from 'react';
import { SignalLow, WifiOff } from 'lucide-react';
import type { ShownConnectionQuality } from '../../../api/media/connectionQuality';
import { cn } from '../../../lib/cn';

export interface ConnectionQualityBadgeProps {
  quality: ShownConnectionQuality;
  /** Your own mark names you and is announced politely; other people's marks stay quiet. */
  isLocal: boolean;
  /** Small tiles show the icon alone. */
  iconOnly?: boolean;
  /** Tiles sit on video, the panel on the theme surface, so each needs its own contrast. */
  variant?: 'tile' | 'panel';
  className?: string;
}

const TILE_CLASSES: Record<ShownConnectionQuality, string> = {
  poor: 'border-amber-400/40 bg-amber-500/20 text-amber-200',
  // Solid badge fill with its foreground: red text on the dark tile reaches only about
  // 3:1 contrast, white on the badge fill reaches 4.75:1 in both themes.
  lost: 'border-badge bg-badge text-badge-foreground',
};

const PANEL_CLASSES: Record<ShownConnectionQuality, string> = {
  poor: 'border-amber-600/40 bg-amber-500/10 text-amber-800 dark:text-amber-300',
  lost: 'border-destructive/35 bg-destructive/[0.06] text-destructive',
};

/** The mark for a poor or lost connection, on a stage tile or in the participant list. */
export const ConnectionQualityBadge: React.FC<ConnectionQualityBadgeProps> = ({
  quality,
  isLocal,
  iconOnly = false,
  variant = 'tile',
  className,
}) => {
  const label = isLocal
    ? quality === 'poor'
      ? 'Your connection is poor'
      : 'Connection lost'
    : quality === 'poor'
      ? 'Poor connection'
      : 'Connection lost';
  const Icon = quality === 'poor' ? SignalLow : WifiOff;
  return (
    <span
      role={iconOnly ? 'img' : undefined}
      aria-label={iconOnly ? label : undefined}
      aria-live={isLocal ? 'polite' : undefined}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-xs font-medium backdrop-blur-sm',
        variant === 'tile' ? TILE_CLASSES[quality] : PANEL_CLASSES[quality],
        className
      )}
    >
      <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      {!iconOnly && <span>{label}</span>}
    </span>
  );
};
