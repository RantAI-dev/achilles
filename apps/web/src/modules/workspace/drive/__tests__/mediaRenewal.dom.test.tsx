// A video or audio preview whose signed link expires: it renews the link under the same element
// and puts the viewer back where they were.
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../../test/expectAbsent';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
import type { MintFileDownload } from '../useAssetDownload';

afterEach(() => {
  cleanup();
  workspaceQueryClient.clear();
  setSystemTime();
});

type Kind = 'video' | 'audio';

function mediaAsset(id: string, kind: Kind): AssetResponse {
  const filename = kind === 'video' ? `${id}.mp4` : `${id}.mp3`;
  const contentType = kind === 'video' ? 'video/mp4' : 'audio/mpeg';
  return {
    id,
    kind: 'file',
    title: filename,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { role: 'owner', canShare: true, canMove: true, canRename: true, canDuplicate: true },
    currentVersion: { id: `${id}-v1`, versionNumber: 1, filename, contentType, sizeBytes: 100, hasThumbnail: false },
  };
}

/** A minter that numbers its links; the test sets their lifetime, makes one fail or holds one back. */
function linkServer(urlOf = (n: number) => `https://files.test/link-${n}`) {
  const server = {
    lifetimeMs: 300_000,
    failWith: null as Error | null,
    gate: null as Promise<void> | null,
    inline: 0,
    attachment: 0,
    mint: null as unknown as MintFileDownload,
  };
  server.mint = async (disposition) => {
    if (disposition === 'attachment') server.attachment += 1;
    else server.inline += 1;
    const n = server.inline;
    const gate = server.gate;
    server.gate = null;
    if (gate) await gate;
    if (server.failWith) throw server.failWith;
    return {
      url: urlOf(n),
      expiresAt: new Date(Date.now() + server.lifetimeMs).toISOString(),
      filename: 'media',
      contentType: 'video/mp4',
      sizeBytes: 100,
    };
  };
  return server;
}

/** Holds back the next mint until the returned function is called. */
function holdNextMint(server: ReturnType<typeof linkServer>): () => void {
  let release: () => void = () => {};
  server.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => release();
}

const unused: Transport = { request: () => Promise.reject(new Error('unused')) };
const noBytes: FetchLike = () => Promise.reject(new Error('no bytes'));

function view(asset: AssetResponse, mint: MintFileDownload, external = noBytes, shareLinkId: string | null = null) {
  const runtime: RuntimeHandle = {
    router: { auth: unused, forFeature: () => unused, external: () => external },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  return (
    <RuntimeProvider runtime={runtime}>
      <FileView asset={asset} shareLinkId={shareLinkId} linkEnd={null} onBack={() => {}} mint={mint} />
    </RuntimeProvider>
  );
}

/** The hook calls load() in an effect, which may run after the new src is already in the DOM. */
const effectsRan = () => act(async () => {});

/** A player whose load() forgets position, speed and playing, as a browser's does. */
async function player(label: string) {
  const element = (await screen.findByLabelText(label)) as HTMLMediaElement;
  await effectsRan();
  const state = { currentTime: 0, playbackRate: 1, paused: true, plays: 0, loads: [] as (string | null)[] };
  const field = <K extends 'currentTime' | 'playbackRate'>(name: K) => ({
    configurable: true,
    get: () => state[name],
    set: (value: number) => {
      state[name] = value;
    },
  });
  Object.defineProperty(element, 'currentTime', field('currentTime'));
  Object.defineProperty(element, 'playbackRate', field('playbackRate'));
  Object.defineProperty(element, 'paused', { configurable: true, get: () => state.paused });
  element.play = () => {
    state.plays += 1;
    state.paused = false;
    return Promise.resolve();
  };
  element.load = () => {
    state.loads.push(element.getAttribute('src'));
    Object.assign(state, { currentTime: 0, playbackRate: 1, paused: true });
  };
  return { element, state };
}

const srcIs = async (element: HTMLElement, url: string) => {
  await waitFor(() => expect(element.getAttribute('src')).toBe(url));
  await effectsRan();
};
const link = (n: number) => `https://files.test/link-${n}`;

describe.each(['video', 'audio'] as const)('a %s preview whose link expired', (kind) => {
  const name = kind === 'video' ? 'clip.mp4' : 'clip.mp3';

  it.each([false, true])('goes on at the same second and speed after an error (paused: %p)', async (paused) => {
    const server = linkServer();
    render(view(mediaAsset('clip', kind), server.mint));
    const { element, state } = await player(name);
    fireEvent.loadedMetadata(element);
    Object.assign(state, { currentTime: 42, playbackRate: 1.5, paused });

    fireEvent.error(element);
    await srcIs(element, link(2));
    await waitFor(() => expect(state.loads).toContain(link(2)));
    expect(state.currentTime).toBe(0);
    fireEvent.loadedMetadata(element);

    expect(state.currentTime).toBe(42);
    expect(state.playbackRate).toBe(1.5);
    expect(state.paused).toBe(paused);
    expect(state.plays).toBe(paused ? 0 : 1);
  });

  it('keeps the same element through a renewal', async () => {
    const server = linkServer();
    render(view(mediaAsset('clip', kind), server.mint));
    const { element } = await player(name);
    fireEvent.loadedMetadata(element);

    const release = holdNextMint(server);
    fireEvent.error(element);
    await waitFor(() => expect(server.inline).toBe(2));
    expect(screen.getByLabelText(name) === element).toBe(true);
    await act(async () => release());
    await srcIs(element, link(2));
    expect(screen.getByLabelText(name) === element).toBe(true);
  });

  it('renews on a seek past the expiry, before any error, and ends at the second sought', async () => {
    const server = linkServer();
    server.lifetimeMs = 10_000;
    render(view(mediaAsset('clip', kind), server.mint));
    const { element, state } = await player(name);
    fireEvent.loadedMetadata(element);

    server.lifetimeMs = 300_000;
    const release = holdNextMint(server);
    state.currentTime = 90;
    fireEvent.seeking(element);
    await waitFor(() => expect(server.inline).toBe(2));
    // A second seek while the link is on its way wins over the first.
    state.currentTime = 95;
    fireEvent.seeking(element);
    await act(async () => release());
    await srcIs(element, link(2));
    fireEvent.loadedMetadata(element);
    expect(state.currentTime).toBe(95);
    expect(server.inline).toBe(2);
  });
});

describe('what the viewer does while a link is on its way', () => {
  /** Playing at 42 s when the link fails, with the new link held back and the element in error. */
  async function failed() {
    const server = linkServer();
    render(view(mediaAsset('clip', 'video'), server.mint));
    const { element, state } = await player('clip.mp4');
    fireEvent.loadedMetadata(element);
    Object.assign(state, { currentTime: 42, paused: false });
    const release = holdNextMint(server);
    Object.defineProperty(element, 'error', { configurable: true, value: { code: 2 } });
    fireEvent.error(element);
    await waitFor(() => expect(server.inline).toBe(2));
    const arrive = async () => {
      await act(async () => release());
      await srcIs(element, link(2));
      Object.defineProperty(element, 'error', { configurable: true, value: null });
    };
    return { element, state, arrive };
  }

  it('keeps a pause and a new speed, also on an element in error', async () => {
    const { element, state, arrive } = await failed();
    Object.assign(state, { paused: true, playbackRate: 2 });
    await arrive();
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 42, paused: true, playbackRate: 2, plays: 0 });
  });

  it('goes to the second sought on an element in error', async () => {
    const { element, state, arrive } = await failed();
    state.currentTime = 95;
    fireEvent.seeking(element);
    state.currentTime = 0;
    await arrive();
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 95, paused: false });
  });

  it('goes to the second sought between the new link and its metadata', async () => {
    const { element, state, arrive } = await failed();
    await arrive();
    state.currentTime = 95;
    Object.defineProperty(element, 'seeking', { configurable: true, value: true });
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 95, paused: false });
  });
});

describe('a browser that pauses the player when its link fails, as Chrome does', () => {
  /** Chrome sets `paused` during or just after the error event; the pause event always follows. */
  async function playingThenFailed(server: ReturnType<typeof linkServer>) {
    render(view(mediaAsset('clip', 'video'), server.mint));
    const { element, state } = await player('clip.mp4');
    fireEvent.loadedMetadata(element);
    Object.assign(state, { currentTime: 42, paused: false });
    fireEvent.play(element);
    return {
      element,
      state,
      fail: (isPausedInTheErrorEvent = false) => {
        state.paused = isPausedInTheErrorEvent;
        fireEvent.error(element);
        state.paused = true;
        fireEvent.pause(element);
      },
    };
  }

  it.each([false, true])('plays on after the renewal (paused in the error event: %p)', async (isPaused) => {
    const { element, state, fail } = await playingThenFailed(linkServer());
    fail(isPaused);
    await srcIs(element, link(2));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 42, paused: false, plays: 1 });
  });

  it('plays on when a busy page gets the pause event a second late', async () => {
    const server = linkServer();
    const { element, state } = await playingThenFailed(server);
    const release = holdNextMint(server);
    fireEvent.error(element);
    state.paused = true;
    await act(() => Bun.sleep(150));
    setSystemTime(Date.now() + 1_000);
    fireEvent.pause(element);
    await act(async () => release());
    await srcIs(element, link(2));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 42, paused: false, plays: 1 });
  });

  it('plays on after Try again', async () => {
    const server = linkServer();
    const { element, state, fail } = await playingThenFailed(server);
    server.failWith = new Error('offline');
    fail();
    const again = await screen.findByRole('button', { name: 'Try again' });
    server.failWith = null;
    await userEvent.click(again);
    await srcIs(element, link(3));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 42, paused: false, plays: 1 });
  });

  it('stays paused when the viewer pauses while the link is on its way, in a browser that did not', async () => {
    const server = linkServer();
    const { element, state } = await playingThenFailed(server);
    const release = holdNextMint(server);
    fireEvent.error(element);
    await act(() => Bun.sleep(150));
    state.paused = true;
    fireEvent.pause(element);
    await act(async () => release());
    await srcIs(element, link(2));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ currentTime: 42, paused: true, plays: 0 });
  });

  it('does not renew again for an error of the old link that comes after the new one', async () => {
    const server = linkServer();
    const { element, fail } = await playingThenFailed(server);
    const load = element.load;
    element.load = () => {
      fireEvent.error(element);
      load();
    };
    fail();
    await srcIs(element, link(2));
    expect(server.inline).toBe(2);
  });

  it('stays paused when the viewer paused before the failure or after playing on', async () => {
    const server = linkServer();
    const { element, state, fail } = await playingThenFailed(server);
    state.paused = true;
    fireEvent.pause(element);
    fail(true);
    await srcIs(element, link(2));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ paused: true, plays: 0 });

    const release = holdNextMint(server);
    state.paused = false;
    fireEvent.play(element);
    fail();
    state.paused = false;
    fireEvent.play(element);
    state.paused = true;
    fireEvent.pause(element);
    await act(async () => release());
    await srcIs(element, link(3));
    fireEvent.loadedMetadata(element);
    expect(state).toMatchObject({ paused: true, plays: 0 });
  });
});

describe('renewals in a row', () => {
  it('start again at zero once a fresh link has played', async () => {
    const server = linkServer();
    render(view(mediaAsset('clip', 'video'), server.mint));
    const { element } = await player('clip.mp4');
    fireEvent.loadedMetadata(element);

    for (let n = 2; n <= 6; n += 1) {
      fireEvent.error(element);
      await srcIs(element, link(n));
      fireEvent.loadedMetadata(element);
      fireEvent.playing(element);
    }
    expect(server.inline).toBe(6);
    expectAbsent(screen.queryByRole('alert'));
  });

  it.each([
    ['video', 'clip.mp4', 'This video could not be loaded here. Download it to watch it.'],
    ['audio', 'clip.mp3', 'This audio could not be loaded here. Download it to listen to it.'],
  ] as const)('end a %s that never loaded, on its second failure, in the download-only card', async (kind, name, text) => {
    const server = linkServer();
    render(view(mediaAsset('clip', kind), server.mint));
    const { element } = await player(name);

    fireEvent.error(element);
    await srcIs(element, link(2));
    fireEvent.error(element);

    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download file' })).toBeTruthy();
    expectAbsent(screen.queryByLabelText(name));
    expectAbsent(screen.queryByRole('button', { name: 'Try again' }));
    expect(server.inline).toBe(2);
  });
});

describe('a player that played and cannot be renewed', () => {
  const stopped = {
    video: 'The video stopped loading. Try again to go on where you were.',
    audio: 'The audio stopped loading. Try again to go on where you were.',
  };

  it.each(['video', 'audio'] as const)('keeps the %s player, announces why, and Try again goes on', async (kind) => {
    const name = kind === 'video' ? 'clip.mp4' : 'clip.mp3';
    const server = linkServer();
    render(view(mediaAsset('clip', kind), server.mint));
    const { element, state } = await player(name);
    fireEvent.loadedMetadata(element);
    state.currentTime = 42;

    server.failWith = new Error('offline');
    fireEvent.error(element);

    expect((await screen.findByRole('alert')).textContent).toBe(stopped[kind]);
    expect(screen.getByLabelText(name) === element).toBe(true);
    expect(element.getAttribute('src')).toBe(link(1));

    server.failWith = null;
    const user = userEvent.setup();
    const tryAgain = screen.getByRole('button', { name: 'Try again' });
    for (let i = 0; i < 10 && document.activeElement !== tryAgain; i += 1) await user.tab();
    expect(document.activeElement === tryAgain).toBe(true);
    await user.tab();
    const download = screen.getByRole('button', { name: 'Download file' });
    expect(document.activeElement === download).toBe(true);
    expect(download.textContent).toBe('Download');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.attachment).toBe(1));

    await user.tab({ shift: true });
    await user.keyboard('{Enter}');
    expect(document.activeElement === element).toBe(true);
    await srcIs(element, link(3));
    fireEvent.loadedMetadata(element);
    expect(state.currentTime).toBe(42);
    expectAbsent(screen.queryByRole('alert'));
  });

  it('keeps the place through two renewals that never load, until Try again', async () => {
    const server = linkServer();
    render(view(mediaAsset('clip', 'video'), server.mint));
    const { element, state } = await player('clip.mp4');
    fireEvent.loadedMetadata(element);
    Object.assign(state, { currentTime: 42, playbackRate: 2 });

    fireEvent.error(element);
    await srcIs(element, link(2));
    fireEvent.error(element);
    await srcIs(element, link(3));
    fireEvent.error(element);
    expect((await screen.findByRole('alert')).textContent).toBe(stopped.video);
    expect(server.inline).toBe(3);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await srcIs(element, link(4));
    fireEvent.loadedMetadata(element);
    expect(state.currentTime).toBe(42);
    expect(state.playbackRate).toBe(2);
  });

  it.each(['share_link_expired', 'share_link_revoked'])('reports a link that ended (%s) instead', async (code) => {
    const server = linkServer();
    render(view(mediaAsset('clip', 'video'), server.mint, noBytes, 'link-1'));
    const { element } = await player('clip.mp4');
    fireEvent.loadedMetadata(element);

    server.failWith = new ApiError({ status: 404, code, message: 'ended' });
    fireEvent.error(element);

    // The file view's link-end line replaces the player.
    await waitFor(() => expectAbsent(screen.queryByLabelText('clip.mp4')));
    expect(screen.getByRole('alert').textContent).not.toBe(stopped.video);
    expectAbsent(screen.queryByRole('button', { name: 'Try again' }));
  });
});

describe('the cached link', () => {
  it('that lives 30 seconds is not reused 40 seconds later', async () => {
    const server = linkServer();
    server.lifetimeMs = 30_000;
    const first = render(view(mediaAsset('clip', 'video'), server.mint));
    await player('clip.mp4');
    first.unmount();

    setSystemTime(new Date(Date.now() + 40_000));
    render(view(mediaAsset('clip', 'video'), server.mint));
    const { element } = await player('clip.mp4');
    await srcIs(element, link(2));
    expect(server.inline).toBe(2);
  });

  it('is replaced by a renewal, so a reopened view starts on the new one', async () => {
    const server = linkServer();
    const first = render(view(mediaAsset('clip', 'video'), server.mint));
    const { element } = await player('clip.mp4');
    fireEvent.error(element);
    await srcIs(element, link(2));
    first.unmount();

    render(view(mediaAsset('clip', 'video'), server.mint));
    await srcIs((await player('clip.mp4')).element, link(2));
    expect(server.inline).toBe(2);
  });
});

describe('another file opened while a renewal is in flight', () => {
  it('never gets the first file’s link or position', async () => {
    const server = linkServer();
    const { rerender } = render(view(mediaAsset('clip', 'video'), server.mint));
    const first = await player('clip.mp4');
    fireEvent.loadedMetadata(first.element);
    first.state.currentTime = 42;

    const release = holdNextMint(server);
    fireEvent.error(first.element);
    await waitFor(() => expect(server.inline).toBe(2));

    rerender(view(mediaAsset('other', 'video'), server.mint));
    const second = await player('other.mp4');
    await srcIs(second.element, link(3));
    await act(async () => release());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(second.element.getAttribute('src')).toBe(link(3));
    fireEvent.loadedMetadata(second.element);
    expect(second.state.currentTime).toBe(0);
  });
});

describe('a demo player, which holds blob: URLs', () => {
  function stubObjectUrls() {
    const realCreate = URL.createObjectURL;
    const realRevoke = URL.revokeObjectURL;
    const urls = {
      created: [] as string[],
      revoked: [] as string[],
      restore: () => {
        URL.createObjectURL = realCreate;
        URL.revokeObjectURL = realRevoke;
      },
    };
    URL.createObjectURL = () => {
      urls.created.push(`blob:held-${urls.created.length + 1}`);
      return urls.created[urls.created.length - 1]!;
    };
    URL.revokeObjectURL = (url: string) => {
      urls.revoked.push(url);
    };
    return urls;
  }
  const demoServer = () => linkServer((n) => `https://blobs.demo.invalid/demo-downloads/link-${n}`);
  const bytes: FetchLike = () => Promise.resolve(new Response('media bytes'));

  it('releases the old one only after the new one is in the element, and all of them on unmount', async () => {
    const urls = stubObjectUrls();
    try {
      const { unmount } = render(view(mediaAsset('clip', 'video'), demoServer().mint, bytes));
      const { element, state } = await player('clip.mp4');
      await srcIs(element, 'blob:held-1');
      const revokedAtLoad: number[] = [];
      const load = element.load;
      element.load = () => {
        revokedAtLoad.push(urls.revoked.length);
        load.call(element);
      };

      fireEvent.error(element);
      await waitFor(() => expect(urls.revoked).toEqual(['blob:held-1']));
      expect(state.loads).toEqual(['blob:held-2']);
      expect(revokedAtLoad).toEqual([0]);

      unmount();
      expect(urls.revoked).toEqual(['blob:held-1', 'blob:held-2']);
    } finally {
      urls.restore();
    }
  });

  it('releases the URL of a renewal that finishes after unmount', async () => {
    const urls = stubObjectUrls();
    try {
      const server = demoServer();
      const { unmount } = render(view(mediaAsset('clip', 'video'), server.mint, bytes));
      const { element } = await player('clip.mp4');
      const release = holdNextMint(server);
      fireEvent.error(element);
      await waitFor(() => expect(server.inline).toBe(2));
      unmount();
      await act(async () => release());
      await waitFor(() => expect(urls.revoked.toSorted()).toEqual(['blob:held-1', 'blob:held-2']));
    } finally {
      urls.restore();
    }
  });
});
