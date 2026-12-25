import type { Room } from 'livekit-client';
import { agreement, sectionsOf, type AgreedSection } from './sdp.ts';
import { chosenPair } from './stats.ts';

/** The part of the client's peer connections that is read. It has no public way to them. */
interface Transport {
  getStats(): Promise<ReadonlyMap<string, unknown>> | undefined;
  getLocalDescription(): RTCSessionDescription | null | undefined;
  getRemoteDescription(): RTCSessionDescription | null | undefined;
}

/** Reports what was agreed with the server and which way media takes, first of all and after every change. */
export function reportSession(room: Room, report: (detail: Record<string, unknown>) => void) {
  const { engine } = room as unknown as { engine?: { pcManager?: { publisher?: Transport; subscriber?: Transport } } };
  const known = new Map<string, string>();
  let sent = new Map<string, string>();

  return {
    /** The codec this page sends a track with, by name, once it is agreed. */
    sentCodec: (track: MediaStreamTrack): string | undefined => sent.get(track.id),
    /** Section count and UTF-8 byte length of the active remote SDP (subscriber preferred in dual-PC mode). */
    describe(): { connection: 'subscriber' | 'publisher' | 'none'; sections: number; bytes: number } {
      for (const name of ['subscriber', 'publisher'] as const) {
        const sdp = engine?.pcManager?.[name]?.getRemoteDescription()?.sdp;
        if (sdp) {
          return { connection: name, sections: sectionsOf(sdp).length, bytes: new TextEncoder().encode(sdp).byteLength };
        }
      }
      return { connection: 'none', sections: 0, bytes: 0 };
    },
    async look() {
      for (const name of ['publisher', 'subscriber'] as const) {
        const transport = engine?.pcManager?.[name];
        const local = transport?.getLocalDescription();
        const remote = transport?.getRemoteDescription();
        const stats = await transport?.getStats();
        if (!local || !remote || !stats) continue;
        const sections: AgreedSection[] = agreement(local.sdp, remote.sdp, local.type === 'offer');
        if (name === 'publisher') sent = sentCodecs(local.sdp, sections);
        const detail = { connection: name, pair: chosenPair(stats), sections };
        const text = JSON.stringify(detail);
        if (known.get(name) === text) continue;
        known.set(name, text);
        report(detail);
      }
    },
  };
}

/** Track id by section: `a=msid:<stream> <track>`. */
function sentCodecs(sdp: string, sections: readonly AgreedSection[]): Map<string, string> {
  const codecs = new Map<string, string>();
  for (const part of sdp.split(/^m=/m).slice(1)) {
    const mid = /^a=mid:(\S+)/m.exec(part)?.[1];
    const track = /^a=msid:\S+ (\S+)/m.exec(part)?.[1];
    const section = sections.find((each) => each.mid === mid);
    if (track && section?.first) codecs.set(track, `${section.kind}/${section.first}`);
  }
  return codecs;
}
