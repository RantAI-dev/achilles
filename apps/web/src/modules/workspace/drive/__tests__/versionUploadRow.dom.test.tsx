// What the uploads panel shows for the upload of a new version.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UploadItem } from '../../uploads/useDriveUploads';
import { SOMEONE_ELSE_UPLOADED } from '../../uploads/versionUpload';
import { DriveUploadsPanel } from '../DriveUploadsPanel';

afterEach(cleanup);

const row = (change: Partial<UploadItem>): UploadItem => ({
  id: 'u1',
  name: 'plan.pdf',
  status: 'failed',
  step: 'attaching',
  progress: 1,
  error: null,
  retryable: true,
  spaceId: null,
  assetId: null,
  versionOf: 'a1',
  ...change,
});

function show(upload: UploadItem, onOpenTrash = () => {}) {
  const nothing = () => {};
  render(<DriveUploadsPanel uploads={[upload]} onCancel={nothing} onRetry={nothing} onDismiss={nothing} onOpenTrash={onOpenTrash} />);
}

const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);

describe('the row of a new version', () => {
  it('offers no Cancel once the version was sent', () => {
    show(row({ noCancel: true }));
    expect(buttons()).toEqual(['Retry', 'Dismiss']);
  });

  it('offers Cancel before it was sent', () => {
    show(row({ status: 'uploading', step: 'uploading' }));
    expect(buttons()).toEqual(['Cancel']);
  });

  const panel = (upload: UploadItem) => (
    <DriveUploadsPanel uploads={[upload]} onCancel={() => {}} onRetry={() => {}} onDismiss={() => {}} />
  );
  const sent = (status: UploadItem['status']) => panel(row({ noCancel: true, status }));
  const button = (action: string) => screen.getByRole('button', { name: `${action} upload of plan.pdf` });
  const focusInRow = () => screen.getByRole('listitem').contains(document.activeElement);

  it('keeps focus in the row while a retried version is saved, then gives it to a button', () => {
    const view = render(sent('failed'));
    button('Retry').focus();
    view.rerender(sent('attaching'));
    expect(focusInRow()).toBe(true);
    view.rerender(sent('failed'));
    expect(document.activeElement === button('Retry')).toBe(true);
    view.rerender(sent('attaching'));
    view.rerender(sent('done'));
    expect(document.activeElement === button('Dismiss')).toBe(true);
  });

  it('keeps focus in the row when Cancel goes as the version is sent', () => {
    const view = render(panel(row({ status: 'finishing', step: 'finishing' })));
    button('Cancel').focus();
    view.rerender(sent('attaching'));
    expect(focusInRow()).toBe(true);
  });

  it('links to Trash when there is no room', async () => {
    let opened = 0;
    const message = 'Your organization has no room for this version. The current version is unchanged.';
    show(row({ message, offersTrash: true, retryable: false, noCancel: true }), () => opened++);
    expect(screen.getByText(message, { exact: false })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Open Trash' }));
    expect(opened).toBe(1);
  });

  it('tells a landed upload that someone else uploaded too', () => {
    show(row({ status: 'done', assetId: 'a1', note: SOMEONE_ELSE_UPLOADED }));
    expect(screen.getByText(`New version saved. ${SOMEONE_ELSE_UPLOADED}`)).toBeTruthy();
  });
});
