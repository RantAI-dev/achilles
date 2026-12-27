import { describe, expect, test } from 'bun:test';
import { chosenPair, mediaRows } from '../stats';

const about = { t: 5, who: 'ana', from: 'ben', source: 'microphone' as const };
const report = (...rows: { id: string; [name: string]: unknown }[]) => new Map(rows.map((row) => [row.id, row]));

describe('rows of getStats', () => {
  test('take the fields under the names of both directions and leave out what is absent', () => {
    const rows = report(
      { id: 'c', type: 'codec', mimeType: 'audio/opus' },
      { id: 'i', type: 'inbound-rtp', codecId: 'c', packetsReceived: 7, bytesReceived: 70, packetsLost: 1, concealedSamples: 0 },
      { id: 'r', type: 'remote-outbound-rtp', packetsSent: 9 },
    );
    expect(mediaRows(rows, about)).toEqual([
      { k: 'stats', ...about, dir: 'in', packetsLost: 1, concealedSamples: 0, packets: 7, bytes: 70, codec: 'audio/opus' },
    ]);
  });

  test('have what the browser says about sound played slower and faster', () => {
    const slowed = { insertedSamplesForDeceleration: 480, removedSamplesForAcceleration: 96 };
    const rows = report({ id: 'i', type: 'inbound-rtp', ...slowed });
    expect(mediaRows(rows, about)).toEqual([{ k: 'stats', ...about, dir: 'in', ...slowed }]);
  });

  test('name the sent sound as the SDP does', () => {
    const rows = report(
      { id: 'c', type: 'codec', mimeType: 'audio/opus' },
      { id: 'o', type: 'outbound-rtp', codecId: 'c', packetsSent: 3, rid: 'q', qualityLimitationReason: 'cpu' },
    );
    const [row] = mediaRows(rows, { ...about, from: 'ana' }, 'audio/red');
    expect([row!.dir, row!.codec, row!.packets, row!.rid, row!.qualityLimitationReason]).toEqual(['out', 'audio/red', 3, 'q', 'cpu']);
  });
});

describe('the chosen pair', () => {
  const ends = [
    { id: 'l', type: 'local-candidate', candidateType: 'prflx', protocol: 'udp', port: 40_000 },
    { id: 's', type: 'remote-candidate', candidateType: 'host', protocol: 'tcp', tcpType: 'passive', port: 7881 },
  ];
  const pairs = [
    { id: 'p0', type: 'candidate-pair', localCandidateId: 'x', remoteCandidateId: 'y', nominated: true },
    { id: 'p1', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 's' },
  ];
  const expected = { local: 'prflx udp port 40000', remote: 'host tcp passive port 7881' };

  test('is the one the transport names, or the one that is marked', () => {
    expect(chosenPair(report(...ends, ...pairs, { id: 't', type: 'transport', selectedCandidatePairId: 'p1' }))).toEqual(expected);
    expect(chosenPair(report(...ends, pairs[0]!, { ...pairs[1]!, selected: true }))).toEqual(expected);
    expect(chosenPair(report(...ends, ...pairs))).toBeNull();
  });
});
