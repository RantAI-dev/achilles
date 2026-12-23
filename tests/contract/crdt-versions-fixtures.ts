// Helpers for the document version history suites (crdt-version*, crdt-restore). Written before the
// build; do not edit to make the suites pass.
import { expect } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import type { ContractTarget, ErrorEnvelope } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import { appendParagraph, CRDT, docOfState, editOf, fetchState, type Joined, join, TAG, xmlOf } from "./crdt-fixtures.ts";

export interface Version {
  id: string;
  kind: "named" | "checkpoint";
  name: string | null;
  namedBy: { id: string; displayName: string } | null;
  createdAt: string;
  isCurrent: boolean;
}

export interface VersionPage {
  data: Version[];
  nextCursor: string | null;
  generation: number;
}

export const versionsPath = (assetId: string) => `${CRDT}/${assetId}/versions`;

export async function listVersions(target: ContractTarget, who: Person, assetId: string, query = ""): Promise<VersionPage> {
  return json<VersionPage>(await api(target, "GET", `${versionsPath(assetId)}${query}`, { cookie: who.cookie }), 200);
}

/** Names the live state (201). */
export async function nameLive(target: ContractTarget, who: Person, assetId: string, name: string): Promise<Version> {
  return json<Version>(await api(target, "POST", versionsPath(assetId), { cookie: who.cookie, body: { name } }), 201);
}

/** Appends one paragraph on a joined socket and waits until the server has stored it. */
export async function write(joined: Joined, words: string): Promise<void> {
  joined.socket.update(joined.generation, editOf(joined.doc, () => appendParagraph(joined.doc, words)));
  await joined.socket.next(TAG.ACK);
}

/** Joins `who`, writes one paragraph and leaves the socket open. */
export async function joinAndWrite(target: ContractTarget, who: Person, assetId: string, words: string): Promise<Joined> {
  const joined = await join(target, who, assetId);
  await write(joined, words);
  return joined;
}

/**
 * Edits the stored document as `who`, on either door: through a document socket that is closed again
 * on the server, through the store on the demo, which has no document socket yet.
 */
export async function edit(target: ContractTarget, who: Person, assetId: string, change: (doc: Y.Doc) => void): Promise<void> {
  if (target.name === "demo") {
    const { contractDocuments } = await import("../../apps/web/src/demo/transport.ts");
    const doc = docOfState((await fetchState(target, who, assetId)).update);
    doc.transact(() => change(doc));
    contractDocuments.write(assetId, Y.encodeStateAsUpdate(doc));
    return;
  }
  const joined = await join(target, who, assetId);
  joined.socket.update(joined.generation, editOf(joined.doc, () => change(joined.doc)));
  await joined.socket.next(TAG.ACK);
  joined.socket.close();
}

/** Appends one paragraph to the stored document, on either door. */
export const editText = (target: ContractTarget, who: Person, assetId: string, words: string): Promise<void> =>
  edit(target, who, assetId, (doc) => appendParagraph(doc, words));

export interface Restored {
  version: Version;
  generation: number;
  previousVersionId: string | null;
}

/** One restore request; `who` null sends no session. */
export const restore = (target: ContractTarget, who: Person | null, assetId: string, versionId: string, body: unknown = { expectedGeneration: 1 }) =>
  api(target, "POST", `${versionsPath(assetId)}/${versionId}/restore`, { cookie: who?.cookie, body });

/** The document as GET state returns it, printed as XML. */
export async function contentOf(target: ContractTarget, who: Person, assetId: string): Promise<string> {
  return xmlOf(docOfState((await fetchState(target, who, assetId)).update));
}

/** The fields an `invalid_request` names. */
export function fieldsOf(envelope: ErrorEnvelope): string[] {
  const fields = (envelope.error.errors ?? []).map((entry) => entry.field);
  expect(fields.length).toBeGreaterThan(0);
  return fields;
}
