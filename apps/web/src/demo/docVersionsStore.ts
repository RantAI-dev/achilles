// The demo's document state and kept versions (the server's `crdt_heads` and `crdt_snapshots`). A
// state is opaque bytes, so the demo bundle needs no Yjs.
//
// How fixtures/docVersions.json was made: each version was written out as ProseMirror JSON, built
// into a fresh Y.Doc (fragment `default`, fixed clientID, the shapes @tiptap/y-tiptap writes) and
// stored as the base64 of `Y.encodeStateAsUpdate`. Its test reads every state back.
// The sheet's versions were written with the document model instead (`createSheetModel`, fixed
// clientID): the `sheetCells` of fixtures/workspace-content.json in three steps (the plan, the
// actual spend, the share spent with formats and a frozen row), its A1 formulas turned into ids.
// The deck's were written the same way (`createDeckModel` over the seed, fixed clientID), with the
// actions of the screen and text typed into the bodies: an outline, then the timeline, the owners and
// the risks, then the budget of the sheet's cells, the next steps and the notes.
import { randomUuid } from '../lib/randomUuid';
import { DocSockets } from './docSockets';
import seeds from './fixtures/docVersions.json';

export interface DocVersionRecord {
  id: string;
  kind: 'named' | 'checkpoint';
  name: string | null;
  namedBy: string | null;
  /** The document's generation when the version was made. */
  generation: number;
  state: Uint8Array;
  createdAt: string;
  /** Orders versions made within one millisecond. */
  seq: number;
}

export interface DocStateRecord {
  state: Uint8Array;
  generation: number;
  /** Whether the state was written since `head` was kept. */
  written: boolean;
  /** The version the live state came from. */
  head: string | null;
  versions: Map<string, DocVersionRecord>;
}

/** The Yjs update of a document nobody wrote to: no structs, no deletions. */
const EMPTY_STATE = [0, 0];

type Stamp = () => { createdAt: string; seq: number };

export class DocVersionsStore {
  documents = new Map<string, DocStateRecord>();
  readonly sockets = new DocSockets();

  /** The seeded histories, dated back from `nowMs`. */
  reset(nowMs: number): void {
    this.sockets.closeAll();
    this.documents.clear();
    for (const [assetId, history] of Object.entries(seeds)) {
      const doc = this.documentOf(assetId);
      history.forEach((seed, index) => {
        const version: DocVersionRecord = {
          id: randomUuid(),
          kind: seed.name === null ? 'checkpoint' : 'named',
          name: seed.name,
          namedBy: seed.namedBy,
          generation: doc.generation,
          state: Uint8Array.from(atob(seed.state), (c) => c.charCodeAt(0)),
          createdAt: new Date(nowMs - seed.minutesAgo * 60_000).toISOString(),
          seq: index,
        };
        doc.versions.set(version.id, version);
        // Oldest first, so the last one is what the document shows.
        doc.head = version.id;
        doc.state = version.state;
      });
    }
  }

  documentOf(assetId: string): DocStateRecord {
    let doc = this.documents.get(assetId);
    if (!doc) {
      doc = { state: Uint8Array.from(EMPTY_STATE), generation: 1, written: false, head: null, versions: new Map() };
      this.documents.set(assetId, doc);
    }
    return doc;
  }

  /** Replaces the live state, as an edit or import behind the room does. */
  write(assetId: string, state: Uint8Array): void {
    const doc = this.documentOf(assetId);
    doc.state = new Uint8Array(state);
    doc.written = true;
    this.sockets.stateReplaced(assetId);
  }

  /** Saves the live state committed by an open room without invalidating that room. */
  writeFromRoom(assetId: string, state: Uint8Array): void {
    const doc = this.documentOf(assetId);
    doc.state = new Uint8Array(state);
    doc.written = true;
  }

  dropAsset(assetId: string): void {
    this.sockets.dropAsset(assetId);
    this.documents.delete(assetId);
  }

  /** A duplicated document starts with the live state and no history. */
  copyState(sourceId: string, copyId: string): void {
    const source = this.documents.get(sourceId);
    if (source) this.documentOf(copyId).state = source.state;
  }

  isCurrent(doc: DocStateRecord, version: DocVersionRecord): boolean {
    return doc.head === version.id && !doc.written;
  }

  /** Keeps the live state as a version named `name` (crates/achilles-crdt/src/versions/name.rs). */
  nameLive(assetId: string, name: string, userId: string, stamp: Stamp): DocVersionRecord {
    const doc = this.documentOf(assetId);
    const head = doc.written || doc.head === null ? undefined : doc.versions.get(doc.head);
    // An automatic version of this generation takes the name in place; a named one, or one from
    // before a restore, keeps what it has and a copy gets the name.
    if (head && head.kind === 'checkpoint' && head.generation === doc.generation) {
      return Object.assign(head, { kind: 'named', name, namedBy: userId });
    }
    const version = this.keep(doc, { kind: 'named', name, namedBy: userId }, stamp);
    doc.head = version.id;
    doc.written = false;
    return version;
  }

  /** Makes `target` the live state under a new generation; answers with the version of what it replaced. */
  restore(assetId: string, target: DocVersionRecord, stamp: Stamp): string | null {
    const doc = this.documentOf(assetId);
    const previous = doc.written
      ? this.keep(doc, { kind: 'checkpoint', name: null, namedBy: null }, stamp).id
      : doc.head;
    Object.assign(doc, { head: target.id, state: target.state, written: false, generation: doc.generation + 1 });
    return previous;
  }

  private keep(
    doc: DocStateRecord,
    label: Pick<DocVersionRecord, 'kind' | 'name' | 'namedBy'>,
    stamp: Stamp,
  ): DocVersionRecord {
    const version = { id: randomUuid(), ...label, generation: doc.generation, state: doc.state, ...stamp() };
    doc.versions.set(version.id, version);
    return version;
  }
}
