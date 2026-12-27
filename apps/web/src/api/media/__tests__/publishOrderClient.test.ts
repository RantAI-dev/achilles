// The order of tracks with the real client, up to its own `publish` call.
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { createPublishingClient, installFakeMediaClasses } from './publishingClient';

let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => removeFakes());

it('holds the second video of the real client, also when a new connection publishes both again', async () => {
  const { participant, announced, publish, serverLists } = await createPublishingClient();
  const camera = publish('camera');
  const screen = publish('screen_share');
  await camera;
  await Bun.sleep(120);
  expect(announced).toEqual(['camera']);
  serverLists('camera');
  await screen;
  expect(announced).toEqual(['camera', 'screen_share']);

  announced.length = 0;
  serverLists();
  const again = participant.republishAllTracks(undefined, false);
  await Bun.sleep(120);
  expect(announced).toEqual(['camera']);
  serverLists('camera');
  await again;
  expect(announced).toEqual(['camera', 'screen_share']);
});
