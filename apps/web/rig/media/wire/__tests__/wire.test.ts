import { describe, expect, test } from 'bun:test';
import { protocolVersion, version } from 'livekit-client';
import { agreement } from '../../page/sdp.ts';
import { addressOf } from '../addresses.ts';
import { statusOf } from '../knock.ts';
import { JoinRequest, joinParameters, WrappedJoinRequest } from '../messages.ts';
import { madeUpAnswer, madeUpEnds, madeUpOffer } from '../sdp.ts';
import { ENDS, madeUpClient, OFFER, said } from './made.ts';

describe('addresses', () => {
  const server = 'http://10.0.0.1:7880/';

  test('are those of the client library, the one to check a token behind the one to join', () => {
    const path = (address: 'ours' | 'older', at: 'join' | 'check') => addressOf(server, address, at, 'x').pathname;
    expect([path('ours', 'join'), path('ours', 'check')]).toEqual(['/rtc/v1', '/rtc/v1/validate']);
    expect([path('older', 'join'), path('older', 'check')]).toEqual(['/rtc', '/rtc/validate']);
  });

  test('hold the token, or no word of it', () => {
    expect(addressOf(server, 'older', 'join', 'x').searchParams.get('access_token')).toBe('x');
    expect(addressOf(server, 'ours', 'join', null).searchParams.has('access_token')).toBe(false);
  });

  test('hold a join whose length is a multiple of four, as the client library sends it', () => {
    for (const sdp of ['', 'a', 'ab', 'abc']) {
      expect(addressOf(server, 'ours', 'join', 'x', { type: 'offer', sdp, id: 1 }).searchParams.get('join_request')!.length % 4).toBe(0);
    }
  });

  test('name the client library that is installed', () => {
    expect([joinParameters.version, joinParameters.protocol]).toEqual([version, String(protocolVersion)]);
  });

  test('carry the offer that goes with a join', () => {
    const url = addressOf(server, 'ours', 'join', 'x', { type: 'offer', sdp: 'an offer', id: 1 });
    const wrapped = WrappedJoinRequest.fromBinary(Buffer.from(url.searchParams.get('join_request')!, 'base64url'));
    const { publisherOffer, connectionSettings } = JoinRequest.fromBinary(wrapped.joinRequest);
    expect([publisherOffer!.type, publisherOffer!.sdp, publisherOffer!.id, connectionSettings!.autoSubscribe]).toEqual(['offer', 'an offer', 1, true]);
  });

  test('carry reconnect and sid for both addresses', () => {
    const older = addressOf(server, 'older', 'join', 'x', undefined, { sid: 'PA_123' });
    expect([older.searchParams.get('reconnect'), older.searchParams.get('sid')]).toEqual(['1', 'PA_123']);
    const ours = addressOf(server, 'ours', 'join', 'x', undefined, { sid: 'PA_123' });
    const wrapped = WrappedJoinRequest.fromBinary(Buffer.from(ours.searchParams.get('join_request')!, 'base64url'));
    const { reconnect, participantSid } = JoinRequest.fromBinary(wrapped.joinRequest);
    expect([reconnect, participantSid]).toEqual([true, 'PA_123']);
  });
});

test('nothing that lets somebody in is told', () => {
  const { client, told } = madeUpClient();
  client.hear(said('refreshToken', 'hush-1'));
  client.hear(said('roomMoved', { token: 'hush-2' }));
  client.hear(said('join', { room: { turnPassword: 'hush-4' }, iceServers: [{ urls: ['turn:x'], username: 'u', credential: 'hush-3' }] }));
  expect(told).toHaveLength(3);
  expect(JSON.stringify(told).includes('hush')).toBe(false);
  expect(JSON.stringify(told)).toContain('turn:x');
});

test('the login of a connection is told in no text, and the places it can be reached at are', () => {
  const line = 'candidate:1 1 udp 1 10.0.0.1 7882 typ host ufrag hush-1';
  const { client, told } = madeUpClient();
  for (const name of ['offer', 'answer']) {
    client.hear(said(name, { type: name, id: 1, sdp: `v=0\r\na=ice-ufrag:hush-2\r\na=ice-pwd:hush/3+\r\na=${line} generation 0\r\na=mid:0\r\n` }));
  }
  client.hear(said('trickle', { candidateInit: JSON.stringify({ candidate: line, usernameFragment: 'hush-4' }) }));
  client.hear(said('trickle', { candidateInit: `{"candidate":"${line}` }));
  // Not only where one is expected.
  client.hear(said('update', { participants: [{ metadata: `a=${line}\na=ice-pwd:hush-5\nA=ICE-UFRAG:hush-6` }] }));
  client.closed(1008, 'a=ice-pwd:hush-7');
  expect(JSON.stringify(told).includes('hush')).toBe(false);
  const [offer, , , trickle] = told.map(({ detail }) => detail);
  expect(offer!.sdp).toBe(`v=0\r\na=ice-ufrag:<secret>\r\na=ice-pwd:<secret>\r\na=${line.replace('hush-1', '<secret>')} generation 0\r\na=mid:0\r\n`);
  expect(JSON.parse(trickle!.candidateInit as string)).toEqual({ candidate: line.replace('hush-1', '<secret>'), usernameFragment: '<secret>' });
});

test('the login in the address of a relay is not told, and the address is', () => {
  const { client, told } = madeUpClient();
  client.hear(said('join', { iceServers: [{ urls: ['turn:hush:hush@10.0.0.1:3478?transport=udp', 'turns:10.0.0.2:5349'] }] }));
  const [relay] = told[0]!.detail.iceServers as { urls: string[] }[];
  expect(relay!.urls).toEqual(['turn:<secret>@10.0.0.1:3478?transport=udp', 'turns:10.0.0.2:5349']);
});

describe('a made-up answer', () => {
  const answer = madeUpAnswer(OFFER, ENDS);

  test('takes every section that is offered, and sends in none', () => {
    expect(agreement(OFFER, answer, true).map(({ mid, kind, direction, answered }) => [mid, kind, direction, answered])).toEqual([['1', 'video', 'sendonly', ['vp8:96']]]);
    expect(answer.match(/^a=mid:.*$/gm)!.map((line) => line.trim())).toEqual(['a=mid:0', 'a=mid:1', 'a=mid:2']);
    expect(answer.match(/^a=(recvonly|sendonly|sendrecv|inactive)/gm)!).toEqual(['a=recvonly', 'a=recvonly', 'a=inactive']);
  });

  test('has ends of its own, and nothing of the tracks and places of the other side', () => {
    expect(answer.match(/^a=ice-ufrag:ours/gm)!).toHaveLength(3);
    for (const theirs of ['theirs', 'candidate', 'msid', 'ssrc', '00:11', 'actpass']) expect(answer.includes(theirs)).toBe(false);
  });
});

test('a made-up offer asks for a data channel alone', () => {
  expect(madeUpOffer(ENDS).match(/^m=.*$/gm)!.map((line) => line.trim())).toEqual(['m=application 9 UDP/DTLS/SCTP webrtc-datachannel']);
  // Whoever offers leaves it to the other side who begins, and says how to get in.
  expect(madeUpOffer(ENDS).match(/^a=(ice|setup|fingerprint).*$/gm)!.map((line) => line.trim()))
    .toEqual(['a=ice-ufrag:ours', 'a=ice-pwd:our-password', 'a=fingerprint:sha-256 AA:BB', 'a=setup:actpass']);
  // Shorter ones are refused by the other side.
  const { user, password, fingerprint } = madeUpEnds();
  expect(user.length >= 4 && password.length >= 22 && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)).toBe(true);
});

test('the status is read from the first line, once it is whole', () => {
  expect(statusOf('HTTP/1.1 40')).toBeNull();
  expect(statusOf('HTTP/1.1 401 Unauth')).toBeNull();
  expect(statusOf('HTTP/1.1 401 Unauthorized\r\n')).toBe(401);
  expect(statusOf('hello\r\n')).toBeNull();
});
