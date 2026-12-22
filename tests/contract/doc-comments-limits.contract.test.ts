// Docs comments at their edges: the numbers inside an anchor. Both doors must answer alike.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { anchorFor, docsPath, fieldsOf, send, threadInput } from "./doc-comments-fixtures.ts";
import { ownedDoc } from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import type { Person } from "./org-fixtures.ts";

setDefaultTimeout(90_000);

async function doc(t: ContractTarget): Promise<{ owner: Person; assetId: string }> {
  const { owner, asset } = await ownedDoc(t);
  return { owner, assetId: asset.id };
}

const bytes = (...parts: number[]): string => Buffer.from(parts).toString("base64");
const times = (byte: number, count: number): number[] => new Array<number>(count).fill(byte);

/** Tag 0, then client, clock and assoc as the bytes given. */
const anchor = (client: number[], clock: number[], assoc: number[]): string => bytes(0, ...client, ...clock, ...assoc);

const ACCEPTED: [string, string][] = [
  ["the smallest position", anchor([1], [0], [0])],
  ["client 2^53 - 1 in 8 bytes", anchor([...times(0xff, 7), 0x0f], [0], [0])],
  ["a client padded to 8 bytes", anchor([0x81, ...times(0x80, 6), 0], [0], [0])],
  ["clock 2^32 - 1", anchor([1], [...times(0xff, 4), 0x0f], [0])],
  ["a clock padded to 5 bytes", anchor([1], [...times(0x80, 4), 0], [0])],
  ["assoc -1", anchor([1], [0], [0x41])],
  ["assoc -0", anchor([1], [0], [0x40])],
  ["assoc 127", anchor([1], [0], [0xbf, 0x01])],
  ["assoc -128", anchor([1], [0], [0xc0, 0x02])],
];

const REFUSED: [string, string][] = [
  ["an assoc of ten bytes ending in zero", "AAEAgICAgICAgICAgAA="],
  ["a negative assoc of ten bytes", "AAEAwICAgICAgICAAg=="],
  ["a tag that wraps to zero", "gICAgBABAAA="],
  ["an assoc that wraps to zero", "AAEAgICAgICAgICABA=="],
  ["a tag in two bytes", bytes(0x80, 0, 1, 0, 0)],
  ["client 2^53", anchor([...times(0x80, 7), 0x10], [0], [0])],
  ["a client in 9 bytes", anchor([0x81, ...times(0x80, 7), 0], [0], [0])],
  ["clock 2^32", anchor([1], [...times(0x80, 4), 0x10], [0])],
  ["a clock with wrapped bits", anchor([1], [...times(0xff, 4), 0x7f], [0])],
  ["a clock in 6 bytes", anchor([1], [...times(0x80, 5), 0], [0])],
  ["assoc 128", anchor([1], [0], [0x80, 0x02])],
  ["assoc -129", anchor([1], [0], [0xc1, 0x02])],
  ["an assoc in three bytes", anchor([1], [0], [0x80, 0x80, 0])],
  ["a cut assoc", anchor([1], [0], [0x80])],
  ["a byte after the assoc", anchor([1], [0], [0, 0])],
];

describeContract("docs-comments", (target) => {
  describe("anchor numbers", () => {
    test("L1: every number of an anchor is bounded, the same way on both ends", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const path = docsPath(assetId, "/comment-threads");
      const valid = anchorFor();
      const seen: string[] = [];
      const wanted: string[] = [];
      for (const [status, table] of [
        [201, ACCEPTED],
        [400, REFUSED],
      ] as const) {
        for (const [name, value] of table) {
          for (const side of ["start", "end"] as const) {
            const res = await send(t, owner, "POST", path, threadInput({ anchor: { ...valid, [side]: value } }));
            const body = (await res.json()) as { error?: { errors?: { field: string }[] } };
            const fields = body.error ? fieldsOf({ error: body.error }) : [];
            seen.push(`${name} ${side}: ${res.status} ${fields.join(",")}`);
            wanted.push(`${name} ${side}: ${status} ${status === 400 ? `/anchor/${side}` : ""}`);
          }
        }
      }
      expect(seen).toEqual(wanted);
    });
  });
});
