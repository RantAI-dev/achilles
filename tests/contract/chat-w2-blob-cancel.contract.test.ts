// W2-1 acceptance (PR1): cancelling a pending upload with DELETE /v1/blobs/{id} (plan behaviour 12).
// Error statuses match the existing blob routes: another org is 404, the same org without the owner
// grant is 403. Runs on the server and the demo transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { EVIL_ORIGIN, freshIp } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { pendingBlob, readyBlob, rows } from "./chat-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  const cancel = (who: Person, id: string) => api(target(), "DELETE", `/v1/blobs/${id}`, { cookie: who.cookie });

  test("C1: the uploader cancels a pending blob; afterwards get and complete are 404", async () => {
    const org = await orgWithRoles(target());
    for (const who of [org.member, org.guest]) {
      const id = await pendingBlob(target(), who);
      const res = await cancel(who, id);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      await expectErrorEnvelope(await api(target(), "GET", `/v1/blobs/${id}`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `/v1/blobs/${id}/complete`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await cancel(who, id), "not_found");
    }
  });

  test("C2: a ready blob nothing references cancels at once, keeps its row, and repeats as success (W4-41)", async () => {
    const org = await orgWithRoles(target());
    const blob = await readyBlob(target(), org.member);
    expect((await cancel(org.member, blob.id)).status).toBe(204);
    const got = await api(target(), "GET", `/v1/blobs/${blob.id}`, { cookie: org.member.cookie });
    expect(got.status).toBe(200);
    expect(((await got.json()) as { blob: { status: string } }).blob.status).toBe("ready");
    expect((await cancel(org.member, blob.id)).status).toBe(204);
  });

  test("C3: same org without the owner grant is 403, another org and an unknown id are 404", async () => {
    const org = await orgWithRoles(target());
    const id = await pendingBlob(target(), org.member);
    for (const peer of [org.owner, org.admin, org.guest]) {
      await expectErrorEnvelope(await cancel(peer, id), "permission_denied");
    }
    const stranger = await person(target(), "owner");
    await expectErrorEnvelope(await cancel(stranger, id), "not_found");
    await expectErrorEnvelope(await cancel(org.member, Bun.randomUUIDv7()), "not_found");
    expect((await cancel(org.member, id)).status).toBe(204);

    // The same answers hold for a ready blob (W4-41).
    const ready = await readyBlob(target(), org.member);
    await expectErrorEnvelope(await cancel(org.owner, ready.id), "permission_denied");
    await expectErrorEnvelope(await cancel(stranger, ready.id), "not_found");
    expect((await cancel(org.member, ready.id)).status).toBe(204);
  });

  test("C4: a bad Origin is 403 and a malformed id is 400", async () => {
    const org = await orgWithRoles(target());
    const id = await pendingBlob(target(), org.member);
    const evil = await target().fetch(`/v1/blobs/${id}`, {
      method: "DELETE",
      headers: { origin: EVIL_ORIGIN, cookie: `achilles_session=${org.member.cookie}`, "x-forwarded-for": freshIp() },
    });
    expect(evil.status).toBe(403);
    await expectErrorEnvelope(await cancel(org.member, "not-a-uuid"), "invalid_request");
    expect((await cancel(org.member, id)).status).toBe(204);
  });

  test("C5 (server): cancelling removes the row and its grants and writes blob.cancelled", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const id = await pendingBlob(target(), org.member);
    expect((await cancel(org.member, id)).status).toBe(204);
    expect(await rows("SELECT 1 FROM blobs WHERE id = $1", id)).toEqual([]);
    expect(await rows("SELECT 1 FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1", id)).toEqual([]);
    const audits = await rows<{ action: string }>(
      "SELECT action FROM audit_logs WHERE object_id = $1 AND action = 'blob.cancelled'",
      id,
    );
    expect(audits).toHaveLength(1);
  });
});
