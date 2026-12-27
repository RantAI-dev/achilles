// Acceptance: the Word export of a Doc. Written before the build; do not edit to make the suite pass.
// The demo stores no document content and builds no export: it lists no `docs.export` capability and
// answers the route as unknown. What a document turns into is tested in Rust.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { createAsset, grant, type GrantRole } from "./crdt-fixtures.ts";
import { send } from "./doc-comments-fixtures.ts";
import {
  type ContractFetch,
  type ContractFixtures,
  type ContractTarget,
  describeContract,
  expectErrorEnvelope,
} from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

interface Export {
  id: string;
  format: string;
  filename: string;
  url: string;
  urlExpiresAt: string;
  dropped?: { feature: string; count: number }[];
}

const route = (assetId: string): string => `/v1/docs/${assetId}/exports`;
const DOCX = { format: "docx" };

async function capabilities(target: ContractTarget, who: Person): Promise<string[]> {
  const res = await api(target, "GET", "/v1/auth/me", { cookie: who.cookie });
  return (await json<{ capabilities: string[] }>(res, 200)).capabilities;
}

async function ownDoc(target: ContractTarget): Promise<{ owner: Person; assetId: string }> {
  const owner = await person(target, "member", await target.fixtures.createOrg());
  return { owner, assetId: (await createAsset(target, owner, "doc", "Launch plan")).id };
}

describeContract("docs export", (target) => {
  const exported = (who: Person | undefined, assetId: string, body: unknown = DOCX): Promise<Response> =>
    send(target(), who, "POST", route(assetId), body);

  test("the server lists docs.export and the route", async () => {
    const { owner } = await ownDoc(target());
    expect(await capabilities(target(), owner)).toContain("docs.export");
    expect(Object.keys(openapi.paths)).toContain("/v1/docs/{assetId}/exports");
  });

  test("an empty Doc exports as a Word file named after it, behind a link", async () => {
    const { owner, assetId } = await ownDoc(target());

    const answer = await json<Export>(await exported(owner, assetId), 201);
    expect(answer.format).toBe("docx");
    expect(answer.filename).toBe("Launch plan.docx");
    expect(answer.id.length).toBeGreaterThan(0);
    expect(answer.urlExpiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Nothing was left out, so the list is not there.
    expect("dropped" in answer).toBe(false);

    const file = await target().external(answer.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition") ?? "").toStartWith("attachment;");
    // A .docx is a ZIP archive.
    expect([...new Uint8Array(await file.arrayBuffer()).subarray(0, 2)]).toEqual([0x50, 0x4b]);
  });

  test("a viewer and a guest with a grant may export", async () => {
    const { owner, assetId } = await ownDoc(target());
    const readers: [Person, GrantRole][] = [
      [await person(target(), "member", owner.orgId), "viewer"],
      [await person(target(), "guest", owner.orgId), "viewer"],
    ];
    for (const [reader, role] of readers) {
      await grant(target(), owner, assetId, reader, role);
      expect((await exported(reader, assetId)).status).toBe(201);
    }
  });

  test("no session is 401, and everything that is not a Doc the caller can view is the same 404", async () => {
    const { owner, assetId } = await ownDoc(target());
    const colleague = await person(target(), "member", owner.orgId);
    const guest = await person(target(), "guest", owner.orgId);
    const foreigner = await person(target(), "owner", await target().fixtures.createOrg());
    const sheet = (await createAsset(target(), owner, "sheet", "Budget")).id;
    const trashed = (await createAsset(target(), owner, "doc", "Old notes")).id;
    await trashAsset(target(), trashed);
    // The route exists: without this, a missing route would answer every case below.
    expect((await exported(owner, assetId)).status).toBe(201);

    await expectErrorEnvelope(await exported(undefined, assetId), "unauthenticated");
    const hidden: [Person, string][] = [
      [colleague, assetId],
      [guest, assetId],
      [foreigner, assetId],
      [owner, sheet],
      [owner, trashed],
      [owner, Bun.randomUUIDv7()],
    ];
    for (const [who, id] of hidden) await expectErrorEnvelope(await exported(who, id), "not_found");
  });

  test("any format but docx is refused by its field", async () => {
    const { owner, assetId } = await ownDoc(target());
    for (const body of [{ format: "pdf" }, { format: "xlsx" }, {}]) {
      const refused = await json<{ error: { code: string; errors: { field: string }[] } }>(
        await exported(owner, assetId, body),
        400,
      );
      expect(refused.error.code).toBe("invalid_request");
      expect(refused.error.errors[0].field).toBe("/format");
    }
    expect((await exported(owner, assetId, { format: "docx", sheetId: "s1" })).status).toBe(400);
  });
});

describe("docs export (demo door)", () => {
  let demo: ContractTarget;

  beforeAll(async () => {
    const transport = await import("../../apps/web/src/demo/transport.ts");
    const fetch = transport.contractFetch as ContractFetch;
    demo = {
      name: "demo",
      fetch,
      fixtures: transport.contractFixtures as unknown as ContractFixtures,
      external: fetch,
      openSocket: (url, headers) => new transport.contractSocket(url, { headers }) as unknown as WebSocket,
    };
  });

  test("lists no docs.export capability and has no export route", async () => {
    const { owner, assetId } = await ownDoc(demo);
    expect(await capabilities(demo, owner)).not.toContain("docs.export");
    await expectErrorEnvelope(await send(demo, owner, "POST", route(assetId), DOCX), "not_found");
  });
});
