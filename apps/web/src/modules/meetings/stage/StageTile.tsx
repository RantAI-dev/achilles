import React, { useEffect, useRef } from 'react';
import { EllipsisVertical, EyeOff, Hand, Mic, MicOff, Pin, PinOff } from 'lucide-react';
import type { MediaParticipantState, MediaReactionEvent, MediaSession } from '../../../api/media/mediaSession';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import type { UserProfile } from '../../../types/achilles';
import { cn } from '../../../lib/cn';
import { ConnectionQualityBadge } from './ConnectionQualityBadge';

/** Where the tile sits: the main area, a grid cell, the filmstrip, or the floating self view. */
export type StageTileVariant = 'main' | 'grid' | 'strip' | 'self';

export interface StageTileProps {
  participant: MediaParticipantState;
  user: UserProfile;
  session: MediaSession | null;
  reactions: MediaReactionEvent[];
  isHostParticipant: boolean;
  variant: StageTileVariant;
  pinned: boolean;
  onTogglePin?: () => void;
  /** Only the local tile offers "Hide my view". */
  onHideSelf?: () => void;
  /** The floating call window: no tile menu, small avatar. */
  compact?: boolean;
  /** Pixels on the right the name pill must leave free, for the floating self view. */
  labelReserveRight?: number;
  /** The tile's height in px, as the layout sized it; below 72 px the hand badge shows only its icon. */
  tileHeight?: number;
  /** The tile's width in px, as the layout sized it; below 220 px the connection mark shows only its icon. */
  tileWidth?: number;
}

const PRESS =
  'transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100';

function avatarSize(variant: StageTileVariant, compact: boolean): 'sm' | 'md' | 'lg' {
  if (compact) return 'sm';
  return variant === 'main' || variant === 'grid' ? 'lg' : 'md';
}

/**
 * One person on the stage. The name and mic state sit bottom left in one pill (Zoom, Meet). A
 * speaking tile gets an inset ring, so the stage's overflow clipping never cuts it.
 */
export const StageTile: React.FC<StageTileProps> = ({
  participant,
  user,
  session,
  reactions,
  isHostParticipant,
  variant,
  pinned,
  onTogglePin,
  onHideSelf,
  compact = false,
  labelReserveRight,
  tileHeight,
  tileWidth,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!session || !el || !participant.cameraOn) return;
    return session.attach(participant.identity, 'camera', el);
  }, [session, participant.identity, participant.cameraOn]);

  const name = user.name;
  const youSuffix = participant.isLocal ? ' (You)' : '';
  const isSelfView = variant === 'self';
  const latestReaction = reactions.filter((r) => r.identity === participant.identity).at(-1);
  // The floating self view has its own minimize button, and pinning yourself there makes no sense.
  const showMenu =
    !compact && !isSelfView && (onTogglePin !== undefined || (participant.isLocal && onHideSelf !== undefined));

  return (
    <div
      data-participant-id={participant.userId}
      data-speaking={participant.isSpeaking ? 'true' : 'false'}
      data-slot={variant}
      className={cn(
        'group/tile relative h-full w-full overflow-hidden rounded-xl bg-zinc-800 text-white',
        participant.isSpeaking && 'ring-2 ring-inset ring-emerald-400 transition-shadow duration-150 motion-reduce:transition-none'
      )}
    >
      {participant.cameraOn ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={participant.isLocal}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <UserAvatar user={user} size={avatarSize(variant, compact)} />
        </div>
      )}

      <div
        className={cn(
          'absolute z-10 flex items-center gap-1.5 rounded-md bg-black/60 text-xs text-white backdrop-blur-sm',
          isSelfView ? 'bottom-1 left-1 max-w-[calc(100%-0.5rem)] px-1.5 py-0.5' : 'bottom-2 left-2 max-w-[calc(100%-1rem)] px-2 py-1'
        )}
        style={labelReserveRight === undefined ? undefined : { maxWidth: `calc(100% - ${16 + labelReserveRight}px)` }}
      >
        {participant.micOn ? (
          <span role="img" aria-label={`${name} mic on`} className="inline-flex shrink-0 text-white/80">
            <Mic aria-hidden="true" className="h-3.5 w-3.5" />
          </span>
        ) : (
          <span role="img" aria-label={`${name} muted`} className="inline-flex shrink-0 text-rose-300">
            <MicOff aria-hidden="true" className="h-3.5 w-3.5" />
          </span>
        )}
        {pinned && (
          <span role="img" aria-label={`${name} is pinned`} className="inline-flex shrink-0">
            <Pin aria-hidden="true" className="h-3.5 w-3.5" />
          </span>
        )}
        {/* The small floating self view says only "You", so the label fits a 96 px tile. */}
        <span className="truncate">{isSelfView ? 'You' : `${name}${youSuffix}`}</span>
        {isHostParticipant && !isSelfView && <span className="shrink-0 text-white/70">Host</span>}
      </div>

      {/* Below 56 px tall every corner is taken (name pill, hand, minimise), so the mark hides there.
          The compact window says your own state in a row of its own. */}
      {participant.connectionQuality && !(compact && participant.isLocal) && !(tileHeight !== undefined && tileHeight < 56) && (
        <div
          className={cn(
            'absolute z-10',
            tileHeight !== undefined && tileHeight < 72 ? 'top-1 left-1' : 'top-2 left-2'
          )}
        >
          <ConnectionQualityBadge
            quality={participant.connectionQuality}
            isLocal={participant.isLocal}
            iconOnly={
              isSelfView ||
              (tileWidth !== undefined && tileWidth < 220) ||
              (tileHeight !== undefined && tileHeight < 72)
            }
          />
        </div>
      )}

      {(participant.handRaised || latestReaction) && (
        <div className="absolute top-2 right-2 z-10 flex items-center gap-1.5">
          {participant.handRaised &&
            (variant === 'strip' && tileHeight !== undefined && tileHeight < 72 ? (
              <span
                aria-label="Hand raised"
                className="inline-flex items-center rounded-full border border-amber-400/40 bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium text-amber-200"
              >
                <Hand aria-hidden="true" className="h-3 w-3" />
              </span>
            ) : (
              <span
                aria-label={`${name} raised hand`}
                className="inline-flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/20 px-2 py-0.5 text-xs font-medium text-amber-200"
              >
                <Hand aria-hidden="true" className="h-3 w-3" />
                <span>Hand raised</span>
              </span>
            ))}
          {latestReaction && (
            <span
              aria-label={`${name} reacted ${latestReaction.reaction}`}
              className="inline-flex items-center rounded-full border border-white/15 bg-zinc-950/85 px-2 py-0.5 text-sm"
            >
              {latestReaction.reaction}
            </span>
          )}
        </div>
      )}

      {showMenu && (
        <div className="absolute right-2 bottom-2 z-20">
          <MenuRoot>
            <MenuTrigger
              aria-label={`Options for ${name}`}
              className={cn(
                'inline-flex h-7 w-7 items-center justify-center rounded-md bg-black/60 text-white outline-none backdrop-blur-sm hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-ring',
                'opacity-100 sm:opacity-0 sm:group-hover/tile:opacity-100 sm:group-focus-within/tile:opacity-100 aria-expanded:opacity-100',
                PRESS
              )}
            >
              <EllipsisVertical aria-hidden="true" className="h-4 w-4" />
            </MenuTrigger>
            <MenuContent side="top" align="end">
              {onTogglePin && (
                <MenuItem onClick={onTogglePin}>
                  {pinned ? <PinOff aria-hidden="true" className="h-4 w-4" /> : <Pin aria-hidden="true" className="h-4 w-4" />}
                  {pinned ? `Unpin ${name}` : `Pin ${name}`}
                </MenuItem>
              )}
              {participant.isLocal && onHideSelf && (
                <MenuItem onClick={onHideSelf}>
                  <EyeOff aria-hidden="true" className="h-4 w-4" />
                  Hide my view
                </MenuItem>
              )}
            </MenuContent>
          </MenuRoot>
        </div>
      )}
    </div>
  );
};
