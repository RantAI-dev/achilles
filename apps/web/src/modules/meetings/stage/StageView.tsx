import React from 'react';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import type { UserProfile } from '../../../types/achilles';
import { cn } from '../../../lib/cn';
import { GalleryLayout, ScreenLayout, SpeakerLayout, galleryShape, type TileRenderer } from './StageLayouts';
import { StageTile, type StageTileVariant } from './StageTile';
import { computeStageLayout, maxGridTiles, type StageViewState } from './stageLayout';
import { useActiveSpeaker } from './useActiveSpeaker';
import { useElementSize } from './useElementSize';
import { phoneSelfBox } from './phoneSelfBox';

export interface StageViewProps {
  snapshot: MediaSessionSnapshot;
  session: MediaSession | null;
  /** Profiles by user id; a participant whose profile is missing is shown by the caller's fallback. */
  userOf: (userId: string) => UserProfile;
  view: StageViewState;
  onViewChange: (next: StageViewState) => void;
  hostUserId?: string;
  /** The stage's outer size. Tests pass it; otherwise the stage measures itself. */
  size?: { width: number; height: number };
  /** The floating call window: always speaker, no tile menus, small avatars. */
  compact?: boolean;
}

/** The stage's padding, in px (Tailwind p-2). The layout math works on the inside. */
const PAD = 8;

/**
 * The stage for a call or a meeting: it fills the space it is given and picks a layout from the
 * room (auto, speaker, gallery, or the shared screen). Pure layout choices live in stageLayout.ts;
 * this component renders them.
 */
/** The corner picture of you on a phone: portrait, like the phone's own camera. */

export const StageView: React.FC<StageViewProps> = ({
  snapshot,
  session,
  userOf,
  view,
  onViewChange,
  hostUserId,
  size,
  compact = false,
}) => {
  const measured = useElementSize<HTMLDivElement>();
  const outer = size ?? measured.size;
  const width = Math.max(0, outer.width - PAD * 2);
  const height = Math.max(0, outer.height - PAD * 2);
  const activeSpeaker = useActiveSpeaker(snapshot.participants);

  const effective: StageViewState = compact ? { ...view, mode: 'speaker' } : view;
  const participants = snapshot.participants;
  let layout = computeStageLayout({ participants, view: effective, lastSpeakerIdentity: activeSpeaker });
  // A gallery of fewer than two tiles is useless: show the speaker layout instead.
  const cap = maxGridTiles(width, height);
  if (layout.kind === 'gallery' && cap < 2 && participants.length > cap) {
    layout = computeStageLayout({
      participants,
      view: { ...effective, mode: 'speaker' },
      lastSpeakerIdentity: activeSpeaker,
    });
  }

  // On a phone a gallery stacks everyone in one column; you move to a small picture on the right
  // instead, as in Google Meet, so the others get the room. It keeps clear of every name and ⋮ menu.
  const phoneSelf =
    !compact && layout.kind === 'gallery' && width > 0 && width < 480 && layout.tiles.length >= 3
      ? (layout.tiles.find((p) => p.isLocal) ?? null)
      : null;
  if (phoneSelf && layout.kind === 'gallery') layout = { kind: 'gallery', tiles: layout.tiles.filter((p) => p !== phoneSelf) };
  const selfBox = phoneSelf && layout.kind === 'gallery' ? phoneSelfBox(layout.tiles.length, outer, PAD) : null;

  const renderTile: TileRenderer = (participant, variant: StageTileVariant, options) => (
    <StageTile
      key={participant.identity}
      participant={participant}
      user={userOf(participant.userId)}
      session={session}
      reactions={snapshot.reactions}
      isHostParticipant={hostUserId !== undefined && participant.userId === hostUserId}
      variant={variant}
      pinned={view.pinnedIdentity === participant.identity}
      compact={compact}
      tileHeight={options?.tileHeight}
      tileWidth={options?.tileWidth}
      labelReserveRight={options?.labelReserveRight}
      onTogglePin={
        compact
          ? undefined
          : () =>
              onViewChange({
                ...view,
                pinnedIdentity: view.pinnedIdentity === participant.identity ? null : participant.identity,
              })
      }
      onHideSelf={
        compact || !participant.isLocal ? undefined : () => onViewChange({ ...view, hideSelf: true })
      }
    />
  );

  const showSelfPill =
    !compact && view.hideSelf && participants.length === 2 && participants.some((p) => p.isLocal);

  return (
    <div
      ref={measured.ref}
      role="region"
      aria-label="Stage"
      data-layout={layout.kind}
      data-mode={effective.mode}
      data-cols={layout.kind === 'gallery' ? galleryShape(layout.tiles.length, width, height).fit.cols : undefined}
      className={cn('relative h-full w-full min-h-0 min-w-0 overflow-hidden bg-zinc-950 p-2 text-white')}
    >
      {layout.kind === 'gallery' && (
        <GalleryLayout
          tiles={layout.tiles}
          width={width}
          height={height}
          renderTile={renderTile}
          onMore={() => onViewChange({ ...view, mode: 'speaker' })}
          fill={phoneSelf !== null}
        />
      )}
      {selfBox && phoneSelf && (
        <div
          data-phone-self=""
          className="absolute z-20 overflow-hidden rounded-xl shadow-lg ring-1 ring-white/10"
          style={selfBox}
        >
          {renderTile(phoneSelf, 'self', { tileWidth: selfBox.width, tileHeight: selfBox.height })}
        </div>
      )}
      {layout.kind === 'speaker' && (
        <SpeakerLayout
          width={width}
          height={height}
          main={layout.main}
          strip={layout.strip}
          floatingSelf={layout.floatingSelf}
          renderTile={renderTile}
          showSelfPill={showSelfPill && layout.floatingSelf === null}
          onShowSelf={() => onViewChange({ ...view, hideSelf: false })}
          onMinimizeSelf={compact ? undefined : () => onViewChange({ ...view, hideSelf: true })}
          compact={compact}
        />
      )}
      {layout.kind === 'screen' && (
        <ScreenLayout
          width={width}
          height={height}
          screen={layout.screen}
          sharerName={userOf(layout.screen.userId).name}
          strip={layout.strip}
          session={session}
          renderTile={renderTile}
          compact={compact}
        />
      )}
    </div>
  );
};
