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

  it('leaves focus in the main composer when the root arrives after the user went there', async () => {
    function Late() {
      const [ready, setReady] = useState(false);
      useEffect(() => {
        const id = setTimeout(() => setReady(true), 400);
        return () => clearTimeout(id);
      }, []);
      return (
        <>
          <textarea aria-label="Message" />
          <RoomDock open contentKey="thread:m1" focusField>
            {ready ? <textarea aria-label="Reply in thread" /> : <p>Loading</p>}
          </RoomDock>
        </>
      );
    }
    render(<Late />);
    const main = screen.getByRole('textbox', { name: 'Message' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    main.focus();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600));
    });
    expect(screen.queryByRole('textbox', { name: 'Reply in thread' }) === null).toBe(false);
    expect(document.activeElement === main).toBe(true);
  });

  it('stops for good once focus has moved, even if the column changes again within 10 s', async () => {
    function Column() {
      const [ready, setReady] = useState(false);
      const [extra, setExtra] = useState(0);
      useEffect(() => {
        const id = setTimeout(() => setReady(true), 300);
        return () => clearTimeout(id);
      }, []);
      return (
        <>
          <textarea aria-label="Message" />
          <button onClick={() => setExtra((n) => n + 1)}>Bump</button>
          <RoomDock open contentKey="thread:m1" focusField>
            <button aria-label="React">React</button>
            {ready ? <textarea aria-label="Reply in thread" /> : null}
            {Array.from({ length: extra }, (_, i) => (
              <p key={i}>reply {i}</p>
            ))}
          </RoomDock>
        </>
      );
    }
    render(<Column />);
    const react = screen.getByRole('button', { name: 'React' });
    react.focus();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600));
    });
    const main = screen.getByRole('textbox', { name: 'Message' });
    main.focus();
    act(() => screen.getByRole('button', { name: 'Bump' }).click());
    main.focus();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(document.activeElement === main).toBe(true);
  });
});
