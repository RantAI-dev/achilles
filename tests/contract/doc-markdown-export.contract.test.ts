// Acceptance: the Markdown export of a Doc. Written before the build; do not edit to make the suite pass.
// The demo stores no document content, so what a document turns into is tested in Rust.
import { expect, test } from "bun:test";

import { createAsset, grant, type GrantRole } from "./crdt-fixtures.ts";
import { send } from "./doc-comments-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

describeContract("workspace-sharing", (target) => {
  const exported = (who: Person | undefined, assetId: string): Promise<Response> =>
    send(target(), who, "GET", `/v1/docs/${assetId}/markdown`);

  async function ownDoc(): Promise<{ owner: Person; assetId: string }> {
    const owner = await person(target(), "member", await target().fixtures.createOrg());
    return { owner, assetId: (await createAsset(target(), owner, "doc", "Launch plan")).id };
  }

  test("an empty Doc downloads as a Markdown file named after it and never cached", async () => {
    const { owner, assetId } = await ownDoc();

    const res = await exported(owner, assetId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const disposition = res.headers.get("content-disposition") ?? "";
    expect(disposition.startsWith("attachment;")).toBe(true);
    expect(disposition).toContain('filename="Launch plan.md"');
    expect((await res.text()).trim()).toBe("");
  });

  test("a viewer and a guest with a grant may export", async () => {
    const { owner, assetId } = await ownDoc();
    const readers: [Person, GrantRole][] = [
      [await person(target(), "member", owner.orgId), "viewer"],
      [await person(target(), "guest", owner.orgId), "viewer"],
    ];
    for (const [reader, role] of readers) {
      await grant(target(), owner, assetId, reader, role);
      expect((await exported(reader, assetId)).status).toBe(200);
    }
  });

  test("no session is 401, and everything that is not a Doc the caller can view is the same 404", async () => {
    const { owner, assetId } = await ownDoc();
    const colleague = await person(target(), "member", owner.orgId);
    const foreigner = await person(target(), "owner", await target().fixtures.createOrg());
    const sheet = (await createAsset(target(), owner, "sheet", "Budget")).id;
    const trashed = (await createAsset(target(), owner, "doc", "Old notes")).id;
    await trashAsset(target(), trashed);
    // The route exists: without this, a missing route would answer every case below.
    expect((await exported(owner, assetId)).status).toBe(200);

    await expectErrorEnvelope(await exported(undefined, assetId), "unauthenticated");
    const hidden: [Person, string][] = [
      [colleague, assetId],
      [foreigner, assetId],
      [owner, sheet],
      [owner, trashed],
      [owner, Bun.randomUUIDv7()],
    ];
    for (const [who, id] of hidden) await expectErrorEnvelope(await exported(who, id), "not_found");
  });
});
