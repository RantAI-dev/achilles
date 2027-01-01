// Acceptance for the document version routes, on both doors: access, list, naming a kept version and
// naming the live state. Numbers in the test names are the behaviours of the plan. Written before the
// build; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { EVIL_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditRows, json, type Person, person } from "./org-fixtures.ts";
import { ASSETS, createAsset, FIXTURE_DISPLAY_NAME, ownedDoc, sharedWith } from "./crdt-fixtures.ts";
import { contentOf, editText, fieldsOf, joinAndWrite, listVersions, nameLive, type Version, versionsPath, write } from "./crdt-versions-fixtures.ts";
import { createAssetAs, editSpace, SPACES_PATH } from "./workspace-files-fixtures.ts";
import { type Asset, oldAsset, syncOrgTuples, trashAsset } from "./workspace-fixtures.ts";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const VERSION_KEYS = ["createdAt", "id", "isCurrent", "kind", "name", "namedBy"];

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("docs.versions", (target) => {
  /** One request per 1a route, against `assetId` and `versionId`. */
  const requests = (who: Person | null, assetId: string, versionId: string) => {
    const cookie = who === null ? undefined : who.cookie;
    return [
      () => api(target(), "GET", versionsPath(assetId), { cookie }),
      () => api(target(), "POST", versionsPath(assetId), { cookie, body: { name: "Draft" } }),
      () => api(target(), "PATCH", `${versionsPath(assetId)}/${versionId}`, { cookie, body: { name: "Draft" } }),
    ];
  };

  describe("access", () => {
    test("1: no session is 401 on every route", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
      for (const send of requests(null, asset.id, id)) await expectErrorEnvelope(await send(), "unauthenticated");
    });

    test("1: a mutation with a foreign or missing Origin is 403 and writes nothing", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
      for (const origin of [EVIL_ORIGIN, undefined]) {
        for (const [method, path] of [["POST", versionsPath(asset.id)], ["PATCH", `${versionsPath(asset.id)}/${id}`]]) {
          const headers: Record<string, string> = { cookie: `achilles_session=${owner.cookie}`, "content-type": "application/json" };
          if (origin !== undefined) headers.origin = origin;
          const res = await target().fetch(path, { method, headers, body: JSON.stringify({ name: "Stolen" }) });
          await expectErrorEnvelope(res, "permission_denied");
        }
      }
      expect((await listVersions(target(), owner, asset.id)).data.map((v) => v.name)).toEqual(["Kickoff"]);
    });

    test("2: a malformed asset id or version id is 400 on its own path field", async () => {
      const { owner, asset } = await ownedDoc(target());
      const badAsset = await api(target(), "GET", versionsPath("not-a-uuid"), { cookie: owner.cookie });
      expect(fieldsOf(await expectErrorEnvelope(badAsset, "invalid_request"))).toEqual(["/assetId"]);
      const badVersion = await api(target(), "PATCH", `${versionsPath(asset.id)}/not-a-uuid`, { cookie: owner.cookie, body: { name: "Draft" } });
      expect(fieldsOf(await expectErrorEnvelope(badVersion, "invalid_request"))).toEqual(["/versionId"]);
      const both = await api(target(), "PATCH", `${versionsPath("neither")}/not-a-uuid`, { cookie: owner.cookie, body: { name: "Draft" } });
      expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request"))).toEqual(["/assetId", "/versionId"]);
    });

    test("3: a stranger, a missing, foreign, trashed, base or form asset is 404 on every route", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
      const stranger = await person(target(), "member", owner.orgId);
      const foreign = await ownedDoc(target());
      const base = await createAsset(target(), owner, "base");
      const form = await createAsset(target(), owner, "form");
      const trashed = await createAsset(target(), owner, "doc");
      await trashAsset(target(), trashed.id);
      const cases = [
        { who: stranger, assetId: asset.id },
        { who: owner, assetId: Bun.randomUUIDv7() },
        { who: owner, assetId: foreign.asset.id },
        { who: owner, assetId: trashed.id },
        { who: owner, assetId: base.id },
        { who: owner, assetId: form.id },
      ];
      for (const { who, assetId } of cases) {
        for (const send of requests(who, assetId, id)) await expectErrorEnvelope(await send(), "not_found");
      }
    });

    test("3: a viewer and a commenter are 403 on every route, an editor is served", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
      for (const role of ["viewer", "commenter"] as const) {
        const who = await sharedWith(target(), owner, asset.id, role);
        for (const send of requests(who, asset.id, id)) await expectErrorEnvelope(await send(), "permission_denied");
      }
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      expect((await listVersions(target(), editor, asset.id)).data.map((v) => v.id)).toEqual([id]);
    });

    test("22: the owner of a document in a Space that became view-only loses the history, and canRename says so", async () => {
      const admin = await person(target(), "owner");
      const writer = await person(target(), "member", admin.orgId);
      await syncOrgTuples(target(), admin.orgId);
      const space = await editSpace(target(), admin);
      const asset = await oldAsset(target(), writer, "doc", "Launch plan", space.id);
      const { id } = await nameLive(target(), writer, asset.id, "Kickoff");
      const access = async () => (await json<Asset>(await api(target(), "GET", `${ASSETS}/${asset.id}`, { cookie: writer.cookie }), 200)).access;
      expect(await access()).toMatchObject({ role: "owner", canRename: true });
      await json(await api(target(), "PATCH", `${SPACES_PATH}/${space.id}`, { cookie: admin.cookie, body: { defaultAccess: "view" } }), 200);
      expect(await access()).toMatchObject({ role: "owner", canRename: false });
      for (const send of requests(writer, asset.id, id)) await expectErrorEnvelope(await send(), "permission_denied");
    });
  });

  describe("list", () => {
    test("5, 8: a document nobody edited has an empty list at generation 1", async () => {
      const { owner, asset } = await ownedDoc(target());
      expect(await listVersions(target(), owner, asset.id)).toEqual({ data: [], nextCursor: null, generation: 1 });
    });

    test("5, 6: newest first, with the exact row shape", async () => {
      const { owner, asset } = await ownedDoc(target());
      await editText(target(), owner, asset.id, "Goals for the quarter");
      const first = await nameLive(target(), owner, asset.id, "First draft");
      await editText(target(), owner, asset.id, "Budget");
      const second = await nameLive(target(), owner, asset.id, "Sent to finance");
      const { data } = await listVersions(target(), owner, asset.id);
      expect(data.map((v) => v.id)).toEqual([second.id, first.id]);
      for (const version of data) {
        expect(Object.keys(version).sort()).toEqual(VERSION_KEYS);
        expect(version.kind).toBe("named");
        expect(version.namedBy).toEqual({ id: owner.userId, displayName: FIXTURE_DISPLAY_NAME });
        expect(version.createdAt).toMatch(INSTANT);
      }
    });

    test("5: pages by cursor without a gap or a repeat", async () => {
      const { owner, asset } = await ownedDoc(target());
      const made: string[] = [];
      for (const name of ["One", "Two", "Three", "Four", "Five"]) made.unshift((await nameLive(target(), owner, asset.id, name)).id);
      const seen: string[] = [];
      let query = "?limit=2";
      const sizes: number[] = [];
      for (;;) {
        const page = await listVersions(target(), owner, asset.id, query);
        sizes.push(page.data.length);
        seen.push(...page.data.map((v) => v.id));
        if (page.nextCursor === null) break;
        query = `?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`;
      }
      expect(seen).toEqual(made);
      expect(sizes).toEqual([2, 2, 1]);
    });

    test("5: a limit of zero, below zero or not a number is 400 on /limit, a broken cursor on /cursor, 500 is lowered", async () => {
      const { owner, asset } = await ownedDoc(target());
      for (const limit of ["0", "-1", "ten"]) {
        const res = await api(target(), "GET", `${versionsPath(asset.id)}?limit=${limit}`, { cookie: owner.cookie });
        expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/limit"]);
      }
      const broken = await api(target(), "GET", `${versionsPath(asset.id)}?cursor=not-a-cursor`, { cookie: owner.cookie });
      expect(fieldsOf(await expectErrorEnvelope(broken, "invalid_request"))).toEqual(["/cursor"]);
      const both = await api(target(), "GET", `${versionsPath(asset.id)}?limit=0&cursor=not-a-cursor`, { cookie: owner.cookie });
      expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request"))).toEqual(["/limit", "/cursor"]);
      expect((await listVersions(target(), owner, asset.id, "?limit=500")).data).toEqual([]);
    });

    test("7: the current version stops being current when an edit is pending", async () => {
      const { owner, asset } = await ownedDoc(target());
      await editText(target(), owner, asset.id, "Goals");
      const named = await nameLive(target(), owner, asset.id, "First draft");
      expect(named.isCurrent).toBe(true);
      expect((await listVersions(target(), owner, asset.id)).data.filter((v) => v.isCurrent).map((v) => v.id)).toEqual([named.id]);
      await editText(target(), owner, asset.id, "Budget");
      expect((await listVersions(target(), owner, asset.id)).data.some((v) => v.isCurrent)).toBe(false);
    });
  });

  describe("name a kept version", () => {
    test("9, 10: a rename trims the name, keeps the id and records who did it", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "First draft");
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const res = await api(target(), "PATCH", `${versionsPath(asset.id)}/${id}`, { cookie: editor.cookie, body: { name: "  Signed off  " } });
      const renamed = await json<Version>(res, 200);
      expect(renamed).toMatchObject({ id, kind: "named", name: "Signed off", isCurrent: true });
      expect(renamed.namedBy?.id).toBe(editor.userId);
      expect((await listVersions(target(), owner, asset.id)).data).toEqual([renamed]);
    });

    test("9: an empty, blank, 121-character, control-character, wrongly typed or missing name, and an unknown field, are 400 on both routes", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "a".repeat(120));
      const routes = [["POST", versionsPath(asset.id)], ["PATCH", `${versionsPath(asset.id)}/${id}`]] as const;
      for (const [method, path] of routes) {
        for (const name of ["", "   ", "a".repeat(121), "line\nbreak", "bell\u0007", 123, null, undefined]) {
          const res = await api(target(), method, path, { cookie: owner.cookie, body: { name } });
          expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/name"]);
        }
        const extra = await api(target(), method, path, { cookie: owner.cookie, body: { name: "Draft", kind: "checkpoint" } });
        await expectErrorEnvelope(extra, "invalid_request");
      }
      expect((await listVersions(target(), owner, asset.id)).data.map((v) => v.name)).toEqual(["a".repeat(120)]);
    });

    test("11: a version that does not exist, or belongs to another document, is 404", async () => {
      const { owner, asset } = await ownedDoc(target());
      const other = await createAsset(target(), owner, "doc", "Other plan");
      const elsewhere = await nameLive(target(), owner, other.id, "Elsewhere");
      for (const id of [Bun.randomUUIDv7(), elsewhere.id]) {
        const res = await api(target(), "PATCH", `${versionsPath(asset.id)}/${id}`, { cookie: owner.cookie, body: { name: "Draft" } });
        await expectErrorEnvelope(res, "not_found");
      }
      expect((await listVersions(target(), owner, other.id)).data.map((v) => v.name)).toEqual(["Elsewhere"]);
    });
  });

  describe("name the live state", () => {
    test("12: naming a version and reading its content keep connected editors connected", async () => {
      const { owner, asset } = await ownedDoc(target());
      const joined = await joinAndWrite(target(), owner, asset.id, "Goals");
      const { id } = await nameLive(target(), owner, asset.id, "First draft");
      await write(joined, "Budget");
      const read = await api(target(), "GET", `${versionsPath(asset.id)}/${id}/state`, { cookie: owner.cookie });
      expect(read.status).toBe(200);
      await write(joined, "Hiring");
      expect((await listVersions(target(), owner, asset.id)).generation).toBe(joined.generation);
      joined.socket.close();
    });

    test("12: naming changes no content and no generation", async () => {
      const { owner, asset } = await ownedDoc(target());
      await editText(target(), owner, asset.id, "Goals");
      const before = await contentOf(target(), owner, asset.id);
      await nameLive(target(), owner, asset.id, "First draft");
      expect(await contentOf(target(), owner, asset.id)).toBe(before);
      await editText(target(), owner, asset.id, "Budget");
      expect(await contentOf(target(), owner, asset.id)).toContain("Budget");
      expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
    });

    test("14: two names for one state are two versions, and the first name stays", async () => {
      const { owner, asset } = await ownedDoc(target());
      await editText(target(), owner, asset.id, "Goals");
      const a = await nameLive(target(), owner, asset.id, "Draft for legal");
      const b = await nameLive(target(), owner, asset.id, "Draft for finance");
      expect(b.id).not.toBe(a.id);
      const { data } = await listVersions(target(), owner, asset.id);
      expect(data.map((v) => [v.name, v.isCurrent])).toEqual([["Draft for finance", true], ["Draft for legal", false]]);
    });

    test("14, 25: the same name again is a second version, and each naming is audited on the asset", async () => {
      const { owner, asset } = await ownedDoc(target());
      const first = await nameLive(target(), owner, asset.id, "Draft");
      const second = await nameLive(target(), owner, asset.id, "Draft");
      expect(second.id).not.toBe(first.id);
      const rows = (await auditRows(target(), owner.orgId)).filter((row) => row.action === "workspace.asset_version_named");
      expect(rows.map((row) => [row.objectType, row.objectId])).toEqual([["asset", asset.id], ["asset", asset.id]]);
    });

    test("16: a document nobody edited can be named", async () => {
      const { owner, asset } = await ownedDoc(target());
      const version = await nameLive(target(), owner, asset.id, "Blank");
      expect(version).toMatchObject({ kind: "named", name: "Blank", isCurrent: true });
      expect(await contentOf(target(), owner, asset.id)).toBe("");
      await editText(target(), owner, asset.id, "Goals");
      expect(await contentOf(target(), owner, asset.id)).toContain("Goals");
    });
  });
});

