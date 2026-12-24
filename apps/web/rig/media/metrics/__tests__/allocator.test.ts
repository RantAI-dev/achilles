import { describe, expect, test } from 'bun:test';
import { congestion, isLiveKit, stateChanges } from '../allocator';

/** Lines in the form the server writes them, with made-up times and ids. */
const line = (time: string, participant: string, from: string, to: string) =>
  `${time}026054Z ${time}Z\tINFO\tlivekit.transport.cc\tstreamallocator/streamallocator.go:904\tstream allocator: state change\t` +
  `{"room": "rig", "roomID": "RM_madeUp000000", "participant": "${participant}", "participantID": "PA_madeUp000000", ` +
  `"remote": false, "transport": "PUBLISHER", "from": "${from}", "to": "${to}"}`;
const LOG = [
  '2026-01-02T03:00:00.065703643Z 2026-01-02T03:00:00.065Z\tINFO\tlivekit\tservice/server.go:315\tstarting LiveKit server\t{"version": "1.14.1"}',
  line('2026-01-02T03:01:05.500', 'ana', 'STABLE', 'DEFICIENT'),
  line('2026-01-02T03:01:20.000', 'ben', 'STABLE', 'DEFICIENT'),
  line('2026-01-02T03:01:45.750', 'ana', 'DEFICIENT', 'STABLE'),
].join('\n');
const at = (time: string) => Date.parse(`2026-01-02T${time}Z`);

describe('the state changes in a log', () => {
  test('are read with their time, their participant and both states', () => {
    expect(stateChanges(LOG)).toEqual([
      { t: at('03:01:05.500'), participant: 'ana', from: 'STABLE', to: 'DEFICIENT' },
      { t: at('03:01:20.000'), participant: 'ben', from: 'STABLE', to: 'DEFICIENT' },
      { t: at('03:01:45.750'), participant: 'ana', from: 'DEFICIENT', to: 'STABLE' },
    ]);
  });

  test('tell a LiveKit, which only writes changes, from a server that may not write them at all', () => {
    expect(isLiveKit(LOG)).toBe(true);
    expect(isLiveKit('listening on 7880')).toBe(false);
  });
});

describe('the congestion of one start', () => {
  const changes = stateChanges(LOG);

  test('says when the link was taken for congested, and for how long', () => {
    expect(congestion(changes, 'ana', at('03:01:00.000'), at('03:01:50.000'))).toEqual({
      began: 'STABLE', turnedAfterMs: 5500, deficientMs: 40_250, stayed: false,
    });
  });

  test('knows a start that began congested and one that was still congested at its end', () => {
    expect(congestion(changes, 'ana', at('03:01:25.000'), at('03:01:45.000'))).toEqual({
      began: 'DEFICIENT', turnedAfterMs: null, deficientMs: 20_000, stayed: true,
    });
    expect(congestion(changes, 'ana', at('03:01:00.000'), at('03:01:15.500'))).toEqual({
      began: 'STABLE', turnedAfterMs: 5500, deficientMs: 10_000, stayed: true,
    });
  });

  test('counts a change at the command as the state the start began in', () => {
    expect(congestion(changes, 'ana', at('03:01:05.500'), at('03:01:10.500'))).toEqual({
      began: 'DEFICIENT', turnedAfterMs: null, deficientMs: 5000, stayed: true,
    });
  });

  test('still counts a change at the very end', () => {
    expect(congestion(changes, 'ana', at('03:01:00.000'), at('03:01:05.500'))).toEqual({
      began: 'STABLE', turnedAfterMs: 5500, deficientMs: 0, stayed: true,
    });
    expect(congestion(changes, 'ana', at('03:01:25.000'), at('03:01:45.750'))).toEqual({
      began: 'DEFICIENT', turnedAfterMs: null, deficientMs: 20_750, stayed: false,
    });
  });

  test('takes the state before the first change from that change, and only the own participant', () => {
    expect(congestion(changes, 'ana', at('03:00:50.000'), at('03:01:00.000'))).toEqual({
      began: 'STABLE', turnedAfterMs: null, deficientMs: 0, stayed: false,
    });
  });

  test('is not known, and not nothing, when no line names the participant', () => {
    expect(congestion(stateChanges('listening on 7880\n'), 'ana', 0, 1)).toBeNull();
    expect(congestion(changes, 'cleo', at('03:01:00.000'), at('03:01:30.000'))).toBeNull();
  });

  test('is nothing for a participant without a line when the server would have written a change', () => {
    expect(congestion(changes, 'cleo', at('03:01:00.000'), at('03:01:30.000'), true)).toEqual({
      began: 'STABLE', turnedAfterMs: null, deficientMs: 0, stayed: false,
    });
  });
});
