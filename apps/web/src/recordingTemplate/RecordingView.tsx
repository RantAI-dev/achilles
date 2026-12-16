import { useEffect, useRef, type CSSProperties } from 'react';
import type { RecordingFrame, TileFrame } from './recordingFrame';
import type { TrackLike } from './roomLike';
import type { ViewState } from './roomSession';

export function RecordingView({ state }: { state: ViewState }) {
  if (state.phase === 'error') {
    return (
      <main className="page" data-phase="error">
        <p className="error" role="alert">
          {state.reason}
        </p>
      </main>
    );
  }
  if (state.phase === 'connecting') {
    return <main className="page" data-phase="connecting" />;
  }
  return <Frame phase={state.phase} frame={state.frame} />;
}

function Frame({ phase, frame }: { phase: 'live' | 'ended'; frame: RecordingFrame }) {
  if (frame.screen) {
    return (
      <main className="page" data-phase={phase}>
        <section className="stage">
          <TrackVideo track={frame.screen.track} />
          <span className="name">{frame.screen.label}</span>
        </section>
        <section className="strip">
          <Tiles frame={frame} />
        </section>
      </main>
    );
  }
  const count = frame.tiles.length + (frame.overflow > 0 ? 1 : 0);
  return (
    <main className="page" data-phase={phase}>
      <section className="grid" style={gridColumns(count)}>
        <Tiles frame={frame} />
      </section>
    </main>
  );
}

function Tiles({ frame }: { frame: RecordingFrame }) {
  return (
    <>
      {frame.tiles.map((tile) => (
        <ParticipantTile key={tile.identity} tile={tile} />
      ))}
      {frame.overflow > 0 ? <div className="tile overflow">+{frame.overflow}</div> : null}
    </>
  );
}

function ParticipantTile({ tile }: { tile: TileFrame }) {
  return (
    <div className="tile" data-identity={tile.identity} data-speaking={tile.speaking ? 'true' : 'false'}>
      {tile.camera ? (
        <TrackVideo track={tile.camera} />
      ) : (
        <div className="initials" aria-hidden="true">
          {tile.initials}
        </div>
      )}
      <span className="name">{tile.label}</span>
    </div>
  );
}

/** Draws a video track into a muted video element, and detaches it when the element goes. */
function TrackVideo({ track }: { track: TrackLike }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [track]);
  return <video ref={ref} className="video" autoPlay muted playsInline />;
}

/** The square-ish grid that fits the tiles: 1 column for 1, 2 for 2 to 4, 3 for 5 to 9. */
function gridColumns(count: number): CSSProperties {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  return { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` };
}
