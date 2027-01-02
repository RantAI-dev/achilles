// "Download as Word" in a Doc's menu: a document is a closed kind, so the entry is nowhere.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { resetAllStores } from '../../../../store/resetRegistry';
import { driveRuntime, mountDrive, resetDemo } from '../../drive/__tests__/demoDriveHarness';

const ENTRY = /Download as Word \(\.docx\)/;
const DOC = 'Q4 Product Launch Plan';
const SERVER = { capabilities: ['workspace', 'docs.export'], migrated: ['workspace'] };

afterEach(() => {
  resetAllStores();
  toast.dismiss();
  cleanup();
  resetDemo();
});

async function menuOf(title: string) {
  const row = (await screen.findByText(title)).closest('tr, .group') as HTMLElement;
  const trigger = within(row).getByRole('button', { name: 'More actions' });
  await userEvent.click(trigger);
  await screen.findByRole('menuitem', { name: 'Open' });
  return trigger;
}

const entry = () => screen.queryByRole('menuitem', { name: ENTRY });

describe('Download as Word', () => {
  it('offers no Word entry for a document, on a server or the demo door', async () => {
    mountDrive(driveRuntime([]), { access: SERVER });
    await menuOf(DOC);
    expect(entry() === null).toBe(true);
    cleanup();

    mountDrive(driveRuntime([]));
    await menuOf(DOC);
    expect(entry() === null).toBe(true);
  });

  it('a server without the capability has no entry, in a hybrid build too', async () => {
    for (const hybrid of [false, true]) {
      mountDrive(driveRuntime([]), { access: { capabilities: ['workspace'], migrated: ['workspace'], hybrid } });
      await menuOf(DOC);
      expect(entry() === null).toBe(true);
      cleanup();
    }
  });

  it('is not offered for a sheet either', async () => {
    const demo = driveRuntime([], (req, body) => {
      if (req.method !== 'GET' || !req.path.startsWith('/v1/workspace/assets')) return body;
      const page = body as { data?: { title: string; kind: string }[] };
      if (!page.data) return body;
      return { ...page, data: page.data.map((a) => (a.title === DOC ? { ...a, kind: 'sheet' } : a)) };
    });
    mountDrive(demo, { access: SERVER });
    await menuOf(DOC);

    expect(entry() === null).toBe(true);
  });
});
