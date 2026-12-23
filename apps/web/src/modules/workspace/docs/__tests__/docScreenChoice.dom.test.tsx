// Who gets the new document screen: only a browser that chose it, for a document the normal read
// gives, on a door that has the shared document.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { setOpenedShareLink } from '../../shareLinkOpened';
import {
  ALEX_ID,
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  type DemoRewrite,
} from '../../drive/__tests__/demoDriveHarness';
import { CHOICE_KEY, isDocEditorOn, useShowsDocScreen } from '../liveEditor';

const LAUNCH_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const DETAIL = `/v1/workspace/assets/${LAUNCH_ID}`;
const SERVER_DOOR = ['workspace', 'docs.versions'];
const PROTOTYPE = /This editor is a prototype/;

afterEach(() => resetDemo());

const choose = () => localStorage.setItem(CHOICE_KEY, 'on');
const options = () => screen.queryByRole('button', { name: 'Editor options' });
const oldScreen = () => screen.queryByRole('button', { name: 'AI Writing Assist' });
const card = () => screen.queryByText("This file can't be opened here yet.");

function open(mount: Parameters<typeof mountDrive>[1] = {}, rewrite?: DemoRewrite) {
  mountDrive(driveRuntime([], rewrite), { extra: <PersonaSwitcher />, ...mount });
  act(() => openWorkspaceAsset!(LAUNCH_ID));
}

describe('the choice of the document screen', () => {
  it('is off until a browser chooses it', async () => {
    open();
    await screen.findByRole('button', { name: 'AI Writing Assist' });
    expect(options() === null).toBe(true);
    expect(isDocEditorOn()).toBe(false);
  }, 20000);

  it('takes the parameter out of the address and keeps the others', () => {
    const Probe = () => {
      useShowsDocScreen(undefined, null);
      return null;
    };
    window.history.replaceState(null, '', '/workspace?doc-editor=on&q=plan#top');
    render(<Probe />);
    expect(isDocEditorOn()).toBe(true);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/workspace?q=plan#top');
  });

  it('turns it off again from the address', () => {
    const Probe = () => {
      useShowsDocScreen(undefined, null);
      return null;
    };
    choose();
    window.history.replaceState(null, '', '/workspace?doc-editor=off');
    render(<Probe />);
    expect(isDocEditorOn()).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('is off when the storage throws', () => {
    choose();
    const kept = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('blocked');
      },
    });
    try {
      expect(isDocEditorOn()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', kept);
    }
  });

  it('shows the new screen, and the menu goes back to the old one at once', async () => {
    choose();
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Editor options' }));
    expect(oldScreen() === null).toBe(true);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Use the old screen' }));
    await screen.findByRole('button', { name: 'AI Writing Assist' });
    expect(options() === null).toBe(true);
    expect(isDocEditorOn()).toBe(false);
  }, 20000);

  it('leaves the card on the server door until chosen', async () => {
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR } });
    await screen.findByText("This file can't be opened here yet.");
    expect(options() === null).toBe(true);
  }, 20000);

  it('takes the place of the card on the server door when chosen', async () => {
    choose();
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR } });
    await screen.findByRole('button', { name: 'Editor options' });
    expect(card() === null).toBe(true);
  }, 20000);

  it('has no prototype note above it', async () => {
    choose();
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR, hybrid: true } });
    await screen.findByRole('button', { name: 'Editor options' });
    expect(screen.queryByText(PROTOTYPE) === null).toBe(true);
  }, 20000);

  it('is not for a door without the shared document', async () => {
    choose();
    open({ access: { capabilities: ['workspace'], migrated: ['workspace'] } });
    await screen.findByText("This file can't be opened here yet.");
    expect(options() === null).toBe(true);
  }, 20000);

  it('is not for a person who has the file by a share link alone', async () => {
    choose();
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'GET' && req.path === DETAIL) {
        throw new ApiError({ status: 403, code: 'permission_denied', message: 'm' });
      }
      return body;
    };
    const res = await (await import('../../../../api/demoRuntime')).demoRuntime!.fetch(DETAIL);
    const asset = (await res.json()) as AssetResponse;
    open({}, rewrite);
    act(() =>
      setOpenedShareLink({ linkId: 'l1', assetId: LAUNCH_ID, asset, linkRole: 'editor', expiresAt: null, epoch: 0, userId: ALEX_ID }),
    );
    await screen.findByRole('button', { name: 'AI Writing Assist' });
    await waitFor(() => expect(options() === null).toBe(true));
  }, 20000);
});
