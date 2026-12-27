import type { Commands } from '../driver/protocol.ts';
import { isPicture } from '../signal/people.ts';
import type { Sending } from './sending.ts';
import type { Watching } from './watching.ts';

const CONNECT_MS = 5000;

function connected(connection: RTCPeerConnection): Promise<void> {
  return new Promise((done, fail) => {
    const late = setTimeout(() => fail(new Error(`the page did not reach itself in ${CONNECT_MS / 1000} s`)), CONNECT_MS);
    connection.onconnectionstatechange = () => {
      if (connection.connectionState !== 'connected') return;
      clearTimeout(late);
      done();
    };
  });
}

/**
 * The page sends to itself without a server, through the same strip, melody and measuring. What lip
 * sync comes out is that of the browser and the instrument.
 */
export async function loopback(who: string, given: Commands['loopback']['needs'], watching: Watching, sending: Sending) {
  const [near, far] = [new RTCPeerConnection(), new RTCPeerConnection()];
  near.onicecandidate = ({ candidate }) => void far.addIceCandidate(candidate ?? undefined);
  far.onicecandidate = ({ candidate }) => void near.addIceCandidate(candidate ?? undefined);
  const stops: (() => void)[] = [];
  far.ontrack = ({ track }) => {
    if (track.kind === 'audio') return void stops.push(watching.hear(who, 'microphone', track));
    stops.push(watching.see(who, 'camera', (video) => {
      video.srcObject = new MediaStream([track]);
      return () => void (video.srcObject = null);
    }));
  };
  try {
    for (const source of ['camera', 'microphone'] as const) {
      const track = sending.start({ source, person: given.person });
      const sendEncodings = isPicture(source) ? [{ maxBitrate: 500_000, maxFramerate: 15 }] : undefined;
      near.addTransceiver(track, { direction: 'sendonly', sendEncodings });
    }
    await near.setLocalDescription();
    await far.setRemoteDescription(near.localDescription!);
    await far.setLocalDescription();
    await near.setRemoteDescription(far.localDescription!);
    await connected(near);
    await new Promise((done) => setTimeout(done, given.ms));
  } finally {
    stops.forEach((stop) => stop());
    sending.stopAll();
    near.close();
    far.close();
  }
  return null;
}
