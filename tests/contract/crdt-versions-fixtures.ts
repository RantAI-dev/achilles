// Helpers for the document version history suites (crdt-versions, crdt-restore). Written before the
// build; do not edit to make the suites pass.
import { expect } from "bun:test";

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
