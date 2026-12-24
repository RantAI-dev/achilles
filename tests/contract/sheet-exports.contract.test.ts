// Contract of the export of a Sheet: who gets a file, what the download holds and which requests are
// refused. Places, turns and the child's limits are the server tests' work, in
// crates/achilles-server/tests/sheet_exports_pg.rs. The demo has no server to make a file with.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import openapi from "../../apps/web/src/api/openapi.json";
import { createAsset, editOf, grant, type GrantRole, join, TAG } from "./crdt-fixtures.ts";
import { send } from "./doc-comments-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

/** `sheet-seed.v1`: one sheet `s1` of rows r1 to r1000 and columns c1 to c26, by client id 1. */
const SEED_FILE = new URL("../../crates/achilles-sheets/tests/fixtures/sheet-seed.v1.bin", import.meta.url);

const CSV = { format: "csv", sheetId: "s1" };

interface Exported {
  id: string;
  format: string;
  filename: string;
  url: string;
  urlExpiresAt: string;
}

describeContract("sheet-exports", (target) => {
  const exported = (who: Person | undefined, assetId: string, body: unknown = CSV): Promise<Response> =>
    send(target(), who, "POST", `/v1/sheets/${assetId}/exports`, body);

  async function ownSheet(): Promise<{ owner: Person; assetId: string }> {
    const owner = await person(target(), "member", await target().fixtures.createOrg());
    return { owner, assetId: (await createAsset(target(), owner, "sheet", "Office budget")).id };
  }

  /** Sends the seed and then these cells into the first batch, as a client does. */
  async function write(owner: Person, assetId: string, cells: [string, unknown][]): Promise<void> {
    const who = await join(target(), owner, assetId);
    const seed = new Uint8Array(await Bun.file(SEED_FILE).arrayBuffer());
    Y.applyUpdate(who.doc, seed);
    const update = editOf(who.doc, () => {
      const batches = who.doc.getMap<Y.Map<unknown>>("sheets").get("s1")!.get("cells") as Y.Array<Y.Array<[string, unknown]>>;
      const batch = new Y.Array<[string, unknown]>();
      batches.push([batch]);
      batch.push(cells);
    });
    for (const bytes of [seed, update]) {
      who.socket.update(who.generation, bytes);
      await who.socket.next(TAG.ACK);
    }
    who.socket.close();
  }

  test("a viewer's CSV is stored under the sheet's name and downloads as an attachment", async () => {
    const { owner, assetId } = await ownSheet();
    await write(owner, assetId, [
      ["r1:c1", "Item"],
      ["r1:c2", "Cost"],
      ["r2:c1", "Rent"],
      ["r2:c2", 1200],
      ["r3:c1", "Total"],
      ["r3:c2", "=`r2,c2`*2"],
      // Past the 11 digits a cell shows: the file holds up to 15.
      ["r4:c1", "Account"],
      ["r4:c2", 812345678901],
      // Written plain, a third has 16 digits with the zero in front, one more than the import reads.
      ["r5:c1", "Share"],
      ["r5:c2", "=1/3"],
    ]);
    const viewer = await person(target(), "member", owner.orgId);
    await grant(target(), owner, assetId, viewer, "viewer");

    const res = await exported(viewer, assetId);
    expect(res.status).toBe(201);
    const body = (await res.json()) as Exported;
    expect(Object.keys(body).sort()).toEqual(["filename", "format", "id", "url", "urlExpiresAt"]);
    expect(body.format).toBe("csv");
    expect(body.filename).toBe("Office budget - Sheet1.csv");
    expect(body.urlExpiresAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    const file = await target().external(body.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition") ?? "").toStartWith("attachment");
    expect(await file.text()).toBe(
      "Item,Cost\r\nRent,1200\r\nTotal,2400\r\nAccount,812345678901\r\nShare,3.33333333333333E-1",
    );
    expect(await target().fixtures.auditActions(owner.orgId)).toContain("workspace.export_created");
  });

  test("the owner, a commenter and a guest with a grant may export", async () => {
    const { owner, assetId } = await ownSheet();
    const readers: [Person, GrantRole][] = [
      [await person(target(), "member", owner.orgId), "commenter"],
      [await person(target(), "guest", owner.orgId), "viewer"],
    ];
    expect((await exported(owner, assetId)).status).toBe(201);
    for (const [reader, role] of readers) {
      await grant(target(), owner, assetId, reader, role);
      expect((await exported(reader, assetId)).status).toBe(201);
    }
  });

  test("no session is 401, and everything that is not a Sheet the caller can view is the same 404", async () => {
    const { owner, assetId } = await ownSheet();
    const colleague = await person(target(), "member", owner.orgId);
    const foreigner = await person(target(), "owner", await target().fixtures.createOrg());
    const doc = (await createAsset(target(), owner, "doc", "Notes")).id;
    const trashed = (await createAsset(target(), owner, "sheet", "Old budget")).id;
    await trashAsset(target(), trashed);
    // The route exists: without this, a missing route would answer every case below.
    expect((await exported(owner, assetId)).status).toBe(201);

    await expectErrorEnvelope(await exported(undefined, assetId), "unauthenticated");
    const hidden: [Person, string][] = [
      [colleague, assetId],
      [foreigner, assetId],
      [owner, doc],
      [owner, trashed],
      [owner, Bun.randomUUIDv7()],
    ];
    for (const [who, id] of hidden) await expectErrorEnvelope(await exported(who, id), "not_found");
  });

  test("a wrong field is named", async () => {
    const { owner, assetId } = await ownSheet();
    const refused = async (body: unknown, id = assetId): Promise<string> => {
      const res = await exported(owner, id, body);
      return (await expectErrorEnvelope(res, "invalid_request")).error.errors![0].field;
    };
    expect(await refused({ format: "csv" })).toBe("/sheetId");
    expect(await refused({ format: "csv", sheetId: "s9" })).toBe("/sheetId");
    expect(await refused({ format: "xlsx", sheetId: "s1" })).toBe("/sheetId");
    expect(await refused({ format: "xlsx" })).toBe("/format");
    expect(await refused({ format: "pdf", sheetId: "s1" })).toBe("/format");
    expect(await refused(CSV, "x")).toBe("/assetId");
  });

  describe("the schema", () => {
    test("lists the route and every field of an export", () => {
      const paths = openapi.paths as Record<string, unknown>;
      expect(Object.keys(paths)).toContain("/v1/sheets/{assetId}/exports");
      expect([...openapi.components.schemas.OfficeExportView.required].sort()).toEqual(
        ["filename", "format", "id", "url", "urlExpiresAt"],
      );
    });
  });
});
