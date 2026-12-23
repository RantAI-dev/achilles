// Who is offered the version history, and on which doors. The web's real list of migrated modules
// is used, so of the doors only the server's capability decides.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { createFetchTransport } from '../../../../api/http';
import { MIGRATED_MODULES } from '../../../../api/migratedModules';
import { newFile, type Person } from '../../../../demo/__tests__/fileVersionsHarness';
import {
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
} from './demoDriveHarness';

afterEach(() => {
  resetDemo();
});

/** A file of the signed-in person, open on a door whose server names these capabilities. */
async function openFileOn(capabilities: string[], hybrid: boolean, access: object = {}) {
  const fetch = demoRuntime!.fetch;
  const me: Person = { fetch, transport: createFetchTransport({ fetch, baseUrl: '' }) };
  const file = await newFile(me, { filename: 'notes.txt', text: 'first words', contentType: 'text/plain' });
  const runtime = driveRuntime([], (req, body) => {
    if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${file.id}`) return body;
    const asset = body as { access: object };
    return { ...asset, access: { ...asset.access, ...access } };
  });
  mountDrive(runtime, {
    extra: <PersonaSwitcher />,
    client: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    access: { capabilities, migrated: [...MIGRATED_MODULES], hybrid },
  });
  act(() => openWorkspaceAsset!(file.id));
  await screen.findByRole('button', { name: 'Download' });
}

const button = (name: string) => screen.queryByRole('button', { name });

describe('the version history on an api door', () => {
  for (const [door, hybrid] of [
    ['the server door', false],
    ['a hybrid door', true],
  ] as const) {
    it(`is offered on ${door} whose server has file versions`, async () => {
      await openFileOn(['workspace', 'drive.versions'], hybrid);
      expect(button('Version history') === null).toBe(false);
      expect(button('Upload new version') === null).toBe(false);
    });

    it(`is not offered on ${door} whose server has none`, async () => {
      await openFileOn(['workspace'], hybrid);
      expect(button('Version history') === null).toBe(true);
      expect(button('Upload new version') === null).toBe(true);
    });
  }
});

describe('the version history of a file', () => {
  for (const [who, access, offered] of [
    ['its owner who may not edit it, as in a view-only Space', { role: 'owner', canRename: false }, false],
    ['an editor by a grant', { role: 'editor', canRename: true }, true],
  ] as const) {
    it(`is ${offered ? '' : 'not '}offered to ${who}`, async () => {
      await openFileOn(['workspace', 'drive.versions'], false, access);
      expect(button('Version history') === null).toBe(!offered);
      expect(button('Upload new version') === null).toBe(!offered);
    });
  }
});
