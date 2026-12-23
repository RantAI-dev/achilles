// The kept versions of the seeded deck, read back with the deck model.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { listDocumentVersions, readVersionState } from '../../api/clients/docVersions';
import type { Paragraph } from '../../modules/workspace/slides/deck';
import type { DeckModel } from '../../modules/workspace/slides/model/deckModel';
import { seedUpdate } from '../../modules/workspace/slides/model/seed';
import { createServerDoc } from '../documentRules';
import { slideRules } from '../slideRules';
import { demo, stateOf } from './sheetSocketSupport';
import { modelOf } from './slideSocketSupport';

const KICKOFF = '9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af';

const said = (paragraphs: readonly Paragraph[]) =>
  paragraphs.map((paragraph) => paragraph.runs.map((run) => (run.type === 'text' ? run.text : '')).join('')).filter(Boolean);

/** Each slide as the lines of its own boxes. */
const slidesOf = (model: DeckModel) =>
  model.slides().map(({ id }) => {
    const own = model.page(id)!.elements.filter((element) => element.from === 'slide');
    return own.flatMap((element) => ('text' in element && element.text ? said(element.text.paragraphs) : []));
  });

/** The kept states of the seeded deck, oldest first. */
async function history() {
  const app = demo();
  const { data, generation } = await listDocumentVersions(app.transport, KICKOFF);
  const states = await Promise.all([...data].reverse().map((version) => readVersionState(app.transport, KICKOFF, version.id)));
  return { app, data, generation, states };
}

describe('the seeded deck', () => {
  test('has two or three kept versions, the newest one shown', async () => {
    const { app, data, generation, states } = await history();
    expect(generation).toBe(1);
    expect(data.length).toBeGreaterThanOrEqual(2);
    expect(data.length).toBeLessThanOrEqual(3);
    expect(data.map((version) => version.isCurrent)).toStrictEqual(data.map((_, at) => at === 0));
    expect(new Set(data.map((version) => version.kind))).toEqual(new Set(['named', 'checkpoint']));
    expect(await stateOf(app, KICKOFF)).toEqual(states[states.length - 1]);
  });

  test('has five to seven slides with titles and lists, and each older version fewer', async () => {
    const { states } = await history();
    const kept = states.map((state) => slidesOf(modelOf(state)));
    const newest = kept[kept.length - 1];
    expect(newest.length).toBeGreaterThanOrEqual(5);
    expect(newest.length).toBeLessThanOrEqual(7);
    expect(newest[0]![0]).toBe('Q4 Team Kickoff');
    // A title, and under it something to read, on every slide.
    expect(newest.filter((lines) => lines.length < 2)).toStrictEqual([]);
    for (let at = 0; at < kept.length - 1; at += 1) expect(kept[at]!.length).toBeLessThan(kept[at + 1]!.length);
  });

  test('has shapes and lines in theme colours, notes on two slides and no picture', async () => {
    const { states } = await history();
    const model = modelOf(states[states.length - 1]!);
    const kinds = model.slides().flatMap(({ id }) => model.page(id)!.elements.map((element) => element.kind));
    expect([kinds.includes('shape'), kinds.includes('line'), kinds.includes('image')]).toStrictEqual([true, true, false]);
    expect(model.slides().filter(({ id }) => said(model.notes(id)).length > 0)).toHaveLength(2);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, states[states.length - 1]!);
    const fills = [...doc.getMap<Y.Map<unknown>>('pages').values()]
      .filter((page) => page.get('type') === 'slide')
      .flatMap((page) => [...(page.get('elements') as Y.Map<Y.Map<unknown>>).values()])
      .flatMap((element) => (element.get('fill') as { color?: { c?: string } } | undefined)?.color?.c ?? []);
    expect(fills.sort()).toStrictEqual(['accent1', 'accent2', 'accent3']);
    expect([...doc.getMap('images').keys()]).toStrictEqual([]);
  });

  test('holds only what the rules take from a client, from the seed on', async () => {
    const { states } = await history();
    const room = createServerDoc();
    const check = slideRules.open(room, { blobAllowed: () => false });
    expect(check.takes(seedUpdate())).toBe(true);
    Y.applyUpdate(room, seedUpdate());
    for (const state of states) {
      const version = new Y.Doc();
      Y.applyUpdate(version, state);
      const added = Y.encodeStateAsUpdate(version, Y.encodeStateVector(room));
      expect(check.takes(added)).toBe(true);
      Y.applyUpdate(room, added);
      // Each version goes on from the one before it.
      expect(room.getMap('pages').toJSON()).toEqual(version.getMap('pages').toJSON());
    }
    check.destroy();
  });

  test('every other deck of the demo starts empty', async () => {
    const app = demo();
    const others = [...app.store.workspace.assets.values()].filter((asset) => asset.kind === 'slide' && asset.id !== KICKOFF);
    for (const asset of others) expect([...app.store.docVersions.documentOf(asset.id).state]).toStrictEqual([0, 0]);
  });
});
