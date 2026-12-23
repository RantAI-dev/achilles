// Who is here: rules 11 and 12.
import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import { followSession } from '../../editor/docEditor';
import { openDom } from '../../editor/__tests__/helpers';
import { caretsPart } from '../part';
import { PeopleHere } from '../PeopleHere';
import { leave, person, stateAt, stranger, two, type Person } from './twoPeople';

openDom();

const scrolled: Element[] = [];
const scrollIntoView = Element.prototype.scrollIntoView;

afterEach(() => {
  cleanup();
  leave();
  Element.prototype.scrollIntoView = scrollIntoView;
  scrolled.length = 0;
});

function header(of: Person) {
  const props = {
    assetId: 'asset-1',
    me: { id: 'ada', name: 'Name of ada' },
    session: of.session,
    editor: of.editor(),
    snapshot: of.session.getSnapshot(),
  };
  return render(<PeopleHere {...props} />);
}

const button = () => screen.queryByRole('button', { name: /here$/ });
const open = () => act(async () => void fireEvent.click(button()!));
const rows = () => within(screen.getByRole('list', { name: 'People here' })).getAllByRole('listitem');

/** Another connection says something; the frame reaches the screen. */
async function hears(h: Harness, frame: ReturnType<typeof stranger>) {
  await act(async () => {
    h.room.awareness(frame);
    await h.settle();
  });
}

describe('who is here', () => {
  test('shows nothing while nobody else is', async () => {
    const { h, ada } = await two();
    const view = header(ada);
    expect(view.container.innerHTML).toBe('');
    await hears(h, stranger('c-1', stateAt(ada.editor(), 3)));
    expect(button()!.getAttribute('aria-label')).toBe('1 other person is here');
  });

  test('counts a person once however many tabs, and never oneself', async () => {
    const { h, ada } = await two();
    header(ada);
    const state = stateAt(ada.editor(), 3);
    await hears(h, stranger('mine', state, { userId: 'ada' }));
    expect(button() === null).toBe(true);
    await hears(h, stranger('tab-1', state, { userId: 'eve', displayName: 'Eve Adams' }));
    await hears(h, stranger('tab-2', state, { userId: 'eve', displayName: 'Eve Adams' }));
    expect(button()!.getAttribute('aria-label')).toBe('1 other person is here');
    // All their connections must leave.
    await hears(h, stranger('tab-1', null, { userId: 'eve' }));
    expect(button()!.getAttribute('aria-label')).toBe('1 other person is here');
    await hears(h, stranger('tab-2', null, { userId: 'eve' }));
    expect(button() === null).toBe(true);
  });

  test('shows three faces and the number of the rest', async () => {
    const { h, ada } = await two();
    header(ada);
    const state = stateAt(ada.editor(), 3);
    for (const id of ['Ben Ng', 'Cleo Diaz', 'Dan Okoro']) await hears(h, stranger(id, state, { displayName: id }));
    expect(button()!.textContent).toBe('BNCDDO');
    for (const id of ['Eli Park', 'Fay Sato']) await hears(h, stranger(id, state, { displayName: id }));
    expect(button()!.textContent).toBe('BNCDDO+2');
    expect(button()!.getAttribute('aria-label')).toBe('5 other people are here');
  });

  test('lists each person with the role of the envelope', async () => {
    const { h, ada } = await two();
    header(ada);
    const state = { ...stateAt(ada.editor(), 3), role: 'editor' };
    await hears(h, stranger('a', state, { displayName: 'Ben Ng', role: 'editor' }));
    await hears(h, stranger('b', state, { displayName: 'Cleo Diaz', role: 'commenter' }));
    await hears(h, stranger('c', { note: 'no caret' }, { displayName: 'Dan Okoro', role: 'viewer' }));
    await open();
    expect(rows().map((row) => row.textContent)).toEqual([
      'BNBen Ng Editing',
      'CDCleo Diaz Commenting',
      'DODan Okoro Viewing',
    ]);
    // Only a person with a caret can be gone to.
    expect(rows().map((row) => within(row).queryAllByRole('button').length)).toEqual([1, 1, 0]);
    expect(within(rows()[0]).getByRole('button', { name: 'Ben Ng Editing' }) === null).toBe(false);
  });

  test('follows a new name, also one that only a second tab has heard of', async () => {
    const { h, ada } = await two();
    header(ada);
    const state = stateAt(ada.editor(), 3);
    const says = (connId: string, displayName: string) => hears(h, stranger(connId, state, { userId: 'eve', displayName }));
    await says('tab-1', 'Eve');
    await open();
    await says('tab-1', 'Evelyn');
    expect(rows().map((row) => row.textContent)).toEqual(['EEvelyn Editing']);
    await says('tab-2', 'Eve Adams');
    expect(rows().map((row) => row.textContent)).toEqual(['EAEve Adams Editing']);
  });

  test('goes to the caret of the chosen person', async () => {
    const { h, ada } = await two();
    header(ada);
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    await hears(h, stranger('a', stateAt(ada.editor(), 16), { displayName: 'Ben Ng' }));
    act(() => ada.draw());
    await open();
    await act(async () => void fireEvent.click(within(rows()[0]).getByRole('button')));
    expect(scrolled).toEqual([ada.carets()[0]]);
    await waitFor(() => expect(screen.queryByRole('list', { name: 'People here' }) === null).toBe(true));
  });

  test('goes to the line of a caret that is not drawn yet', async () => {
    const { h, ada } = await two();
    header(ada);
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    await hears(h, stranger('a', stateAt(ada.editor(), 16), { displayName: 'Ben Ng' }));
    expect(ada.carets().length).toBe(0);
    await open();
    await act(async () => void fireEvent.click(within(rows()[0]).getByRole('button')));
    expect(scrolled.map((element) => element.textContent)).toEqual(['Second point']);
  });

  test('announces nobody who joins or leaves', async () => {
    const { h, ada } = await two();
    const view = header(ada);
    await hears(h, stranger('a', stateAt(ada.editor(), 3)));
    expect(button() === null).toBe(false);
    expect(view.container.querySelector('[aria-live], [role="status"], [role="alert"], [role="log"]') === null).toBe(true);
  });

  test('has who the server names to a newcomer, and nobody while the connection is down', async () => {
    const { h, ada, grace, sync } = await two();
    grace.select(3);
    await sync();
    const mira = person(h, 'mira');
    await sync();
    mira.draw();
    header(mira);
    // Ada only reads: she never set a caret, so the server says nothing about her.
    expect(button()!.getAttribute('aria-label')).toBe('1 other person is here');
    mira.tab.holdOpen = true;
    await act(async () => {
      h.room.drop(mira.tab.conn());
      await h.advance(5_000);
    });
    expect(button() === null).toBe(true);
    await act(async () => {
      mira.tab.openSockets();
      await sync();
    });
    expect(button() === null).toBe(false);
    expect(ada.sent()).toEqual([]);
  });
});

describe('the part, as the screen takes it', () => {
  test('fills the header and draws with the frames of the browser', async () => {
    const h = new Harness();
    const session = h.tab('ada').open();
    const context = { assetId: 'asset-1', me: { id: 'ada', name: 'Name of ada' }, session };
    const element = document.body.appendChild(document.createElement('div'));
    const follow = followSession(session, { element, extensions: (doc) => caretsPart.extensions!(context, doc) });
    try {
      await h.settle();
      h.room.awareness(stranger('c-1', stateAt(follow.getEditor()!, 3)));
      await h.settle();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(element.querySelectorAll('[data-doc-caret]').length).toBe(1);
      expect(caretsPart.Header).toBe(PeopleHere);
    } finally {
      follow.destroy();
    }
  });
});
