// What the sharing tests share: grants and links made on the demo door, and opening the dialog.
import { act, screen, waitFor, within } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import type { CreatedShareLinkResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import {
  ALEX_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  switchToUser,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

export const LAUNCH_PLAN_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
export const LAUNCH_PLAN = 'Q4 Product Launch Plan';

/** Posts to one file's grants or share links on the demo door itself, as the owner, before mounting. */
async function postAsOwner(path: string, body: unknown): Promise<unknown> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status >= 300) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function grantViaApi(assetId: string, body: unknown): Promise<void> {
  await postAsOwner(`/v1/workspace/assets/${assetId}/grants`, body);
}

export async function linkViaApi(assetId: string, body: unknown): Promise<void> {
  await postAsOwner(`/v1/workspace/assets/${assetId}/share-links`, body);
}

/** A file takes 20 live links only, so a long list is made of revoked ones. */
export async function revokedLinksViaApi(assetId: string, count: number, body: unknown): Promise<void> {
  const path = `/v1/workspace/assets/${assetId}/share-links`;
  for (let i = 0; i < count; i += 1) {
    const link = (await postAsOwner(path, body)) as CreatedShareLinkResponse;
    const res = await demoRuntime!.fetch(`${path}/${link.id}`, { method: 'DELETE' });
    if (res.status >= 300) throw new Error(`revoke answered ${res.status}`);
  }
}

export function mountAs(
  personaId: string,
  recorded: RecordedRequest[] = [],
  rewrite?: DemoRewrite,
  client?: QueryClient
) {
  const utils = mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher />, client });
  act(() => switchToUser!(personaId));
  return utils;
}

/** Opens the dialog from a list row share button and hands back the dialog element. */
export async function openShareFromRow(title: string): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('button', { name: `Share ${title}` }));
  return screen.findByRole('dialog', { name: new RegExp(`Share.*${title}`) });
}

export async function closeDialog(dialog: HTMLElement): Promise<void> {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => {
    if (dialog.isConnected) throw new Error('the dialog is still open');
  });
}
