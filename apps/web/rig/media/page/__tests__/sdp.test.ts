import { describe, expect, test } from 'bun:test';
import { agreement } from '../sdp';

const DD = 'https://aomediacodec.github.io/av1-rtp-spec/#dependency-descriptor-rtp-header-extension';
const OFFER = [
  'v=0', 'a=group:BUNDLE 0 1 2',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9', 'a=mid:0', 'a=recvonly', 'a=rtpmap:111 opus/48000/2', 'a=rtpmap:63 red/48000/2', 'a=rtpmap:9 G722/8000',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63', 'a=mid:1', 'a=sendonly', 'a=rtpmap:111 opus/48000/2', 'a=rtpmap:63 red/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 118', 'a=mid:2', `a=extmap:12/sendonly ${DD}`, 'a=sendonly', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:118 red/90000',
].join('\r\n');
const ANSWER = [
  'v=0',
  'm=audio 7882 UDP/TLS/RTP/SAVPF 111 63', 'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2', 'a=rtpmap:63 red/48000/2',
  'm=audio 9 UDP/TLS/RTP/SAVPF 63 111', 'a=mid:1', 'a=recvonly', 'a=rtpmap:63 red/48000/2', 'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:2', `a=extmap:12 ${DD}`, 'a=recvonly', 'a=rtpmap:96 VP8/90000',
].join('\r\n');

describe('what offer and answer came to', () => {
  test('names direction, numbers, RED and dependency descriptor of each section', () => {
    expect(agreement(OFFER, ANSWER, true)).toEqual([
      { mid: '0', kind: 'audio', direction: 'recvonly', first: null, offered: ['opus:111', 'red:63'], answered: ['opus:111', 'red:63'], red: true, dependencyDescriptor: false },
      { mid: '1', kind: 'audio', direction: 'sendonly', first: 'red', offered: ['opus:111', 'red:63'], answered: ['red:63', 'opus:111'], red: true, dependencyDescriptor: false },
      { mid: '2', kind: 'video', direction: 'sendonly', first: 'vp8', offered: ['vp8:96'], answered: ['vp8:96'], red: false, dependencyDescriptor: true },
    ]);
  });

  test('says so when the answer leaves something out', () => {
    const poor = ANSWER.replaceAll('a=rtpmap:63 red/48000/2\r\n', '').replace('SAVPF 63 111', 'SAVPF 111').replace(`a=extmap:12 ${DD}\r\n`, '');
    const [, sound, picture] = agreement(OFFER, poor, true);
    expect([sound!.first, sound!.red, picture!.dependencyDescriptor]).toEqual(['opus', false, false]);
    // The same number for another extension is no agreement either.
    expect(agreement(OFFER, ANSWER.replace(DD, 'urn:other'), true)[2]!.dependencyDescriptor).toBe(false);
  });

  test('leaves out what is not in use', () => {
    expect(agreement(OFFER, ANSWER.replace('a=mid:2', 'a=mid:2\r\na=inactive').replace('a=recvonly\r\na=rtpmap:96', 'a=rtpmap:96'), true)).toHaveLength(2);
  });
});
