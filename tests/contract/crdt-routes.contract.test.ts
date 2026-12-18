// W4-3 acceptance for the document routes: the ticket route (behaviour 1), the state route (2), the
// upgrade checks of the document socket (3) and the ticket rules of the socket (4). Numbers in the test
// names are those behaviours. Written by the test worker before the build; do not edit to make them
// pass. The routes do not exist yet, so these fail with 404 until they do.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CORS_ORIGIN, EVIL_ORIGIN, WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, person } from "./org-fixtures.ts";
import {
  asResponse,
  expectErrorClose,
  openWith,
  rawUpgrade,
  ticketFor,
} from "./ws-fixtures.ts";
import {
  CRDT,
  createAsset,
  DocSocket,
  docOfState,
  docTicket,
  fetchState,
  joinWith,
  ownedDoc,
  sharedWith,
  trashAsset,
  xmlOf,
} from "./crdt-fixtures.ts";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Each refusal below is a 4xx that an unknown route also gives, so it first proves the route exists:
 * the same request with a valid Origin and no query upgrades.
 */
async function expectUpgradeAccepted(assetId: string): Promise<void> {
  expect((await rawUpgrade({ pathAndQuery: `${CRDT}/${assetId}/ws`, origins: [WEB_ORIGIN] })).status).toBe(101);
}

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("crdt-routes", (target) => {
  describe("1: POST /v1/crdt/{assetId}/ws-ticket", () => {
    test("1: no session is 401 unauthenticated", async () => {
      const { owner, asset } = await ownedDoc(target());
      await docTicket(target(), owner, asset.id);
      const res = await target().fetch(`${CRDT}/${asset.id}/ws-ticket`, { method: "POST", headers: { origin: WEB_ORIGIN } });
      await expectErrorEnvelope(res, "unauthenticated");
    });

    test("1: a session with a foreign, null or missing Origin is 403 permission_denied", async () => {
      const { owner, asset } = await ownedDoc(target());
      await docTicket(target(), owner, asset.id);
      for (const origin of [EVIL_ORIGIN, "null", undefined]) {
        const headers: Record<string, string> = { cookie: `achilles_session=${owner.cookie}` };
        if (origin !== undefined) headers.origin = origin;
        const res = await target().fetch(`${CRDT}/${asset.id}/ws-ticket`, { method: "POST", headers });
        await expectErrorEnvelope(res, "permission_denied");
      }
    });

    test("1: the owner gets 201 with the body shape of /v1/ws-ticket", async () => {
      const { owner, asset } = await ownedDoc(target());
      const res = await api(target(), "POST", `${CRDT}/${asset.id}/ws-ticket`, { cookie: owner.cookie });
      const body = await json<Record<string, unknown>>(res, 201);
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "ticket"]);
      expect(typeof body.ticket).toBe("string");
      expect((body.ticket as string).length).toBeGreaterThan(0);
      expect(body.expiresAt).toMatch(INSTANT);
    });

    test("1: a member with no grant, a missing asset and another organization's asset are 404 not_found", async () => {
      const { owner, asset } = await ownedDoc(target());
      await docTicket(target(), owner, asset.id);
      const stranger = await person(target(), "member", owner.orgId);
      const foreign = await ownedDoc(target());
      const cases = [
        { who: stranger, id: asset.id },
        { who: owner, id: Bun.randomUUIDv7() },
        { who: owner, id: foreign.asset.id },
      ];
      for (const { who, id } of cases) {
        await expectErrorEnvelope(await api(target(), "POST", `${CRDT}/${id}/ws-ticket`, { cookie: who.cookie }), "not_found");
      }
    });

    test("1: a trashed asset, and a sheet or a form asset, are 404 not_found even for the owner", async () => {
      const { owner, asset } = await ownedDoc(target());
      await docTicket(target(), owner, asset.id);
      await trashAsset(asset.id);
      await expectErrorEnvelope(await api(target(), "POST", `${CRDT}/${asset.id}/ws-ticket`, { cookie: owner.cookie }), "not_found");
      for (const kind of ["sheet", "form"] as const) {
        const other = await createAsset(target(), owner, kind);
        await expectErrorEnvelope(await api(target(), "POST", `${CRDT}/${other.id}/ws-ticket`, { cookie: owner.cookie }), "not_found");
      }
    });

    test("1: a viewer grant gets 201", async () => {
      const { owner, asset } = await ownedDoc(target());
      const viewer = await sharedWith(target(), owner, asset.id, "viewer");
      expect((await docTicket(target(), viewer, asset.id)).length).toBeGreaterThan(0);
    });
  });

  describe("2: GET /v1/crdt/{assetId}/state", () => {
    test("2: no session is 401 unauthenticated", async () => {
      const { owner, asset } = await ownedDoc(target());
      await fetchState(target(), owner, asset.id);
      const res = await target().fetch(`${CRDT}/${asset.id}/state`, { headers: { origin: WEB_ORIGIN } });
      await expectErrorEnvelope(res, "unauthenticated");
    });

    test("2: the same 404 not_found rule as the ticket route, for a stranger, a missing, foreign, trashed, sheet or form asset", async () => {
      const { owner, asset } = await ownedDoc(target());
      await fetchState(target(), owner, asset.id);
      const stranger = await person(target(), "member", owner.orgId);
      const foreign = await ownedDoc(target());
      const sheet = await createAsset(target(), owner, "sheet");
      const form = await createAsset(target(), owner, "form");
      const trashed = await createAsset(target(), owner, "doc");
      await trashAsset(trashed.id);
      const cases = [
        { who: stranger, id: asset.id },
        { who: owner, id: Bun.randomUUIDv7() },
        { who: owner, id: foreign.asset.id },
        { who: owner, id: trashed.id },
        { who: owner, id: sheet.id },
        { who: owner, id: form.id },
      ];
      for (const { who, id } of cases) {
        await expectErrorEnvelope(await api(target(), "GET", `${CRDT}/${id}/state`, { cookie: who.cookie }), "not_found");
      }
    });

    test("2: the owner gets 200 as an octet stream with no-store, an integer generation, and a state a fresh Y.Doc loads empty", async () => {
      const { owner, asset } = await ownedDoc(target());
      const res = await api(target(), "GET", `${CRDT}/${asset.id}/state`, { cookie: owner.cookie });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("achilles-crdt-generation")).toMatch(/^\d+$/);
      const doc = docOfState(new Uint8Array(await res.arrayBuffer()));
      expect(xmlOf(doc)).toBe("");
    });

    test("2: the state response exposes the generation header to the web Origin", async () => {
      const { owner, asset } = await ownedDoc(target());
      const res = await api(target(), "GET", `${CRDT}/${asset.id}/state`, { cookie: owner.cookie });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("achilles-crdt-generation");
    });

    test("2: a viewer may read the state: 200", async () => {
      const { owner, asset } = await ownedDoc(target());
      const viewer = await sharedWith(target(), owner, asset.id, "viewer");
      const state = await fetchState(target(), viewer, asset.id);
      expect(state.generation).toBeGreaterThanOrEqual(1);
    });
  });

  describe("3: GET /v1/crdt/{assetId}/ws upgrade checks", () => {
    test("3: a ticket or token in the query is 400 invalid_request, even with an allowed Origin", async () => {
      const { asset } = await ownedDoc(target());
      await expectUpgradeAccepted(asset.id);
      for (const query of ["?ticket=abc", "?token=abc", "?a=1&ticket="]) {
        const res = await rawUpgrade({ pathAndQuery: `${CRDT}/${asset.id}/ws${query}`, origins: [WEB_ORIGIN] });
        await expectErrorEnvelope(asResponse(res), "invalid_request");
      }
    });

    test("3: a missing, null, foreign or repeated Origin is 403 permission_denied", async () => {
      const { asset } = await ownedDoc(target());
      await expectUpgradeAccepted(asset.id);
      for (const origins of [[], ["null"], [EVIL_ORIGIN], [WEB_ORIGIN, CORS_ORIGIN]]) {
        const res = await rawUpgrade({ pathAndQuery: `${CRDT}/${asset.id}/ws`, origins });
        await expectErrorEnvelope(asResponse(res), "permission_denied");
      }
    });

    test("3: the origin comparison ignores ASCII case", async () => {
      const { asset } = await ownedDoc(target());
      const res = await rawUpgrade({ pathAndQuery: `${CRDT}/${asset.id}/ws`, origins: [WEB_ORIGIN.toUpperCase()] });
      expect(res.status).toBe(101);
    });

    test("3: a plain GET that is not an upgrade is 400 invalid_request", async () => {
      const { asset } = await ownedDoc(target());
      await expectUpgradeAccepted(asset.id);
      const res = await rawUpgrade({ pathAndQuery: `${CRDT}/${asset.id}/ws`, origins: [WEB_ORIGIN], upgrade: false });
      await expectErrorEnvelope(asResponse(res), "invalid_request");
    });
  });

  describe("4: the document socket's ticket rules", () => {
    test("4: an unknown ticket is 4401", async () => {
      const { asset } = await ownedDoc(target());
      const socket = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
      await socket.opened;
      socket.auth("A".repeat(43));
      await socket.expectClose(4401);
    });

    test("4: a ticket is single use: its second redemption is 4401", async () => {
      const { owner, asset } = await ownedDoc(target());
      const ticket = await docTicket(target(), owner, asset.id);
      const { generation } = await fetchState(target(), owner, asset.id);
      const first = await joinWith(target(), asset.id, ticket, generation);
      const second = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
      await second.opened;
      second.auth(ticket);
      await second.expectClose(4401);
      first.socket.close();
    });

    test("4: a ticket issued for another asset is 4401", async () => {
      const { owner, asset } = await ownedDoc(target());
      const other = await createAsset(target(), owner, "doc", "Other plan");
      const ticket = await docTicket(target(), owner, asset.id);
      const socket = new DocSocket(`${CRDT}/${other.id}/ws`, WEB_ORIGIN, target().openSocket);
      await socket.opened;
      socket.auth(ticket);
      await socket.expectClose(4401);
    });

    test("4: a gateway ticket from POST /v1/ws-ticket is 4401 on the document socket", async () => {
      const { owner, asset } = await ownedDoc(target());
      const gateway = await ticketFor(target(), owner);
      const socket = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
      await socket.opened;
      socket.auth(gateway);
      await socket.expectClose(4401);
    });

    test("4: a document ticket on /v1/ws is refused as any invalid ticket is", async () => {
      const { owner, asset } = await ownedDoc(target());
      const ticket = await docTicket(target(), owner, asset.id);
      const socket = await openWith(ticket, WEB_ORIGIN, target().openSocket);
      await expectErrorClose(socket, "unauthenticated", 4401);
    });
  });
});
