import { describe, expect, test } from 'bun:test';
import type { StepName } from '../../types.ts';
import { EXPECTED_LOSS, lossShare, parseCounters, shapeCommands } from '../shape.ts';

const peer = { ip: '10.231.7.10', mac: '3e:8c:79:7f:7e:9d' };
const lines = (step: Exclude<StepName, 'clean'>) => shapeCommands(step, peer).map((words) => words.join(' '));
const netem = (step: Exclude<StepName, 'clean'>) => lines(step).find((line) => line.includes('netem'))?.split('netem ')[1];

describe('the commands of a step', () => {
  test('use the settings of the plan', () => {
    expect(netem('rate400')).toBe('rate 400kbit limit 60');
    expect(netem('rate600')).toBe('rate 600kbit limit 60');
    expect(netem('loss10')).toBe('loss 10% limit 2000');
    expect(netem('jitter')).toBe('delay 80ms 30ms distribution normal loss 3% limit 2000');
    expect(netem('bunched')).toBe('delay 33ms loss 3% limit 2000 slot 60ms 120ms');
    expect(netem('cut')).toBe('loss 100%');
    expect(netem('jitter40')).toBe('delay 80ms 40ms distribution normal loss 1% limit 2000');
    expect(netem('bunched40')).toBe('delay 15ms loss 1% limit 2000 slot 83ms 166ms');
  });

  test('send every packet to the peer through the shaped band', () => {
    expect(lines('loss10')).toContain(
      'tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip dst 10.231.7.10/32 flowid 1:4',
    );
  });

  test('leave what goes elsewhere, like the link to the driver, in the open band', () => {
    expect(lines('cut')[0]).toBe('tc qdisc add dev eth0 root handle 1: prio bands 4 priomap' + ' 0'.repeat(16));
    expect(lines('cut').filter((line) => line.endsWith('flowid 1:4')).length).toBe(1);
  });

  test('count what the address filter missed in a band of its own, after all other filters', () => {
    expect(lines('loss10').at(-1)).toBe(
      'tc filter add dev eth0 parent 1: protocol all prio 4 u32 match ether dst 3e:8c:79:7f:7e:9d flowid 1:3',
    );
  });

  test('drop only UDP for tcponly', () => {
    const toPeer = lines('tcponly').filter((line) => line.includes('ip dst'));
    expect(toPeer.length).toBe(2);
    expect(toPeer[0]?.endsWith('match ip protocol 17 0xff flowid 1:4')).toBe(true);
    expect(toPeer[1]?.endsWith('prio 2 u32 match ip dst 10.231.7.10/32 flowid 1:1')).toBe(true);
    expect(netem('tcponly')).toBe('loss 100%');
  });

  test('refuse an address that is not one, because they run in a shell', () => {
    expect(() => shapeCommands('cut', { ...peer, ip: '1.2.3.4; id' })).toThrow('not an address');
    expect(() => shapeCommands('cut', { ...peer, mac: '' })).toThrow('not a hardware address');
  });
});

describe('the counters', () => {
  const row = (handle: string, packets = 0, drops = 0, bytes = 0) => ({ handle, packets, drops, bytes });
  const table = (...rows: object[]) => JSON.stringify([row('1:', 999, 99, 9999), row('10:', 500, 5, 5000), ...rows]);

  test('come from the shaped band and the bypass band, not from the rest', () => {
    expect(parseCounters(table(row('40:', 90, 10, 4500), row('30:', 2, 1)))).toEqual({
      sentPackets: 90,
      sentBytes: 4500,
      droppedPackets: 10,
      bypassedPackets: 3,
    });
  });

  test('are an error when the shaping was not there', () => {
    expect(() => parseCounters(table(row('30:')))).toThrow('the queue 40: is gone');
  });

  test('are an error that names the count when one is not a finite number of 0 or more', () => {
    const good = table(row('40:', 90, 10, 4500), row('30:', 2, 1));
    for (const [from, to, named] of [
      ['"packets":90', '"packets":"90"', '40: has no count of packets'],
      ['"bytes":4500', '"bytes":1e999', '40: has no count of bytes'],
      ['"drops":10', '"drops":-1', '40: has no count of drops'],
      ['"packets":2', '"packets":null', '30: has no count of packets'],
      ['"drops":1,', '', '30: has no count of drops'],
    ]) expect(() => parseCounters(good.replace(from!, to!))).toThrow(named!);
  });

  test('give the share that was lost, and none without traffic', () => {
    const none = { sentPackets: 0, sentBytes: 0, droppedPackets: 0, bypassedPackets: 0 };
    expect(lossShare({ ...none, sentPackets: 90, droppedPackets: 10 })).toBe(EXPECTED_LOSS.loss10);
    expect(lossShare(none)).toBe(null);
  });
});
