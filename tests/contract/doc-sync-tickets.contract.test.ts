// The document ticket route and what its tickets open, on the server and the demo. crdt-routes
// proves most of this on the server alone; here both doors answer the same questions.
import { expect, setDefaultTimeout, test } from "bun:test";

import {
  ASSETS,
  CRDT,
  createAsset,
  DocSocket,
  docTicket,
  ownedDoc,
  sharedWith,
  TAG,
} from "./crdt-fixtures.ts";
import { DOC_SYNC, refused } from "./doc-sync-doors.ts";
import { CORS_ORIGIN, EVIL_ORIGIN, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { expectErrorClose, openWith, Socket, ticketFor } from "./ws-fixtures.ts";

setDefaultTimeout(30_000);

const ticketPath = (assetId: string) => `${CRDT}/${assetId}/ws-ticket`;

async function docSocket(target: ContractTarget, assetId: string, origin = WEB_ORIGIN): Promise<DocSocket> {
  const socket = new DocSocket(`${CRDT}/${assetId}/ws`, origin, target.openSocket);
  await socket.opened;
  return socket;
}

/** Sends `ticket` to a document socket and expects it to be refused. */
async function expectTicketRefused(target: ContractTarget, assetId: string, ticket: string, origin = WEB_ORIGIN): Promise<void> {
  const socket = await docSocket(target, assetId, origin);
  socket.auth(ticket);
  await refused(socket, 4401, "unauthenticated");
}

/** Sends `ticket` to a document socket, says HELLO of generation 1 and expects SYNC. */
async function expectTicketOpens(target: ContractTarget, assetId: string, ticket: string): Promise<void> {
  const socket = await docSocket(target, assetId);
  socket.auth(ticket);
  socket.hello(1, Uint8Array.of(0));
  await socket.next(TAG.SYNC);
  socket.close();
}

describeContract(DOC_SYNC, (target) => {
  // Item 1.
  test("everyone who may view a document gets a ticket that is not cached", async () => {
    const { owner, asset } = await ownedDoc(target());
    const people: Person[] = [owner];
    for (const role of ["viewer", "commenter", "editor"] as const) people.push(await sharedWith(target(), owner, asset.id, role));
    for (const who of people) {
      const before = Date.now();
      const res = await api(target(), "POST", ticketPath(asset.id), { cookie: who.cookie });
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await json<{ ticket: string; expiresAt: string }>(res, 201);
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "ticket"]);
      expect(body.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // Thirty seconds, with a few for the two clocks and a slow machine.
      expect(Date.parse(body.expiresAt) - before).toBeGreaterThan(25_000);
      expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThan(35_000);
      await expectTicketOpens(target(), asset.id, body.ticket);
    }
  });

  // Item 2.
  test("no session is unauthenticated, and a session from a foreign, null or missing origin is not permitted", async () => {
    const { owner, asset } = await ownedDoc(target());
    await docTicket(target(), owner, asset.id);
    const anonymous = await target().fetch(ticketPath(asset.id), { method: "POST", headers: { origin: WEB_ORIGIN } });
    await expectErrorEnvelope(anonymous, "unauthenticated");
    for (const origin of [EVIL_ORIGIN, "null", undefined]) {
      const headers: Record<string, string> = { cookie: `achilles_session=${owner.cookie}` };
      if (origin !== undefined) headers.origin = origin;
      const res = await target().fetch(ticketPath(asset.id), { method: "POST", headers });
      await expectErrorEnvelope(res, "permission_denied");
    }
  });

  // Item 3.
  test("no access, an unknown id, another organization, the trash, a slide and a form are all not found", async () => {
    const { owner, asset } = await ownedDoc(target());
    await docTicket(target(), owner, asset.id);
    const colleague = await person(target(), "member", owner.orgId);
    const foreign = await ownedDoc(target());
    const trashed = await createAsset(target(), owner, "doc", "Old roadmap");
    await json(await api(target(), "POST", `${ASSETS}/${trashed.id}/trash`, { cookie: owner.cookie }), 200);
    const slide = await createAsset(target(), owner, "slide", "Kickoff");
    const form = await createAsset(target(), owner, "form", "Signup");
    const cases: [string, Person, string][] = [
      ["a colleague without a grant", colleague, asset.id],
      ["an unknown id", owner, Bun.randomUUIDv7()],
      ["another organization's document", owner, foreign.asset.id],
      ["a trashed document", owner, trashed.id],
      ["a slide", owner, slide.id],
      ["a form", owner, form.id],
    ];
    for (const [name, who, id] of cases) {
      const res = await api(target(), "POST", ticketPath(id), { cookie: who.cookie });
      expect([name, res.status]).toEqual([name, 404]);
      await expectErrorEnvelope(res, "not_found");
    }
    const malformed = await api(target(), "POST", ticketPath("roadmap"), { cookie: owner.cookie });
    await expectErrorEnvelope(malformed, "invalid_request");
  });

  // Item 4.
  test("a document ticket works once", async () => {
    const { owner, asset } = await ownedDoc(target());
    const ticket = await docTicket(target(), owner, asset.id);
    await expectTicketOpens(target(), asset.id, ticket);
    await expectTicketRefused(target(), asset.id, ticket);
  });

  test("a ticket of one document does not open another, and is used up", async () => {
    const { owner, asset } = await ownedDoc(target());
    const other = await createAsset(target(), owner, "doc", "Hiring plan");
    const ticket = await docTicket(target(), owner, asset.id);
    await expectTicketRefused(target(), other.id, ticket);
    await expectTicketRefused(target(), asset.id, ticket);
    await expectTicketOpens(target(), asset.id, await docTicket(target(), owner, asset.id));
  });

  test("a ticket taken from one origin does not work from another, and is used up", async () => {
    const { owner, asset } = await ownedDoc(target());
    const ticket = await docTicket(target(), owner, asset.id);
    await expectTicketRefused(target(), asset.id, ticket, CORS_ORIGIN);
    await expectTicketRefused(target(), asset.id, ticket);
  });

  test("a document ticket does not open /v1/ws, and is used up", async () => {
    const { owner, asset } = await ownedDoc(target());
    const ticket = await docTicket(target(), owner, asset.id);
    const gateway = new Socket(WEB_ORIGIN, "/v1/ws", target().openSocket);
    await gateway.opened;
    gateway.send({ type: "auth", ticket });
    await expectErrorClose(gateway, "unauthenticated", 4401);
    await expectTicketRefused(target(), asset.id, ticket);
  });

  test("a ticket of /v1/ws does not open a document, and is used up", async () => {
    const { owner, asset } = await ownedDoc(target());
    const ticket = await ticketFor(target(), owner);
    await expectTicketRefused(target(), asset.id, ticket);
    const gateway = await openWith(ticket, WEB_ORIGIN, target().openSocket);
    await expectErrorClose(gateway, "unauthenticated", 4401);
  });
});
