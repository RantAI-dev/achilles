import { expect, test } from 'bun:test';
import { holdBack } from '../holdBack.ts';

test('a held message goes out when its time is over, in order, and later ones at once', () => {
  const sent: unknown[] = [];
  const told: string[] = [];
  let release = () => {};
  const client = { sendOffer: (id: unknown) => void sent.push(id), sendIceCandidate: (id: unknown) => void sent.push(id) };
  holdBack(client, 'offer', 5000, (name) => void told.push(name), (work, ms) => {
    expect(ms).toBe(5000);
    release = work;
  });
  expect(told).toEqual([]);
  client.sendOffer(1);
  client.sendOffer(2);
  client.sendIceCandidate('c');
  expect(sent).toEqual(['c']);
  expect(told).toEqual(['held']);
  release();
  client.sendOffer(3);
  expect(sent).toEqual(['c', 1, 2, 3]);
  expect(told).toEqual(['held', 'released']);
});
