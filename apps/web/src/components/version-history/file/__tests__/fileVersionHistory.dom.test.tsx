import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { restoreFileVersion, setFileVersionPin, listFileVersions } from '../../../../api/clients/fileVersions';
import type { TransportRequest } from '../../../../api/http';
import { newVersion, newFile, ENGINEERING_SPACE } from '../../../../demo/__tests__/fileVersionsHarness';
import {
  click,
  DOWNLOAD,
  failure,
  focused,
  is,
  LIST,
  list,
  message,
  openPanel,
  PIN,
  press,
  RESTORE,
  row,
  rows,
  setViewport,
  threeVersions,
  type World,
} from './fileHarness';

const originalMatchMedia = window.matchMedia;
const realAnchorClick = HTMLAnchorElement.prototype.click;
/** The filenames handed to the browser. A real click would move the page of the next test file. */
let saved: string[] = [];
let targets: string[] = [];
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  setViewport('wide');
  saved = [];
  targets = [];
  HTMLAnchorElement.prototype.click = function recordClick(this: HTMLAnchorElement) {
    saved.push(this.download);
    targets.push(this.target);
  };
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  HTMLAnchorElement.prototype.click = realAnchorClick;
});

const RULE = 'Old versions are deleted after 30 days, or when 100 newer ones exist, unless kept forever.';
const NEWER = 'This file has a newer version now. Check the list, then decide again.';

const versions = async (w: World) => (await listFileVersions(w.alex.transport, w.file.id)).data;
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
const chooseRow = async (number: number) => click(await row(number));
const alert = async (text: string) => {
  const found = await screen.findByText(text);
  expect(found.getAttribute('role')).toBe('alert');
  return found;
};

describe('the list', () => {
  it('shows each version, newest first, with who, when, size and the filename where it changed', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    const all = await rows();
    expect(all.map((item) => item.textContent!.slice(0, 9))).toEqual(['Version 3', 'Version 2', 'Version 1']);
    expect(all[0].textContent).toContain('Current');
    expect(all[0].textContent).toContain('plan-final.pdf');
    expect(all[0].textContent).toContain('Jordan Lee');
    expect(all[0].textContent).toContain('17 B');
    expect(all[0].textContent).toMatch(/\d{2}:\d{2}/);
    expect(all[0].textContent).not.toContain('Deleted after');
    // Version 2 has the same name as the one before it, so its row does not repeat it.
    expect(all[1].textContent).not.toContain('.pdf');
    expect(all[1].textContent).toContain('Deleted after ');
    expect(all[1].textContent).toContain('or sooner when 100 newer versions exist');
    expect(within(await list()).getAllByText('Current').length).toBe(1);
    expect(screen.getByText(RULE)).toBeTruthy();
    expect(screen.getByText('0 of 200 kept forever')).toBeTruthy();
  });

  it('says a restored version and a deleted account', async () => {
    const w = await threeVersions();
    const [, , first] = await versions(w);
    const current = (await versions(w))[0];
    await restoreFileVersion(w.alex.transport, w.file.id, first.id, current.id);
    await openPanel(w.alex, w.file.id, async (req, pass) => {
      if (!is(req, 'GET', LIST)) return pass();
      const page = (await pass()) as { data: { versionNumber: number; createdBy: unknown }[] };
      return { ...page, data: page.data.map((v) => (v.versionNumber === 1 ? { ...v, createdBy: null } : v)) };
    });
    expect((await row(4)).textContent).toContain('Restored from version 1');
    expect((await row(1)).textContent).toContain('Deleted account');
  });

  it('shows older versions on demand and moves focus to the first of them', async () => {
    const w = await threeVersions();
    for (let i = 0; i < 49; i += 1) await newVersion(w.alex, w.file.id, { filename: 'plan-final.pdf', text: `v${i}` });
    const seen = await openPanel(w.alex, w.file.id);
    expect((await rows()).length).toBe(50);
    expect(seen.requests.find((req) => is(req, 'GET', LIST))!.path).toContain('limit=50');
    await press('Show older versions');
    await waitFor(async () => expect((await rows()).length).toBe(52));
    await waitFor(async () => expect(focused() === (await rows())[50]).toBe(true));
  });
});

describe('the preview', () => {
  it('opens on the current version on a wide screen and follows the chosen one', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    const [current, , first] = await versions(w);
    expect((await screen.findByTestId('preview')).dataset.version).toBe(current.id);
    expect(button('Restore this version') === null).toBe(true);
    await chooseRow(1);
    expect(screen.getByTestId('preview').dataset.version).toBe(first.id);
    expect(button('Restore this version') === null).toBe(false);
    expect((await row(1)).getAttribute('aria-current')).toBe('true');
  });

  it('takes the list place on a narrow screen, with focus on its heading and back on the row', async () => {
    setViewport('medium');
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    await list();
    expect(screen.queryByTestId('preview') === null).toBe(true);
    await chooseRow(2);
    await waitFor(() => expect(focused().textContent).toBe('Version 2'));
    await press('Back to list');
    await waitFor(async () => expect(focused() === (await row(2))).toBe(true));
  });

  it('downloads the chosen version', async () => {
    const w = await threeVersions();
    const seen = await openPanel(w.alex, w.file.id);
    await chooseRow(1);
    await press('Download');
    const [, , first] = await versions(w);
    await waitFor(() => expect(saved).toEqual(['plan.pdf']));
    expect(seen.requests.find((req) => is(req, 'GET', DOWNLOAD))!.path).toContain(`/${first.id}/download`);
    expect(screen.queryByRole('alert') === null).toBe(true);
  });

  it('leaves the page where it is when the store would show the version', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id, async (req, pass) => {
      const answer = await pass();
      return is(req, 'GET', DOWNLOAD) ? { ...(answer as object), url: 'https://store.test/plan.pdf' } : answer;
    });
    await chooseRow(1);
    await press('Download');
    await waitFor(() => expect(saved).toEqual(['plan.pdf']));
    expect(targets).toEqual(['_blank']);
  });
});

describe('restore', () => {
  it('asks first, keeps the current version, and shows the new one', async () => {
    const w = await threeVersions();
    const seen = await openPanel(w.alex, w.file.id);
    const [current, , first] = await versions(w);
    await chooseRow(1);
    await press('Restore this version');
    expect(screen.getByText('The current version stays in the history.')).toBeTruthy();
    await waitFor(() => expect(focused().textContent).toBe('Cancel'));
    expect(seen.requests.some((req) => is(req, 'POST', RESTORE))).toBe(false);
    await press('Restore this version');
    await waitFor(() =>
      expect(message().textContent).toBe(
        'Version 1 is restored as version 4. The version it replaced stays in the history.',
      ),
    );
    expect(seen.requests.find((req) => is(req, 'POST', RESTORE))!.body).toEqual({
      expectedCurrentVersionId: current.id,
    });
    expect(seen.requests.find((req) => is(req, 'POST', RESTORE))!.path).toContain(`/${first.id}/restore`);
    await waitFor(() => expect(focused() === message()).toBe(true));
    expect((await rows()).length).toBe(4);
    expect((await row(4)).textContent).toContain('Restored from version 1');
    expect((await row(4)).getAttribute('aria-current')).toBe('true');
    expect((await row(3)).textContent).toContain('Deleted after');
  });

  it('gives focus back to its button on Cancel', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    await chooseRow(1);
    await press('Restore this version');
    await press('Cancel');
    await waitFor(() => expect(focused() === button('Restore this version')).toBe(true));
  });

  it('is refused when somebody else uploaded, and the person decides again', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    await chooseRow(1);
    await press('Restore this version');
    await newVersion(w.jordan, w.file.id, { filename: 'plan-final.pdf', text: 'from Jordan' });
    await press('Restore this version');
    await alert(NEWER);
    await waitFor(async () => expect((await rows()).length).toBe(4));
    await waitFor(() => expect(focused().textContent).toBe(NEWER));
    expect(button('Restore this version') === null).toBe(false);
    expect((await versions(w)).length).toBe(4);
  });

  it('says what it knows when no answer came back', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id, (req, pass) =>
      is(req, 'POST', RESTORE) ? Promise.reject(failure(0)) : pass(),
    );
    await chooseRow(1);
    await press('Restore this version');
    await press('Restore this version');
    await alert('The file has not changed so far. Open the history again and look before you retry.');
  });
});

describe('Cancel while the change is on its way', () => {
  /** Holds the write back until the test lets it go. */
  function held(method: string, ending: RegExp) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const script = async (req: TransportRequest, pass: () => Promise<unknown>) => {
      if (is(req, method, ending)) await gate;
      return pass();
    };
    return { script, release: () => act(async () => release()) };
  }
  const heading = () => screen.getByRole('heading', { level: 3 }).textContent;
  const download = () => screen.getByRole('button', { name: 'Download' });

  for (const [way, cancel] of [
    ['Cancel', () => click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ] as const) {
    it(`only tells what a restore did after ${way}`, async () => {
      const w = await threeVersions();
      const write = held('POST', RESTORE);
      await openPanel(w.alex, w.file.id, write.script);
      await chooseRow(1);
      await press('Restore this version');
      await waitFor(() => expect(focused().textContent).toBe('Cancel'));
      await click(screen.getByRole('button', { name: 'Restore this version' }));
      screen.getByRole('button', { name: 'Cancel' }).focus();
      await cancel();
      download().focus();
      await write.release();
      await waitFor(() => expect(message().textContent).toBe('Version 4 is now the current version.'));
      await waitFor(async () => expect((await rows()).length).toBe(4));
      expect(heading()).toBe('Version 1');
      expect(focused() === download()).toBe(true);
    });
  }

  it('only tells that a version is no longer kept', async () => {
    const w = await threeVersions(40);
    const [, second] = await versions(w);
    await setFileVersionPin(w.alex.transport, w.file.id, second.id, true);
    w.store.nowMs = () => Date.now();
    const write = held('PATCH', PIN);
    await openPanel(w.alex, w.file.id, write.script);
    await chooseRow(2);
    await press('Stop keeping');
    await press('Stop keeping');
    await click(screen.getByRole('button', { name: 'Cancel' }));
    download().focus();
    await write.release();
    await waitFor(() => expect(message().textContent).toBe('Version 2 is no longer kept forever.'));
    expect(heading()).toBe('Version 2');
    expect(focused() === download()).toBe(true);
  });

  it('says a refusal without taking the focus', async () => {
    const w = await threeVersions();
    const write = held('POST', RESTORE);
    await openPanel(w.alex, w.file.id, write.script);
    await chooseRow(1);
    await press('Restore this version');
    await click(screen.getByRole('button', { name: 'Restore this version' }));
    await click(screen.getByRole('button', { name: 'Cancel' }));
    download().focus();
    await newVersion(w.jordan, w.file.id, { filename: 'plan-final.pdf', text: 'from Jordan' });
    await write.release();
    await alert(NEWER);
    expect(heading()).toBe('Version 1');
    expect(focused() === download()).toBe(true);
  });
});

describe('Keep forever', () => {
  it('pins and stops keeping, with the count, and focus stays on the button', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    await chooseRow(2);
    await press('Keep forever');
    await waitFor(() => expect(message().textContent).toBe('Version 2 is kept forever.'));
    expect(screen.getByText('1 of 200 kept forever')).toBeTruthy();
    expect((await row(2)).textContent).toContain('Kept forever');
    expect((await row(2)).textContent).not.toContain('Deleted after');
    await waitFor(() => expect(focused() === button('Stop keeping')).toBe(true));
    // A young version is not about to be deleted, so there is nothing to ask.
    await press('Stop keeping');
    await waitFor(() => expect(message().textContent).toBe('Version 2 is no longer kept forever.'));
    expect(screen.getByText('0 of 200 kept forever')).toBeTruthy();
    await waitFor(() => expect(focused() === button('Keep forever')).toBe(true));
  });

  it('asks before it stops keeping a version the age rule would delete', async () => {
    const w = await threeVersions(40);
    const [, second] = await versions(w);
    await setFileVersionPin(w.alex.transport, w.file.id, second.id, true);
    w.store.nowMs = () => Date.now();
    const seen = await openPanel(w.alex, w.file.id);
    await chooseRow(2);
    await press('Stop keeping');
    expect(screen.getByText(/deleted 24 hours later/)).toBeTruthy();
    expect(seen.requests.some((req) => is(req, 'PATCH', PIN))).toBe(false);
    await press('Cancel');
    await waitFor(() => expect(focused() === button('Stop keeping')).toBe(true));
    await press('Stop keeping');
    await press('Stop keeping');
    await waitFor(() => expect(message().textContent).toBe('Version 2 is no longer kept forever.'));
    expect((await row(2)).textContent).toContain('Deleted after ');
  });

  it('says why it cannot pin when the file holds as many as it may', async () => {
    const w = await threeVersions();
    const seen = await openPanel(w.alex, w.file.id, async (req, pass) =>
      is(req, 'GET', LIST) ? { ...((await pass()) as object), pinnedCount: 200 } : pass(),
    );
    await chooseRow(2);
    const keep = screen.getByRole('button', { name: 'Keep forever' });
    expect(keep.getAttribute('aria-disabled')).toBe('true');
    const why = '200 versions are kept forever already. Stop keeping one to keep this one.';
    expect(document.getElementById(keep.getAttribute('aria-describedby')!)!.textContent).toBe(why);
    await click(keep);
    expect(seen.requests.some((req) => is(req, 'PATCH', PIN))).toBe(false);
  });
});

describe('what can go wrong', () => {
  const stopped = async (text: string) => {
    await alert(text);
    expect(screen.queryByRole('list', { name: 'Versions' }) === null).toBe(true);
    await waitFor(() => expect(focused() === screen.getByRole('button', { name: 'Close' })).toBe(true));
  };

  for (const [status, code, text] of [
    [403, 'permission_denied', 'Only editors can see the version history.'],
    [404, 'not_found', 'This file is not available any more.'],
    [409, 'asset_trashed', 'This file is in Trash. Restore it from Trash to see its versions.'],
  ] as const) {
    it(`ends in plain words when the list answers ${code}`, async () => {
      const w = await threeVersions();
      let broken = false;
      const seen = await openPanel(w.alex, w.file.id, (req, pass) =>
        broken && is(req, 'GET', LIST) ? Promise.reject(failure(status, code)) : pass(),
      );
      await rows();
      broken = true;
      await seen.reread();
      await stopped(text);
      expect(seen.stops.length).toBe(1);
    });
  }

  it('says a version that is gone and keeps focus', async () => {
    const w = await threeVersions();
    const [, , first] = await versions(w);
    let gone = false;
    await openPanel(w.alex, w.file.id, async (req, pass) => {
      if (gone && is(req, 'GET', DOWNLOAD)) throw failure(404);
      const body = await pass();
      if (!gone || !is(req, 'GET', LIST)) return body;
      const page = body as { data: { id: string }[] };
      return { ...page, data: page.data.filter((v) => v.id !== first.id) };
    });
    await chooseRow(1);
    gone = true;
    await press('Mint');
    const text = 'That version is no longer there. This is the current list.';
    await alert(text);
    await waitFor(() => expect(focused().textContent).toBe(text));
    await waitFor(async () => expect((await rows()).length).toBe(2));
    expect(screen.getByText('Choose a version to see it.')).toBeTruthy();
  });

  it('notices on the next read that the chosen version was deleted', async () => {
    const w = await threeVersions();
    const [, , first] = await versions(w);
    let gone = false;
    const seen = await openPanel(w.alex, w.file.id, async (req, pass) => {
      const body = await pass();
      if (!gone || !is(req, 'GET', LIST)) return body;
      const page = body as { data: { id: string }[] };
      return { ...page, data: page.data.filter((v) => v.id !== first.id) };
    });
    await chooseRow(1);
    gone = true;
    await seen.reread();
    await alert('That version is no longer there. This is the current list.');
  });

  it('says there is no connection, and reads again on Try again', async () => {
    const w = await threeVersions();
    let offline = true;
    await openPanel(w.alex, w.file.id, (req, pass) =>
      offline && is(req, 'GET', LIST) ? Promise.reject(failure(0)) : pass(),
    );
    await alert('No connection. The version history could not be loaded.');
    expect(screen.queryByText('Loading versions…') === null).toBe(true);
    offline = false;
    await press('Try again');
    expect((await rows()).length).toBe(3);
  });

  it('says so instead of spinning when a version is chosen with no connection', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id);
    await rows();
    try {
      act(() => onlineManager.setOnline(false));
      await chooseRow(1);
      expect(screen.getByText('No connection. The preview appears when you are back online.')).toBeTruthy();
      expect(screen.queryByTestId('preview') === null).toBe(true);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    expect((await screen.findByTestId('preview')).textContent).toContain('plan.pdf');
  });

  it('says there is no connection when a pin gets no answer', async () => {
    const w = await threeVersions();
    await openPanel(w.alex, w.file.id, (req, pass) =>
      is(req, 'PATCH', PIN) ? Promise.reject(failure(0)) : pass(),
    );
    await chooseRow(2);
    await press('Keep forever');
    const text = 'No connection. This may not have been saved. Check the list before you try again.';
    await alert(text);
    await waitFor(() => expect(focused().textContent).toBe(text));
  });
});

describe('keyboard only', () => {
  it('opens, lists, previews, restores and closes, with focus back on the opener', async () => {
    const w = await threeVersions();
    setViewport('medium');
    const seen = await openPanel(w.alex, w.file.id);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    const opener = screen.getByRole('button', { name: 'Open history' });
    opener.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: 'Version history' });
    const oldest = await row(1);
    for (let i = 0; i < 10 && focused() !== oldest; i += 1) await userEvent.tab();
    expect(focused() === oldest).toBe(true);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(focused().textContent).toBe('Version 1'));
    const tabTo = async (name: string) => {
      for (let i = 0; i < 10 && focused().textContent !== name; i += 1) await userEvent.tab();
      expect(focused().textContent).toBe(name);
    };
    await tabTo('Restore this version');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(focused().textContent).toBe('Cancel'));
    await tabTo('Restore this version');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(focused() === message()).toBe(true));
    expect(seen.requests.some((req) => is(req, 'POST', RESTORE))).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(focused() === opener).toBe(true));
  });
});

describe('the file itself', () => {
  it('with one version offers no restore', async () => {
    const w = await threeVersions();
    const single = await newFile(w.alex, { filename: 'one.pdf', text: 'only' }, ENGINEERING_SPACE);
    await openPanel(w.alex, single.id);
    expect((await rows()).length).toBe(1);
    expect(button('Restore this version') === null).toBe(true);
    expect(button('Keep forever') === null).toBe(false);
  });
});
