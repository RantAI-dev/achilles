// Contract for Office import on the demo door. The browser demo does not build import: it lists no
// `office.import` capability and answers the import routes as unknown, so the screen can only say
// that a server is needed. Written by the lead before the build; do not edit to make it pass. The
// server side of the same routes has its own file, which arrives with the routes.
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";

import type { ContractFetch, ContractFixtures, ContractTarget } from "./harness.ts";
import { expectErrorEnvelope } from "./harness.ts";
import { api, json, person } from "./org-fixtures.ts";

// Each test signs a person in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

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

test("the demo door lists no office.import capability", async () => {
  const member = await person(demo, "member");
  const me = await json<{ capabilities: string[] }>(await api(demo, "GET", "/v1/auth/me", { cookie: member.cookie }), 200);
  expect(me.capabilities).toContain("workspace");
  expect(me.capabilities).not.toContain("office.import");
});

test("the demo door has no import routes", async () => {
  const member = await person(demo, "member");
  const id = Bun.randomUUIDv7();
  const start = { blobId: id, format: "docx", title: "Meeting notes", spaceId: null };

  await expectErrorEnvelope(await api(demo, "POST", "/v1/office/imports", { cookie: member.cookie, body: start }), "not_found");
  await expectErrorEnvelope(await api(demo, "GET", `/v1/office/imports/${id}`, { cookie: member.cookie }), "not_found");
  await expectErrorEnvelope(
    await api(demo, "POST", `/v1/office/imports/${id}/cancel`, { cookie: member.cookie }),
    "not_found",
  );
});
