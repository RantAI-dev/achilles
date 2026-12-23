// Places in the text where something is still to arrive. They are not in the document: each is a
// decoration that follows the text, also when another person changes it.
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { fromBinding } from '../editor/ownChanges';
import { placeForBlock } from './blockPlace';
import { portalsOf } from './portals';

interface Place {
  id: string;
  pos: number;
  silent?: boolean;
  /**
   * The same place in the shared document, and the boundary before the top-level block around it for
   * when that block is deleted. Null until the editor has written what is here.
   */
  rel: { here: Y.RelativePosition; outer: Y.RelativePosition } | null;
}

export interface PlaceChange {
  /** `silent` draws nothing: the place is only followed. */
  add?: { id: string; pos: number; silent?: boolean }[];
  move?: { id: string; pos: number }[];
  remove?: string[];
}

const key = new PluginKey<readonly Place[]>('docPendingPlaces');

export const changePlaces = (tr: Transaction, change: PlaceChange): Transaction => tr.setMeta(key, change);

export const placeOf = (state: EditorState, id: string): number | undefined =>
  key.getState(state)?.find((place) => place.id === id)?.pos;

/** Another person's change replaces the whole editor document, so only the shared one can follow it. */
function followed(place: Place, state: EditorState): Place {
  const sync = ySyncPluginKey.getState(state)!;
  const resolved = (rel: Y.RelativePosition) =>
    relativePositionToAbsolutePosition(sync.doc, sync.type, rel, sync.binding.mapping) as number | null;
  let pos: number | null = null;
  if (place.rel) {
    const type = Y.createAbsolutePositionFromRelativePosition(place.rel.here, sync.doc)?.type;
    pos = type && !type._item?.deleted ? resolved(place.rel.here) : resolved(place.rel.outer);
  }
  return { ...place, pos: Math.min(pos ?? place.pos, state.doc.content.size) };
}

function changed(places: readonly Place[], change: PlaceChange): readonly Place[] {
  const moved = new Map(change.move?.map((move) => [move.id, move.pos]));
  const kept = places
    .filter((place) => !change.remove?.includes(place.id))
    .map((place) => (moved.has(place.id) ? { ...place, pos: moved.get(place.id)!, rel: null } : place));
  return [...kept, ...(change.add ?? []).map((place) => ({ ...place, rel: null }))];
}

export function pendingPlaces(editor: Editor): Plugin {
  const store = portalsOf(editor);
  const portalKeys = new WeakMap<globalThis.Node, number>();
  const widget = (id: string, at: number, order: number) =>
    Decoration.widget(
      at,
      () => {
        const dom = document.createElement('div');
        dom.dataset.imageUpload = '';
        portalKeys.set(dom, store.add(dom, { kind: 'upload', id }));
        return dom;
      },
      {
        key: `upload-${id}`,
        side: order + 1,
        ignoreSelection: true,
        stopEvent: () => true,
        destroy: (dom) => store.remove(portalKeys.get(dom)!),
      },
    );
  return new Plugin<readonly Place[]>({
    key,
    state: {
      init: () => [],
      apply(tr, places, _old, state) {
        let next = places;
        if (tr.docChanged && next.length > 0) {
          next = next.map((place) =>
            fromBinding(tr) ? followed(place, state) : { ...place, pos: tr.mapping.map(place.pos), rel: null },
          );
        }
        const change = tr.getMeta(key) as PlaceChange | undefined;
        return change ? changed(next, change) : next;
      },
    },
    props: {
      decorations(state) {
        const places = key.getState(state)!;
        if (places.length === 0) return null;
        const { image } = state.schema.nodes;
        return DecorationSet.create(
          state.doc,
          places.flatMap((place, order) =>
            place.silent ? [] : [widget(place.id, placeForBlock(state.doc, place.pos, image), order)],
          ),
        );
      },
    },
    // Runs after the binding's own view, so the shared document holds what the editor shows.
    view: () => ({
      update(view) {
        const sync = ySyncPluginKey.getState(view.state);
        if (!sync?.binding) return;
        const relative = (pos: number) => absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping);
        for (const place of key.getState(view.state)!) {
          const $pos = view.state.doc.resolve(place.pos);
          place.rel ??= { here: relative(place.pos), outer: relative($pos.depth > 0 ? $pos.before(1) : place.pos) };
        }
      },
    }),
  });
}
