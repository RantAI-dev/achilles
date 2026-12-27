// When a connection that is there again ends a cut: the cut that it followed, and no later one.
import { describe, expect, it } from 'bun:test';
import type { KeptTracks } from '../keptTracks';
import { createReconnectDecision } from '../reconnectDecision';

function reconnect() {
  let backs = 0;
  const kept = { begin: () => undefined, end: () => undefined, drop: () => undefined } as unknown as KeptTracks;
  const decision = createReconnectDecision({
    kept, mayPublish: () => true, turnDevicesOff: async () => undefined, onBack: () => { backs += 1; }, report: () => undefined,
  });
  return { decision, backs: () => backs };
}

/** Lets the steps run that were put off to the end of the turn. */
const endOfTurn = () => Promise.resolve();

describe('a connection that is there again without the event of a reconnect', () => {
  it('ends the cut that it followed', async () => {
    const { decision, backs } = reconnect();
    decision.begin(true);
    decision.expectBack();
    await endOfTurn();
    expect(backs()).toBe(1);
  });

  it('ends no cut that began after it in the same turn', async () => {
    const { decision, backs } = reconnect();
    decision.begin(true);
    decision.expectBack();
    decision.begin(true);
    await endOfTurn();
    expect(backs()).toBe(0);

    decision.expectBack();
    await endOfTurn();
    expect(backs()).toBe(1);
  });

  it('ends nothing once the reconnect was decided', async () => {
    const { decision, backs } = reconnect();
    decision.begin(true);
    decision.expectBack();
    decision.decide();
    await endOfTurn();
    expect(backs()).toBe(0);
  });
});
