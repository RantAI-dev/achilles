// Work that does not reach the server comes back as lines of cells, whoever opened the session.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, render, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import type { AppRuntime } from '../../../../../api/runtime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../../api/RuntimeProvider';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import type { RecoveryCopy } from '../../../../../lib/docSync/types';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { useOwnRestore } from '../../../docs/docSessions';
import { driveRuntime, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import { useGridSize } from '../../screen/__tests__/support/mount';
import { ALEX_ID, BUDGET_ID, BUDGET_TITLE, opened, settle, write } from './sheetHarness';

useGridSize(beforeAll, afterAll);
afterEach(() => resetDemo());

const linesOf = (copy: RecoveryCopy | null) =>
  (copy?.blocks ?? []).map((block) => (block.content ?? []).map((part) => (part as { text?: string }).text).join(''));

describe('the session of a sheet', () => {
  it('reads the unsent work of the screen as cells', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    write(1, 1, 'Rent');
    await settle(doc);
    const held = doc.sessions.open(ALEX_ID, BUDGET_ID, 'held');
    expect(linesOf(held.session.unsentCopy())).toEqual(['Sheet1!A1: Rent']);
    held.release();
  }, 20000);

  it('reads it so also when a restore from the history opened the session first', async () => {
    const h = new Harness({ lines: [] });
    Y.applyUpdate(h.room.doc, SHEET_SEED);
    const sessions = h.tab(ALEX_ID).sessions();
    const runtime: RuntimeHandle & Pick<AppRuntime, 'loadDocSessions'> = {
      router: driveRuntime([]).router,
      setActingUser: () => {},
      resetDemo: () => {},
      loadDocSessions: () => Promise.resolve(sessions),
    };
    let restore!: ReturnType<typeof useOwnRestore>;
    const Probe = () => {
      restore = useOwnRestore({ id: BUDGET_ID, title: BUDGET_TITLE, kind: 'sheet' }, true);
      return null;
    };
    render(
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Probe />
        </AchillesProvider>
      </RuntimeProvider>,
    );
    act(() => restore.onRestoreStarted!());
    await waitFor(async () => {
      await act(() => h.settle());
      expect(h.room.joined().length).toBe(1);
    });

    // The screen that opens now shares this session, and its reader.
    const { session, release } = sessions.open(ALEX_ID, BUDGET_ID, BUDGET_TITLE);
    h.room.holdAcks();
    const model = createSheetModel(session.getSnapshot().doc!, { editable: () => true });
    act(() => void model.actions.setCells(model.raw.order[0], [[2, 1, 'Travel']]));
    await act(() => h.settle());
    expect(linesOf(session.unsentCopy())).toEqual(['Sheet1!A2: Travel']);
    model.destroy();
    release();
  }, 20000);
});
