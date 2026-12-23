/* Who else has which boxes of the page selected. */
import type { SlideElement } from '../deck';
import { toneClass } from '../../../../lib/calendarTone';
import { cn } from '../../../../lib/cn';
import { PEER_TONES } from '../../sheets/grid/theme';
import { place } from './SelectionChrome';
import type { Placements } from './transform';

export interface Peer {
  id: string;
  name: string;
  /** Index into the tones of people. */
  tone: number;
  ids: readonly string[];
  /** Where their boxes are while they drag them. */
  frames?: Placements;
}

export function Peers({ peers, own, css }: { peers: readonly Peer[]; own: readonly SlideElement[]; css: (emu: number) => number }) {
  return peers.map((peer) =>
    own
      .filter((element) => peer.ids.includes(element.id))
      .map((element, at) => {
        const { frame, rot } = peer.frames?.[element.id] ?? element;
        return (
          <div
            key={`${peer.id}:${element.id}`}
            data-peer={peer.id}
            className={cn(toneClass(PEER_TONES[peer.tone % PEER_TONES.length]), 'pointer-events-none absolute border-2 border-(--ce-bar)')}
            style={place(frame, rot, css)}
          >
            {at === 0 && <span className="absolute bottom-full -left-0.5 rounded-t-sm bg-(--ce-bar) px-1 text-xs whitespace-nowrap text-background">{peer.name}</span>}
          </div>
        );
      }),
  );
}
