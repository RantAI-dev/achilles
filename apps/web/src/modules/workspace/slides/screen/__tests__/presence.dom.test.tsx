import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import type { DeckModel } from '../../model/deckModel';
import { EMU_PER_PX } from '../../stage/units';
import type { Presence } from '../presence';
import { mount, other, room, slideIds, slidesOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;
const frame = (x: number) => [x * EMU_PER_PX, 100 * EMU_PER_PX, 200 * EMU_PER_PX, 100 * EMU_PER_PX] as const;
let boxId = '';
const withBox = (model: DeckModel) => void (boxId = model.actions.addShape('s1', 'rect', [...frame(100)]) as string);

/** What this screen hands to the session, in turn. */
function sending(view: View) {
  const sent: (Presence | null)[] = [];
  const real = view.session.setAwareness.bind(view.session);
  view.session.setAwareness = (state) => {
    sent.push(state as Presence | null);
    real(state);
  };
  return sent;
}
const pointer = (x: number, y: number) => ({ clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' });
const arrive = async (view: View, connId: string, state: unknown, displayName = 'Bea') => {
  await act(async () => {
    view.h.room.awareness({ connId, userId: connId, displayName, role: 'editor', state });
    await view.h.settle();
  });
};
const marks = (view: View) => view.options().map((option) => [...option.querySelectorAll('[data-mark]')].map((mark) => mark.getAttribute('data-mark')));

describe('what is sent', () => {
  it('is the open slide and the selection, only on a change, and null at the end', async () => {
    const view = await mount(room((model) => (slidesOf(2)(model), withBox(model))));
    const sent = sending(view);
    await view.settle();
    expect(sent).toStrictEqual([]);
    fireEvent.click(view.box(boxId));
    await view.settle();
    fireEvent.click(view.options()[1]);
    await view.settle();
    const second = slideIds(view.h)[1];
    expect(sent).toStrictEqual([{ page: 's1', sel: [boxId] }, { page: second }]);
    view.unmount();
    expect(sent.at(-1)).toBeNull();
  });

  it('is one distance while boxes are dragged, and nothing of it once they rest', async () => {
    const view = await mount(room(withBox));
    const sent = sending(view);
    await act(async () => {
      fireEvent.pointerDown(view.app(), pointer(150, 150));
      fireEvent.pointerMove(view.app(), pointer(190, 180));
    });
    await view.settle();
    const during = sent.at(-1) as Presence;
    expect([during.sel, Object.keys(during.drag ?? {})]).toStrictEqual([[boxId], ['by']]);
    await act(async () => void fireEvent.pointerUp(view.app(), pointer(190, 180)));
    await view.settle();
    expect(sent.at(-1)).toStrictEqual({ page: 's1', sel: [boxId] });
  });

  it('stays under the limit with 500 boxes selected and dragged', async () => {
    const view = await mount(
      room((model) => {
        // Changes that are not saved may take half of the room left, so they are saved when refused,
        // until the slide is full.
        for (let saved = false; ; ) {
          const id = model.actions.addShape('s1', 'rect', [...frame(100)]);
          if (typeof id === 'string') [boxId, saved] = [id, false];
          else if (saved) break;
          else [saved] = [true, model.noteSynced()];
        }
      }),
    );
    const sent = sending(view);
    act(() => void view.key('a', { ctrlKey: true }, view.box(boxId)));
    await act(async () => {
      fireEvent.pointerDown(view.app(), pointer(150, 150));
      fireEvent.pointerMove(view.app(), pointer(190, 180));
    });
    await view.settle();
    const during = sent.at(-1) as Presence;
    expect([during.sel?.length, during.drag !== undefined]).toStrictEqual([50, true]);
    expect(new TextEncoder().encode(JSON.stringify(during)).length).toBeLessThanOrEqual(4096);
    await act(async () => void fireEvent.pointerCancel(view.app(), pointer(190, 180)));
    expect(view.h.room.joined()).toHaveLength(1);
  });

  it('is the caret of an open text, and others see it in theirs', async () => {
    const view = await mount(room(withBox));
    const sent = sending(view);
    fireEvent.click(view.box(boxId));
    await act(async () => void view.key('Enter', {}, view.box(boxId)));
    const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'Plan' : ''), types: ['text/plain'], files: [], items: [] };
    await act(async () => void fireEvent.paste(view.find('[data-text-layer] .ProseMirror'), { clipboardData }));
    await act(async () => void fireEvent.keyDown(view.find('[data-text-layer] .ProseMirror'), { key: 'a', ctrlKey: true }));
    await view.settle(150);
    const mine = sent.at(-1) as Presence;
    expect(mine.cursor?.body).toBe(boxId);
    await arrive(view, 'c9', mine);
    await view.settle();
    expect(view.find('[data-text-layer]').textContent).toContain('Bea');
    await act(async () => void fireEvent.keyDown(view.find('[data-text-layer] .ProseMirror'), { key: 'Escape' }));
    await view.settle();
    expect((sent.at(-1) as Presence).cursor).toBeUndefined();
  });
});

describe('the others', () => {
  it('show their selection and their drag on the open slide, and where they are in the strip', async () => {
    const view = await mount(room((model) => (slidesOf(2)(model), withBox(model))));
    const [first, second] = slideIds(view.h);
    await arrive(view, 'c1', { page: first, sel: [boxId], drag: { by: [20 * EMU_PER_PX, 0] } });
    const outline = () => view.find('[data-peer="c1"]');
    expect(outline().textContent).toBe('Bea');
    expect(outline().style.left).toBe('120px');
    expect(marks(view)).toStrictEqual([['Bea'], []]);
    await arrive(view, 'c1', { page: second, sel: [boxId] });
    expect(outline() === null).toBe(true);
    expect(marks(view)).toStrictEqual([[], ['Bea']]);
    expect(view.options()[1].getAttribute('aria-label')).toContain('open for Bea');
  });

  it('show a box they are resizing and turning', async () => {
    const view = await mount(room(withBox));
    await arrive(view, 'c1', { page: 's1', sel: [boxId], drag: { to: { [boxId]: [...frame(300).slice(0, 2), 400 * EMU_PER_PX, 200 * EMU_PER_PX, 5_400_000] } } });
    const { left, width, height, transform } = view.find('[data-peer="c1"]').style;
    expect([left, width, height, transform]).toStrictEqual(['300px', '400px', '200px', 'rotate(90deg)']);
  });

  it('are read with care: a long name is cut and a wrong state is left out', async () => {
    const view = await mount(room(withBox));
    await arrive(view, 'c1', { page: 's1', sel: 'all', drag: 9 }, '😀'.repeat(100));
    expect(marks(view)).toStrictEqual([['😀'.repeat(80)]]);
    await arrive(view, 'c1', { nonsense: true });
    expect(marks(view)).toStrictEqual([[]]);
  });

  it('go when they leave, and when the connection is lost', async () => {
    const view = await mount(room(withBox));
    const bea = await other(view.h);
    bea.session.setAwareness({ page: 's1' });
    await view.settle(150);
    expect(marks(view)).toStrictEqual([['Name of bea']]);
    bea.session.setAwareness(null);
    await view.settle(150);
    expect(marks(view)).toStrictEqual([[]]);
    await arrive(view, 'c1', { page: 's1' });
    await act(async () => {
      view.h.room.drop(view.h.room.joined()[0]);
      await view.h.settle();
    });
    expect(marks(view)).toStrictEqual([[]]);
  });
});
