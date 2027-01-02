import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import teamsFixture from '../../../demo/fixtures/teams.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../test/browserHistory';
import { TeamIntake } from '../TeamIntake';
import { readerSetup, renderOnDemo, tick } from '../../workspace/drive/__tests__/workspaceReadersHarness';

const originalMatchMedia = window.matchMedia;
let browser: BrowserHistory | null = null;

/** Below 1024 px, where the list and the request take turns. */
function setNarrow() {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === '(width < 64rem)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

function mountEngineering() {
  const teamId = teamsFixture.find((team) => team.name === 'Engineering')!.id;
  renderOnDemo(readerSetup(), <TeamIntake teamId={teamId} />);
}

// Focus as short text: comparing DOM nodes in a failed expect makes bun hang.
const focused = () => {
  const el = document.activeElement as HTMLElement | null;
  return `${el?.tagName}:${(el?.getAttribute('aria-label') ?? el?.textContent ?? '').slice(0, 40)}`;
};

const row = (title: string) => screen.getAllByRole('button', { name: new RegExp(title) }).find((b) => b.dataset.requestId)!;

afterEach(async () => {
  cleanup();
  browser?.restore();
  browser = null;
  window.matchMedia = originalMatchMedia;
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(15);
});

describe('Team intake on a narrow screen', () => {
  it('moves the focus into a request and back to its row, and Back returns to the list', async () => {
    setNarrow();
    browser = installBrowserHistory('/tasks');
    const user = userEvent.setup();
    mountEngineering();
    await screen.findAllByText('Track webinar conversions');

    await user.click(row('Track webinar conversions'));
    await waitFor(() => expect(focused()).toBe('ARTICLE:Track webinar conversions'));
    await user.click(screen.getByRole('button', { name: 'Back to list' }));
    await waitFor(() => expect(focused()).toMatch(/^BUTTON:.*Track webinar conversions/));

    await user.click(row('Track webinar conversions'));
    await waitFor(() => expect(focused()).toBe('ARTICLE:Track webinar conversions'));
    await browser.back();
    await waitFor(() => expect(focused()).toMatch(/^BUTTON:.*Track webinar conversions/));
    expect(browser.address()).toBe('/tasks');
  }, 15000);
});

describe('Team intake after a move', () => {
  it('hands the focus to the next request or the heading when a request moves to another team', async () => {
    const user = userEvent.setup();
    mountEngineering();
    await screen.findAllByText('Track webinar conversions');
    await user.click(row('Track webinar conversions'));
    await user.click(screen.getByRole('button', { name: 'More decisions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to another team' }));
    await user.click(screen.getByRole('combobox', { name: 'Destination team' }));
    await user.click(await screen.findByRole('option', { name: 'Finance & Ops' }));
    fireEvent.change(screen.getByLabelText('Reason for moving'), { target: { value: 'Finance owns it.' } });
    await user.click(screen.getByRole('button', { name: 'Move to team' }));
    await waitFor(() => expect(screen.queryAllByText('Track webinar conversions').length).toBe(0));
    await waitFor(() => expect(focused() === 'H1:Intake' || focused().startsWith('BUTTON:')).toBe(true));
    expect(focused() === 'BODY:').toBe(false);
  }, 15000);
});
