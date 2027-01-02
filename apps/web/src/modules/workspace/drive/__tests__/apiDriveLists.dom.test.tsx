// The Drive lists on the API hooks: each section names its server view, search and sort ride
// the query (and reach the transport), paging is explicit, and the empty states are honest.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAchilles } from '../../../../store/AchillesContext';
import {
  createBulkFiles,
  driveRuntime,
  mountDrive,
  resetDemo,
  waitForRequest,
  ENGINEERING_SPACE_ID,
  type RecordedRequest,
} from './demoDriveHarness';

afterEach(() => {
  cleanup();
  resetDemo();
});

/** The body rows of the list table. */
async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

/** A probe that selects a Space the server does not list, as a removed Space would leave behind. */
function MissingSpaceProbe() {
  const { setSelectedSpaceId } = useAchilles();
  return (
    <button
      type="button"
      onClick={() => setSelectedSpaceId('00000000-0000-4000-8000-000000000099')}
    >
      Select missing space
    </button>
  );
}

describe('Drive lists on the API hooks', () => {
  it('each section renders its server view: Recent, My Drive, Starred, and a Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));

    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Recent');
    expect((await listRows()).length).toBe(14);

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'My Drive' })).toBeTruthy();
    const mine = await listRows();
    await waitFor(() => expect(mine.length).toBe(1));
    expect(mine[0].textContent).toContain('Personal Q1 Leadership Scratchpad');
    await waitForRequest(recorded, (r) => r.path.includes('view=my_drive'));

    await userEvent.click(screen.getByRole('button', { name: 'Starred' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Starred' })).toBeTruthy();
    await waitFor(async () => {
      expect((await listRows()).length).toBe(6);
    });
    const starred = await listRows();
    const starredText = starred.map((r) => r.textContent ?? '').join('\n');
    expect(starredText).toContain('Product Roadmap');
    expect(starredText).toContain('Q4 Marketing Budget');
    await waitForRequest(recorded, (r) => r.path.includes('view=starred'));

    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();
    const space = await listRows();
    await waitFor(() => expect(space.length).toBe(5));
    await waitForRequest(
      recorded,
      (r) => r.path.includes('view=space') && r.path.includes(ENGINEERING_SPACE_ID)
    );
  });

  it('Shared with Me asks the server for its view and shows the empty section', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'Shared with Me' }));
    // The demo door answers this view empty today; the request itself is the contract here.
    expect(await screen.findByText('No files here yet.')).toBeTruthy();
    await waitForRequest(recorded, (r) => r.path.includes('view=shared_with_me'));
  });

  it('the debounced search reaches the transport as q, trimmed by the box being the query', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    const box = screen.getByRole('textbox', { name: 'Search files...' });
    fireEvent.change(box, { target: { value: 'hand' } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    fireEvent.change(box, { target: { value: ' handbook ' } });
    await waitForRequest(recorded, (r) => r.method === 'GET' && /[?&]q=handbook(&|$)/.test(r.path));
    expect(recorded.filter((r) => /[?&]q=hand(&|$)/.test(r.path))).toEqual([]);
    expect(await screen.findByText('Employee handbook')).toBeTruthy();
  });

  it('the kind filter reaches the transport, including Files', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { level: 1, name: 'My Drive' });
    await screen.findByText('Personal Q1 Leadership Scratchpad');
    await userEvent.click(screen.getByRole('combobox', { name: 'Filter by file type' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Files' }));
    await waitForRequest(recorded, (r) => r.path.includes('kind=file'));
    expect(await screen.findByText('No files match your filters.')).toBeTruthy();
  });

  it('sort keys and directions reach the transport, from the headers and the Sort by select', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { level: 1, name: 'My Drive' });
    await screen.findByText('Personal Q1 Leadership Scratchpad');

    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    await waitForRequest(recorded, (r) => r.path.includes('sort=title'));
    await waitFor(() =>
      expect(
        screen.getByRole('columnheader', { name: 'Name' }).getAttribute('aria-sort')
      ).toBe('ascending')
    );

    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    await waitForRequest(recorded, (r) => r.path.includes('sort=-title'));
    await waitFor(() =>
      expect(
        screen.getByRole('columnheader', { name: 'Name' }).getAttribute('aria-sort')
      ).toBe('descending')
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Sort by' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Owner' }));
    await waitForRequest(recorded, (r) => r.path.includes('sort=owner'));
    for (const [option, sent] of [['Type', 'sort=kind'], ['Space', 'sort=space'], ['Last modified', 'sort=-updatedAt']]) {
      recorded.length = 0;
      await userEvent.click(screen.getByRole('combobox', { name: 'Sort by' }));
      await userEvent.click(await screen.findByRole('option', { name: option }));
      // Back on the default the rows are cached, so the header shows the order instead of a request.
      if (option === 'Last modified') break;
      await waitForRequest(recorded, (r) => r.path.includes(sent));
    }
    const modified = () => screen.getByRole('columnheader', { name: 'Modified' }).getAttribute('aria-sort');
    await waitFor(() => expect(modified()).toBe('descending'));
    await userEvent.click(screen.getByRole('button', { name: 'Modified' }));
    await waitForRequest(recorded, (r) => r.path.includes('sort=updatedAt'));
    expect(modified()).toBe('ascending');
  });

  it('a sort by Space falls back to newest first inside a Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByText('Personal Q1 Leadership Scratchpad');
    await userEvent.click(screen.getByRole('combobox', { name: 'Sort by' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Space' }));
    await waitForRequest(recorded, (r) => r.path.includes('sort=space'));
    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    await screen.findByRole('heading', { level: 1, name: 'Engineering' });
    await listRows();
    expect(recorded.filter((r) => r.path.includes('view=space') && r.path.includes('sort=space'))).toEqual([]);
    expect(screen.getByRole('columnheader', { name: 'Modified' }).getAttribute('aria-sort')).toBe('descending');
  });

  it('Recent offers no sort: no Sort by select and plain headers', async () => {
    mountDrive(driveRuntime([]));
    await listRows();
    expectAbsent(screen.queryByRole('combobox', { name: 'Sort by' }));
    expectAbsent(screen.queryByRole('button', { name: 'Name' }));
    expect(screen.getByRole('columnheader', { name: 'Name' }).getAttribute('aria-sort')).toBeNull();
  });

  it('inside a Space the Sort by select leaves Space out', async () => {
    mountDrive(driveRuntime([]));
    await listRows();
    await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
    await screen.findByRole('heading', { level: 1, name: 'Engineering' });
    await listRows();
    await userEvent.click(screen.getByRole('combobox', { name: 'Sort by' }));
    expect(await screen.findByRole('option', { name: 'Name' })).toBeTruthy();
    expectAbsent(screen.queryByRole('option', { name: 'Space' }));
  });

  it('Show more loads the next page, and the badge counts loaded rows with a plus while more exist', async () => {
    // The fixtures hold fewer than one page, so bulk-create past it on the demo door itself.
    await createBulkFiles(51);
    mountDrive(driveRuntime([]));
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    const firstPage = await listRows();
    await waitFor(() => expect(firstPage.length).toBe(50));
    // NumberFlow animates the count digit by digit, so its text is not readable as `50`;
    // the `+` beside it is the readable half of the badge, and the rows prove the count.
    const badgeText = () =>
      screen.getByRole('heading', { level: 1 }).parentElement?.textContent ?? '';
    expect(badgeText()).toContain('+');

    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(async () => {
      expect((await listRows()).length).toBe(52);
    });
    await waitFor(() => expect(badgeText()).not.toContain('+'));
    expectAbsent(screen.queryByRole('button', { name: 'Show more' }));
  }, 30000);

  it('a selected Space that is not in the list says so, with a way back to My Drive', async () => {
    mountDrive(driveRuntime([]), { extra: <MissingSpaceProbe /> });
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'Select missing space' }));
    expect(await screen.findByText('This Space is not available')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Space');
    await userEvent.click(screen.getByRole('button', { name: 'Go to My Drive' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'My Drive' })).toBeTruthy();
    expect(await screen.findByText('Personal Q1 Leadership Scratchpad')).toBeTruthy();
  });
});
