import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { Providers } from '../../connectedWork/__tests__/harness';
import { DriveFilePickerDialog } from '../DriveFilePickerDialog';
import type { WorkPerson } from '../workPeople';

const PERSON: WorkPerson = { id: 'person-not-an-owner', name: 'Alice Chen', email: 'alice@example.com' };
const SHARE = 'Let people on this work open the file';
const NOTHING_LINKED: ReadonlySet<string> = new Set();

beforeEach(() => {
  resetAllStores();
  demoRuntime?.fetch.reset();
});
afterEach(cleanup);

describe('DriveFilePickerDialog sharing', () => {
  for (const peopleReturn of [false, true]) {
    it(`${peopleReturn ? 'shares again once the people are back' : 'does not share while the people load again after a tick'}`, async () => {
      const user = userEvent.setup();
      const shares: boolean[] = [];
      const tree = (people: readonly WorkPerson[], peopleNote?: string) => (
        <Providers>
          <DriveFilePickerDialog
            open
            onOpenChange={() => {}}
            itemLabel="WRK-1"
            people={people}
            peopleNote={peopleNote}
            currentUserId="someone"
            isGuest={false}
            alreadyLinkedAssetIds={NOTHING_LINKED}
            onAttach={async (_asset, share) => {
              shares.push(share);
              return null;
            }}
          />
        </Providers>
      );
      const view = render(tree([PERSON]));
      for (const radio of await screen.findAllByRole('radio')) {
        await user.click(radio);
        if (screen.queryByRole('checkbox', { name: SHARE })) break;
      }
      const isTicked = () => screen.getByRole('checkbox', { name: SHARE }).getAttribute('aria-checked');
      await user.click(screen.getByRole('checkbox', { name: SHARE }));
      expect(isTicked()).toBe('true');

      view.rerender(tree([], 'Checking who can open this work…'));
      expect(isTicked()).toBe('false');
      if (peopleReturn) {
        view.rerender(tree([PERSON]));
        expect(isTicked()).toBe('true');
      }

      await user.click(screen.getByRole('button', { name: 'Attach file' }));
      await waitFor(() => expect(shares).toEqual([peopleReturn]));
    }, 20000);
  }
});
