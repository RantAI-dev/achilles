import type { Room } from 'livekit-client';
import { pictureCodecs } from './sdp.ts';

/**
 * Makes this page offer H.264 and nothing else for every picture it begins to send. The client library
 * would ask the room first and change to a codec that is allowed there. The returned function ends it.
 * Every offer and answer is told, because a client that is refused may try again within a second.
 */
export function offerOnlyH264(room: Room, tell: (name: 'offers' | 'answered', codecs: string[]) => void): () => void {
  const me = room.localParticipant as unknown as { enabledPublishVideoCodecs: unknown[] };
  const allowed = me.enabledPublishVideoCodecs;
  me.enabledPublishVideoCodecs = [];
  const all = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const wanted = all.filter(({ mimeType }) => mimeType.toLowerCase() === 'video/h264');
  const { addTransceiver } = RTCPeerConnection.prototype;
  const { setLocalDescription, setRemoteDescription } = RTCPeerConnection.prototype as {
    setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void>;
    setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  };

  RTCPeerConnection.prototype.addTransceiver = function (track, init) {
    const made = addTransceiver.call(this, track, init);
    // A browser without H.264 offers what it has, and the case then sees that.
    if (typeof track !== 'string' && track.kind === 'video' && wanted.length > 0) made.setCodecPreferences(wanted);
    return made;
  };
  RTCPeerConnection.prototype.setLocalDescription = function (description?: RTCLocalSessionDescriptionInit) {
    if (description?.type === 'offer') tell('offers', pictureCodecs(description.sdp ?? '', 'offer'));
    return setLocalDescription.call(this, description);
  };
  RTCPeerConnection.prototype.setRemoteDescription = function (description: RTCSessionDescriptionInit) {
    if (description.type === 'answer') tell('answered', pictureCodecs(description.sdp ?? '', 'answer'));
    return setRemoteDescription.call(this, description);
  };
  return () => {
    me.enabledPublishVideoCodecs = allowed;
    Object.assign(RTCPeerConnection.prototype, { addTransceiver, setLocalDescription, setRemoteDescription });
  };
}
