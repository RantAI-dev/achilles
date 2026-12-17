import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { RoomDock } from '../RoomDock';

afterEach(cleanup);

describe('RoomDock focus', () => {
  it('puts focus in the text field when asked, so a thread can be answered straight away', async () => {
    render(
      <RoomDock open contentKey="thread:m1" focusField>
        <textarea aria-label="Reply in thread" />
      </RoomDock>
    );
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' })));
  });

  it('keeps focus on the column otherwise', async () => {
    render(
      <RoomDock open contentKey="details">
        <textarea aria-label="Note" />
      </RoomDock>
    );
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: 'Note' }));
  });
});
