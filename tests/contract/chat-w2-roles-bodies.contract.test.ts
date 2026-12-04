// W2-9 acceptance: request bodies of the role routes are parsed the same way on the server and the
// demo transport: the nil UUID is a malformed id, and only a body with no bytes counts as absent.
// Written by the lead after the lead-class review; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, orgWithRoles } from "./org-fixtures.ts";
import { createChannel } from "./chat-fixtures.ts";

setDefaultTimeout(60_000);

const NIL = "00000000-0000-0000-0000-000000000000";

describeContract("chat", (target) => {
  test("B1: the nil UUID as a transfer or leave successor is 400 invalid_request", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.member.userId]);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/conversations/${room.id}/transfer-ownership`, { cookie: org.owner.cookie, body: { userId: NIL } }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/conversations/${room.id}/leave`, { cookie: org.owner.cookie, body: { transferTo: NIL } }),
      "invalid_request",
    );
  });

  test("B2: a leave body of only whitespace is a JSON error, not an empty body", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.member.userId]);
    const res = await target().fetch(`/v1/conversations/${room.id}/leave`, {
      method: "POST",
      headers: {
        origin: WEB_ORIGIN,
        cookie: `achilles_session=${org.member.cookie}`,
        "x-forwarded-for": freshIp(),
        "content-type": "application/json",
      },
      body: "   ",
    });
    await expectErrorEnvelope(res, "invalid_request");
    // The member is still in the room.
    const page = await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: org.member.cookie });
    expect(page.status).toBe(200);
  });
});
