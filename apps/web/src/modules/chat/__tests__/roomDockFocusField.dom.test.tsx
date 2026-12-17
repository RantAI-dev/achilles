import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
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

  it('focuses a field that mounts long after the column opened, and still hands focus back on close', async () => {
    function Late({ open }: { open: boolean }) {
      const [ready, setReady] = useState(false);
      useEffect(() => {
        const id = setTimeout(() => setReady(true), 600);
        return () => clearTimeout(id);
      }, []);
      return (
        <RoomDock open={open} contentKey="thread:m1" focusField>
          {ready ? <textarea aria-label="Reply in thread" /> : <p>Loading</p>}
        </RoomDock>
      );
    }
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const view = render(<Late open />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 900));
    });
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reply in thread' }));
    view.rerender(<Late open={false} />);
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });
});
