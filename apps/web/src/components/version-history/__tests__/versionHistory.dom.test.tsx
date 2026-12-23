// The list, the layouts, naming and restoring (plan rules P4 to P8 and P15).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../api/demoRuntime';
import {
  click,
  demoName,
  demoVersions,
  focused,
  held,
  is,
  LAUNCH_ID,
  LIST,
  list,
  mountPanel,
  ONBOARDING_ID,
  press,
  RESTORE,
  row,
  rows,
  setViewport,
  settle,
  STATE,
  VERSION,
} from './panelHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  setViewport('wide');
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  demoRuntime!.fetch.reset();
});

const INTRO = 'Automatic versions disappear with time. Name a version to keep it.';
const QUESTION = 'The text people see now is kept as a version.';
const RESTORED = 'Restored. The text it replaced is kept as a version.';

const restoreButton = () => screen.queryByRole('button', { name: 'Restore this version' });
const status = () => screen.getByTestId('version-message');

async function restoreOldest(): Promise<void> {
  const all = await rows();
  await click(all[all.length - 1]);
  await press('Restore this version');
  await press('Restore this version');
}

describe('the list', () => {
  it('shows named and automatic versions, newest first, with one Current', async () => {
    mountPanel();
    const all = await rows();
    const versions = await demoVersions();
    expect(all.length).toBe(versions.length);
    expect(all[0].textContent).toContain('Automatic');
    expect(all[0].textContent).toContain('Current');
    expect(all[1].textContent).toContain('Dates agreed with Engineering');
    expect(all[1].textContent).toContain('Jordan Lee');
    expect(all[1].textContent).toMatch(/\d{2}:\d{2}/);
    expect(all[1].textContent).not.toContain('Automatic');
    expect(within(await list()).getAllByText('Current').length).toBe(1);
    expect(screen.getByText(INTRO)).toBeTruthy();
  });

  it('asks for 50 at a time and shows older ones on demand, moving focus to the first', async () => {
    for (let i = 1; i <= 55; i += 1) await demoName(`Kept ${i}`);
    const total = (await demoVersions()).length;
    const seen = mountPanel();
    expect((await rows()).length).toBe(50);
    expect(seen.requests.find((req) => is(req, 'GET', LIST))!.path).toContain('limit=50');
    await press('Show older versions');
    await waitFor(async () => expect((await rows()).length).toBe(total));
    await waitFor(async () => expect(focused() === (await rows())[50]).toBe(true));
    expect(screen.queryByRole('button', { name: 'Show older versions' }) === null).toBe(true);
  }, 20000);

  it('says so when there is no version yet', async () => {
    const res = await demoRuntime!.fetch('/v1/workspace/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'doc', title: 'Empty', spaceId: null }),
    });
    const { id } = (await res.json()) as { id: string };
    mountPanel(id);
    expect(
      await screen.findByText('No versions yet. They appear as people edit, and you can name the current one.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Name current version' })).toBeTruthy();
  });

  it('offers Try again when the list does not load', async () => {
    let fail = true;
    mountPanel(LAUNCH_ID, (req, pass) => {
      if (fail && is(req, 'GET', LIST)) return Promise.reject(new TypeError('offline'));
      return pass();
    });
    expect(await screen.findByText('The version history could not be loaded.')).toBeTruthy();
    fail = false;
    await press('Try again');
    expect((await rows()).length).toBeGreaterThan(0);
  });
});

describe('naming', () => {
  it('takes 1 to 120 characters after trimming, and Cancel and Escape return to the button', async () => {
    const seen = mountPanel();
    await list();
    const posts = () => seen.requests.filter((req) => is(req, 'POST', LIST));
    await press('Name current version');
    const field = screen.getByRole('textbox', { name: 'Version name' });
    expect(focused() === field).toBe(true);

    await userEvent.type(field, '   ');
    await press('Save');
    expect(screen.getByRole('alert').textContent).toBe('Name must be between 1 and 120 characters.');
    fireEvent.change(field, { target: { value: 'x'.repeat(121) } });
    await press('Save');
    expect(screen.getByRole('alert').textContent).toBe('Name must be between 1 and 120 characters.');
    expect(posts().length).toBe(0);

    await press('Cancel');
    expect(screen.queryByRole('textbox') === null).toBe(true);
    expect(focused() === screen.getByRole('button', { name: 'Name current version' })).toBe(true);
    await press('Name current version');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox') === null).toBe(true);
    expect(seen.openChanges).toEqual([]);

    await press('Name current version');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: `  ${'x'.repeat(120)}  ` } });
    await press('Save');
    await waitFor(() => expect(screen.queryByRole('textbox') === null).toBe(true));
    expect(posts()[0].body).toEqual({ name: 'x'.repeat(120) });
    await waitFor(async () => expect((await rows())[0].textContent).toContain('x'.repeat(120)));
    expect(focused() === screen.getByRole('button', { name: 'Name current version' })).toBe(true);
  });

  it('names and renames a version from its preview', async () => {
    const seen = mountPanel();
    await click(await row('Dates agreed'));
    await press('Rename version');
    const field = screen.getByRole('textbox', { name: 'Version name' }) as HTMLInputElement;
    expect(field.value).toBe('Dates agreed with Engineering');
    fireEvent.change(field, { target: { value: 'Dates locked' } });
    await press('Save');
    await waitFor(async () => expect((await row('Dates locked')).textContent).toContain('Alex Morgan'));
    expect(focused() === screen.getByRole('button', { name: 'Rename version' })).toBe(true);
    expect(seen.requests.filter((req) => is(req, 'PATCH', VERSION)).length).toBe(1);

    await click((await rows())[2]);
    await press('Name version');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
  });
});

describe('layouts', () => {
  it('wide: the newest is chosen when it opens, and focus stays on the row chosen next', async () => {
    mountPanel();
    const all = await rows();
    await waitFor(() => expect(all[0].getAttribute('aria-current')).toBe('true'));
    expect((await screen.findByTestId('preview')).textContent).toContain('bytes');
    await click(all[3]);
    expect(all[3].getAttribute('aria-current')).toBe('true');
    expect(all[0].getAttribute('aria-current')).toBe(null);
    expect(focused() === all[3]).toBe(true);
    expect(screen.queryByRole('button', { name: 'Back to list' }) === null).toBe(true);
    expect(screen.getByRole('heading', { level: 3, name: 'Reviewed in leadership sync' })).toBeTruthy();
  });

  it('medium: the preview takes the place of the list, and Back to list returns to the row', async () => {
    setViewport('medium');
    mountPanel();
    await rows();
    await settle();
    expect(screen.queryByTestId('preview') === null).toBe(true);
    await click(await row('Dates agreed'));
    expect(screen.queryByRole('list', { name: 'Versions' }) === null).toBe(true);
    const heading = screen.getByRole('heading', { level: 3, name: 'Dates agreed with Engineering' });
    expect(focused() === heading).toBe(true);
    await press('Back to list');
    await waitFor(async () => expect(focused() === (await row('Dates agreed'))).toBe(true));
  });

  it('phone: browser Back goes from the preview to the list, then closes', async () => {
    setViewport('phone');
    const seen = mountPanel();
    await rows();
    await settle(50);
    await click(await row('Dates agreed'));
    await settle(50);
    expect(screen.queryByRole('list', { name: 'Versions' }) === null).toBe(true);

    act(() => window.history.back());
    await settle(50);
    expect(seen.openChanges).toEqual([]);
    expect(focused() === (await row('Dates agreed'))).toBe(true);

    act(() => window.history.back());
    await waitFor(() => expect(seen.openChanges).toEqual([false]));
  });
});

describe('restoring', () => {
  it('is not offered on the current version, asks once, and Cancel returns to the button', async () => {
    const seen = mountPanel();
    await screen.findByTestId('preview');
    expect(restoreButton() === null).toBe(true);
    await click(await row('Dates agreed'));
    await press('Restore this version');
    expect(screen.getByText(QUESTION)).toBeTruthy();
    await press('Cancel');
    expect(screen.queryByText(QUESTION) === null).toBe(true);
    expect(focused() === restoreButton()).toBe(true);
    expect(seen.requests.filter((req) => is(req, 'POST', RESTORE)).length).toBe(0);
  });

  it('sends the list generation, and offers to name an unnamed replaced version', async () => {
    const before = await demoVersions();
    const seen = mountPanel();
    await rows();
    await restoreOldest();
    await waitFor(() => expect(status().textContent).toContain(RESTORED));
    expect(seen.requests.find((req) => is(req, 'POST', RESTORE))!.body).toEqual({ expectedGeneration: 1 });
    expect(focused() === status()).toBe(true);
    expect(status().getAttribute('role')).toBe('status');
    expect(seen.restored[0]).toMatchObject({ generation: 2, previousVersionId: before[0].id });
    const all = await rows();
    expect(all[all.length - 1].textContent).toContain('Current');
    expect(restoreButton() === null).toBe(true);

    await press('Name it');
    await press('Cancel');
    expect(focused() === screen.getByRole('button', { name: 'Name it' })).toBe(true);
    await press('Name it');
    await userEvent.type(screen.getByRole('textbox', { name: 'Version name' }), 'Before the rollback');
    await press('Save');
    await waitFor(() => expect(status().textContent).toContain('Before the rollback'));
    expect(screen.queryByRole('button', { name: 'Name it' }) === null).toBe(true);
    expect(focused() === status()).toBe(true);
    expect((await demoVersions())[0].name).toBe('Before the rollback');
  });

  it('shows the name of a replaced version that has one', async () => {
    mountPanel(ONBOARDING_ID);
    await rows();
    await restoreOldest();
    const named = 'Restored. The text it replaced is kept as "Equipment steps added".';
    await waitFor(() => expect(status().textContent).toBe(named));
    expect(screen.queryByRole('button', { name: 'Name it' }) === null).toBe(true);
  });

  it('offers no name when nothing was kept', async () => {
    mountPanel(LAUNCH_ID, async (req, pass) => {
      const answer = await pass();
      return is(req, 'POST', RESTORE) ? { ...(answer as object), previousVersionId: null } : answer;
    });
    await rows();
    await restoreOldest();
    await waitFor(() => expect(status().textContent).toContain(RESTORED));
    expect(screen.queryByRole('button', { name: 'Name it' }) === null).toBe(true);
  });

  it('can be asked for only once the version is on screen', async () => {
    const answer = held();
    mountPanel(LAUNCH_ID, async (req, pass) => {
      if (is(req, 'GET', STATE)) await answer.gate;
      return pass();
    });
    const all = await rows();
    await click(all[all.length - 1]);
    expect((restoreButton() as HTMLButtonElement).disabled).toBe(true);
    await answer.release();
    await screen.findByTestId('preview');
    expect((restoreButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends one restore and one name for two clicks in a row', async () => {
    const seen = mountPanel();
    const twice = (element: HTMLElement) =>
      act(async () => {
        element.click();
        element.click();
      });
    const all = await rows();
    await click(all[all.length - 1]);
    await press('Restore this version');
    await twice(restoreButton()!);
    await waitFor(() => expect(status().textContent).toBe(RESTORED));
    expect(seen.requests.filter((req) => is(req, 'POST', RESTORE)).length).toBe(1);

    await press('Name it');
    await userEvent.type(screen.getByRole('textbox', { name: 'Version name' }), 'Before the rollback');
    await twice(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(status().textContent).toContain('Before the rollback'));
    expect(seen.requests.filter((req) => is(req, 'PATCH', VERSION)).length).toBe(1);
  });

  it('drops the message at the next action', async () => {
    mountPanel();
    await rows();
    await restoreOldest();
    await waitFor(() => expect(status().textContent).toContain(RESTORED));
    await click((await rows())[1]);
    expect(status().textContent).toBe('');
  });

  it('says nothing when another version was chosen while the server answered', async () => {
    const answer = held();
    const seen = mountPanel(LAUNCH_ID, async (req, pass) => {
      const done = await pass();
      if (is(req, 'POST', RESTORE)) await answer.gate;
      return done;
    });
    await rows();
    await restoreOldest();
    await click(await row('Dates agreed'));
    await answer.release();
    await settle();
    expect(status().textContent).toBe('');
    expect((await row('Dates agreed')).getAttribute('aria-current')).toBe('true');
    expect(seen.restored.length).toBe(1);
  });
});

describe('a window that gets focus again', () => {
  const refocus = async () => {
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();
  };

  it('reads the list again and keeps the form, its text, the choice and the question', async () => {
    const seen = mountPanel();
    await rows();
    await click(await row('Dates agreed'));
    await press('Restore this version');
    await press('Name current version');
    await userEvent.type(screen.getByRole('textbox'), 'Half typed');
    await demoName('Made elsewhere');
    const reads = () => seen.requests.filter((req) => is(req, 'GET', LIST)).length;
    const before = reads();
    const states = seen.requests.filter((req) => is(req, 'GET', STATE)).length;
    await refocus();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await row('Made elsewhere');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Half typed');
    expect((await row('Dates agreed')).getAttribute('aria-current')).toBe('true');
    expect(seen.requests.filter((req) => is(req, 'GET', STATE)).length).toBe(states);

    await press('Cancel');
    await press('Restore this version');
    await refocus();
    expect(screen.getByText(QUESTION)).toBeTruthy();
  });
});
