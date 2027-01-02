// Contract for the closed kinds (doc, sheet, slide): no door creates one, copies one, brings
// one back from Trash, makes one from a chat, restores an older version of one, or imports one.
// A document that already exists keeps working (the last three tests). Statuses and error codes
// are asserted, never message text; a create refusal also names its field.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import openapi from "../../apps/web/src/api/openapi.json";
import { type Conversation, externalPair, rows } from "./chat-fixtures.ts";
import { addMembers, createExternalGroup } from "./chat-w2-pr3b-actions.ts";
import { appendParagraph, docOfState, fetchState, sameState } from "./crdt-fixtures.ts";
import { edit, listVersions, nameLive, restore } from "./crdt-versions-fixtures.ts";
import { exec } from "./fixtures.ts";
import { type ContractFetch, type ContractFixtures, type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditRows, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { attachedFile, bytesOf, createAssetAs, ORG_QUOTA_LIMIT, readyWorkspaceBlob, setOrgStorage } from "./workspace-files-fixtures.ts";
import { oldAsset, syncOrgTuples, type Asset, type AssetKind } from "./workspace-fixtures.ts";
import {
  ASSETS,
  CHAT_TITLE,
  createSpace,
  docCards,
  driveIds,
  fieldsOf,
  grant,
  key,
  launchRoom,
  postChatDoc,
  spaceIds,
  trashIds,
} from "./workspace-closed-kinds-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const CLOSED: AssetKind[] = ["doc", "sheet", "slide"];

const SEEDS = {
  sheet: new URL("../../crates/achilles-sheets/tests/fixtures/sheet-seed.v1.bin", import.meta.url),
  slide: new URL("../../crates/achilles-slides/tests/fixtures/slide-seed.v1.bin", import.meta.url),
};

/** First content in the shape of its kind: the server refuses a paragraph in a sheet or a deck. */
async function firstContent(kind: AssetKind): Promise<(doc: Y.Doc) => void> {
  if (kind !== "sheet" && kind !== "slide") return (doc) => appendParagraph(doc, "Goals for the quarter");
  const seed = new Uint8Array(await Bun.file(SEEDS[kind]).arrayBuffer());
  return (doc) => Y.applyUpdate(doc, seed);
}

interface ImportJob {
  id: string;
  status: string;
  error: { code: string } | null;
  resultAssetId: string | null;
}

describeContract("workspace-assets", (target) => {
  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", `${ASSETS}/${id}`, { cookie: caller.cookie }), 200);
  }

  function createRaw(caller: Person, body: Record<string, unknown>): Promise<Response> {
    return api(target(), "POST", ASSETS, { cookie: caller.cookie, body });
  }

  function duplicateRaw(caller: Person, id: string, body: Record<string, unknown> = {}): Promise<Response> {
    return api(target(), "POST", `${ASSETS}/${id}/duplicate`, { cookie: caller.cookie, body });
  }

  test("create: a closed kind is 400 on /kind in My Drive and in a Space the caller may edit, and no row appears", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const driveBefore = await driveIds(target(), org.owner);
    const spaceBefore = await spaceIds(target(), org.owner, space.id);

    for (const kind of CLOSED) {
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: `Plan ${kind}` }), "invalid_request"))).toContain("/kind");
      expect(
        fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: `Plan ${kind}`, spaceId: space.id }), "invalid_request")),
      ).toContain("/kind");
      // An empty title together with a closed kind still names /kind.
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: "   " }), "invalid_request"))).toContain("/kind");
    }
    expect(await driveIds(target(), org.owner)).toEqual(driveBefore);
    expect(await spaceIds(target(), org.owner, space.id)).toEqual(spaceBefore);
  });

  test("create: a Space the caller cannot see is 404 and a view-only Space is 403, also for a closed kind", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const editable = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind: "doc", title: "Plan", spaceId: editable.id }), "invalid_request"))).toContain(
      "/kind",
    );

    const hidden = await createSpace(target(), org.owner, { name: "Hidden", visibility: "private", managerIds: [org.owner.userId] });
    const viewOnly = await createSpace(target(), org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    for (const kind of CLOSED) {
      await expectErrorEnvelope(await createRaw(org.member, { kind, title: "Plan", spaceId: hidden.id }), "not_found");
      await expectErrorEnvelope(await createRaw(org.member, { kind, title: "Plan", spaceId: viewOnly.id }), "permission_denied");
    }
  });

  test("create: a closed kind is still 400 on /kind in an organization without free storage", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);
    await expectErrorEnvelope(await createRaw(org.owner, { kind: "base", title: "Plan" }), "workspace_storage_limit_reached");
    for (const kind of CLOSED) {
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: "Plan" }), "invalid_request"))).toContain("/kind");
    }
  });

  test("duplicate: a closed kind is 409 conflict for its owner, a viewer with a grant and a member who edits its Space, and no copy appears", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      await grant(target(), org.owner, source.id, org.member.email, "viewer");
      const ownerBefore = await driveIds(target(), org.owner);
      const memberBefore = await driveIds(target(), org.member);

      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id), "conflict");
      await expectErrorEnvelope(await duplicateRaw(org.member, source.id), "conflict");
      expect(await driveIds(target(), org.owner)).toEqual(ownerBefore);
      expect(await driveIds(target(), org.member)).toEqual(memberBefore);

      const inSpace = await oldAsset(target(), org.owner, kind, `Space ${kind}`, space.id);
      const spaceBefore = await spaceIds(target(), org.owner, space.id);
      await expectErrorEnvelope(await duplicateRaw(org.member, inSpace.id), "conflict");
      expect(await spaceIds(target(), org.owner, space.id)).toEqual(spaceBefore);
    }
  });

  test("duplicate: a stranger is 404, a guest who may not copy is 403, an invalid title is still 409 and a trashed one is 409 asset_trashed", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const outsider = await person(target(), "member", org.orgId);

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      // The refusal wins over the title check.
      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id, { title: "   " }), "conflict");
      await expectErrorEnvelope(await duplicateRaw(outsider, source.id), "not_found");

      await grant(target(), org.owner, source.id, org.guest.email, "viewer");
      await expectErrorEnvelope(await duplicateRaw(org.guest, source.id), "permission_denied");

      await json(await api(target(), "POST", `${ASSETS}/${source.id}/trash`, { cookie: org.owner.cookie }), 200);
      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id), "asset_trashed");
    }
  });

  test("restore from Trash: a closed kind is 409 conflict for its owner and stays in Trash, a stranger is 404, a viewer without the right is 403, and purge afterwards works", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const outsider = await person(target(), "member", org.orgId);

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      await grant(target(), org.owner, source.id, org.member.email, "viewer");
      await json(await api(target(), "POST", `${ASSETS}/${source.id}/trash`, { cookie: org.owner.cookie }), 200);

      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: org.owner.cookie }), "conflict");
      expect((await getAsset(org.owner, source.id)).trashedAt).not.toBeNull();
      expect(await trashIds(target(), org.owner)).toContain(source.id);

      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: outsider.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: org.member.cookie }), "permission_denied");

      expect((await api(target(), "DELETE", `${ASSETS}/${source.id}`, { cookie: org.owner.cookie })).status).toBe(204);
      await expectErrorEnvelope(await api(target(), "GET", `${ASSETS}/${source.id}`, { cookie: org.owner.cookie }), "not_found");
    }
  });

  test("document from a chat: 409 conflict with no card and no new file, the same key again is 409, an outsider is 404 and a guest is 403", async () => {
    if (target().name !== "server") return;
    const { orgId, creator, member, channel } = await launchRoom(target());
    const outsider = await person(target(), "member", orgId);
    const guest = await person(target(), "guest", orgId);
    expect((await addMembers(target(), creator, channel.id, { userIds: [guest.userId] })).status).toBeLessThan(300);

    const before = await driveIds(target(), creator);
    const once = key();
    await expectErrorEnvelope(await postChatDoc(target(), creator, channel.id, { title: CHAT_TITLE }, once), "conflict");
    // A replayed key is refused too: the refusal comes before any key is claimed.
    await expectErrorEnvelope(await postChatDoc(target(), creator, channel.id, { title: CHAT_TITLE }, once), "conflict");
    expect(await docCards(target(), creator, channel.id)).toEqual([]);
    expect(await driveIds(target(), creator)).toEqual(before);

    await expectErrorEnvelope(await postChatDoc(target(), outsider, channel.id), "not_found");
    await expectErrorEnvelope(await postChatDoc(target(), guest, channel.id), "permission_denied");
    await expectErrorEnvelope(await postChatDoc(target(), undefined, channel.id), "unauthenticated");

    // A member gets the same answer whatever the body and the key are, and in an archived chat.
    const docs = `/v1/conversations/${channel.id}/docs`;
    await expectErrorEnvelope(await api(target(), "POST", docs, { cookie: member.cookie, rawBody: "" }), "conflict");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, {}, key()), "conflict");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, { title: "x".repeat(256) }, key()), "conflict");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, { title: CHAT_TITLE }), "conflict");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, { title: CHAT_TITLE }, "not a key"), "conflict");
    const archived = await api(target(), "POST", `/v1/conversations/${channel.id}/archive`, { cookie: creator.cookie });
    expect(archived.status).toBeLessThan(300);
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, { title: CHAT_TITLE }, key()), "conflict");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, {}), "conflict");
    expect(await docCards(target(), member, channel.id)).toEqual([]);
    expect(await driveIds(target(), member)).toEqual([]);

    // A chat another organization hosts is a conflict for its host too.
    const [host, foreigner] = await externalPair(target());
    const group = await json<Conversation>(await createExternalGroup(target(), host, [foreigner.userId]), 201);
    await expectErrorEnvelope(await postChatDoc(target(), host, group.id), "conflict");
  });

  test("restore of an older version: 409 conflict for an editor, 403 for a viewer, 404 for a stranger, and nothing about the document changed", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const editor = await person(target(), "member", org.orgId);
    const viewer = await person(target(), "member", org.orgId);
    const stranger = await person(target(), "member", org.orgId);

    for (const kind of CLOSED) {
      const asset = await oldAsset(target(), org.owner, kind, "Plan");
      await edit(target(), org.owner, asset.id, await firstContent(kind));
      const version = await nameLive(target(), org.owner, asset.id, "Kickoff");
      await grant(target(), org.owner, asset.id, editor.email, "editor");
      await grant(target(), org.owner, asset.id, viewer.email, "viewer");

      const stored = async () => docOfState((await fetchState(target(), org.owner, asset.id)).update);
      const before = await stored();
      const versions = await listVersions(target(), org.owner, asset.id);

      await expectErrorEnvelope(await restore(target(), editor, asset.id, version.id), "conflict");
      await expectErrorEnvelope(await restore(target(), viewer, asset.id, version.id), "permission_denied");
      await expectErrorEnvelope(await restore(target(), stranger, asset.id, version.id), "not_found");
      await expectErrorEnvelope(await restore(target(), editor, asset.id, version.id), "conflict");

      expect(sameState(await stored(), before)).toBe(true);
      expect(await listVersions(target(), org.owner, asset.id)).toEqual(versions);
    }
    expect((await auditRows(target(), org.orgId)).filter((row) => row.action === "workspace.asset_version_restored")).toEqual([]);
  });

  test("import: office.import is not listed", async () => {
    const member = await person(target(), "member");
    const me = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: member.cookie }), 200);
    expect(me.capabilities).not.toContain("office.import");
  });

  test("an existing document can be read, renamed, shared, moved, trashed and purged", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const asset = await oldAsset(target(), org.owner, "doc", "Plan");
    expect((await getAsset(org.owner, asset.id)).kind).toBe("doc");

    const renamed = await json<Asset>(await api(target(), "PATCH", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie, body: { title: "Plan v2" } }), 200);
    expect(renamed.title).toBe("Plan v2");

    await grant(target(), org.owner, asset.id, org.member.email, "viewer");
    expect((await getAsset(org.member, asset.id)).id).toBe(asset.id);

    const moved = await json<Asset>(
      await api(target(), "POST", `${ASSETS}/${asset.id}/move`, { cookie: org.owner.cookie, body: { spaceId: space.id } }),
      200,
    );
    expect(moved.space?.id).toBe(space.id);

    await json(await api(target(), "POST", `${ASSETS}/${asset.id}/trash`, { cookie: org.owner.cookie }), 200);
    expect((await api(target(), "DELETE", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie }), "not_found");
  });

  test("a file duplicates and restores as before", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const file = await attachedFile(target(), org.owner, { filename: "notes.txt", contentType: "text/plain", bytes: bytesOf("hello") });

    const copy = await json<Asset>(await duplicateRaw(org.owner, file.id), 201);
    expect(copy.kind).toBe("file");
    expect(copy.id).not.toBe(file.id);

    await json(await api(target(), "POST", `${ASSETS}/${file.id}/trash`, { cookie: org.owner.cookie }), 200);
    const restored = await json<Asset>(await api(target(), "POST", `${ASSETS}/${file.id}/restore`, { cookie: org.owner.cookie }), 200);
    expect(restored.trashedAt).toBeNull();
    expect(restored.kind).toBe("file");
  });

  test("base and form can be created and restored", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    for (const kind of ["base", "form"] as const) {
      const asset = await createAssetAs(target(), org.owner, { kind, title: `New ${kind}` });
      expect(asset.kind).toBe(kind);
      await json(await api(target(), "POST", `${ASSETS}/${asset.id}/trash`, { cookie: org.owner.cookie }), 200);
      const restored = await json<Asset>(await api(target(), "POST", `${ASSETS}/${asset.id}/restore`, { cookie: org.owner.cookie }), 200);
      expect(restored.kind).toBe(kind);
      expect(restored.trashedAt).toBeNull();
    }
  });
});

// Server only: `office imports` is not a migrated module, so the demo half never registers these.
describeContract("office imports", (target) => {
  test("import: every format is 400 on /format, a wrong request is refused, no session is 401 and an unknown job is 404", async () => {
    const member = await person(target(), "member");
    await syncOrgTuples(target(), member.orgId);
    const { blobId } = await readyWorkspaceBlob(target(), member, {
      filename: "Daftar saldo.csv",
      contentType: "text/csv",
      bytes: bytesOf("Nama;Saldo\r\nRina Wijaya;1250.5\r\n"),
    });
    for (const format of ["docx", "xlsx", "pptx", "csv"]) {
      const res = await api(target(), "POST", "/v1/office/imports", { cookie: member.cookie, body: { blobId, format } });
      expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toContain("/format");
    }
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/office/imports", { body: { blobId, format: "csv" } }),
      "unauthenticated",
    );
    const extra = await api(target(), "POST", "/v1/office/imports", {
      cookie: member.cookie,
      body: { blobId, format: "csv", folderId: blobId },
    });
    expect(fieldsOf(await expectErrorEnvelope(extra, "invalid_request"))).not.toContain("/format");
    expect(await rows("SELECT count(*)::int AS n FROM office_import_jobs WHERE org_id = $1", member.orgId)).toEqual([{ n: 0 }]);

    const unknown = Bun.randomUUIDv7();
    await expectErrorEnvelope(await api(target(), "GET", `/v1/office/imports/${unknown}`, { cookie: member.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/office/imports/${unknown}/cancel`, { cookie: member.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/office/imports/${unknown}`), "unauthenticated");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/office/imports/${unknown}/cancel`), "unauthenticated");
    const malformed = await api(target(), "GET", "/v1/office/imports/x", { cookie: member.cookie });
    expect(fieldsOf(await expectErrorEnvelope(malformed, "invalid_request"))).toContain("/importId");
  });

  test(
    "import: a job queued in SQL ends failed with unsupported_media_type and makes no file",
    async () => {
      const owner = await person(target(), "owner");
      await syncOrgTuples(target(), owner.orgId);
      const { blobId } = await readyWorkspaceBlob(target(), owner, {
        filename: "Daftar saldo.csv",
        contentType: "text/csv",
        bytes: bytesOf("Nama;Saldo\r\nRina Wijaya;1250.5\r\n"),
      });
      const jobId = Bun.randomUUIDv7();
      await exec(
        "INSERT INTO office_import_jobs (id, org_id, created_by, source_blob_id, format, target_space_id, status, request_id, active_source_blob_id, title) " +
          "VALUES ($1, $2, $3, $4, 'csv', NULL, 'queued', $5, $4, 'Queued import')",
        jobId,
        owner.orgId,
        owner.userId,
        blobId,
        `req-${jobId}`,
      );
      const before = await driveIds(target(), owner);

      let job = await json<ImportJob>(await api(target(), "GET", `/v1/office/imports/${jobId}`, { cookie: owner.cookie }), 200);
      for (let poll = 0; poll < 200 && (job.status === "queued" || job.status === "running"); poll += 1) {
        await Bun.sleep(100);
        job = await json<ImportJob>(await api(target(), "GET", `/v1/office/imports/${jobId}`, { cookie: owner.cookie }), 200);
      }
      expect(job.status).toBe("failed");
      expect(job.error?.code).toBe("unsupported_media_type");
      expect(job.resultAssetId).toBeNull();
      expect(await driveIds(target(), owner)).toEqual(before);
    },
    60_000,
  );
});

// The browser demo builds no import, so its door does not know the routes.
describe("office imports (demo transport)", () => {
  test("the demo door has no import routes", async () => {
    const transport = await import("../../apps/web/src/demo/transport.ts");
    const fetch = transport.contractFetch as ContractFetch;
    const demo: ContractTarget = {
      name: "demo",
      fetch,
      fixtures: transport.contractFixtures as unknown as ContractFixtures,
      external: fetch,
      openSocket: (url, headers) => new transport.contractSocket(url, { headers }) as unknown as WebSocket,
    };
    const member = await person(demo, "member");
    const id = Bun.randomUUIDv7();
    const start = { blobId: id, format: "docx", title: "Meeting notes", spaceId: null };

    await expectErrorEnvelope(await api(demo, "POST", "/v1/office/imports", { cookie: member.cookie, body: start }), "not_found");
    await expectErrorEnvelope(await api(demo, "GET", `/v1/office/imports/${id}`, { cookie: member.cookie }), "not_found");
    await expectErrorEnvelope(await api(demo, "POST", `/v1/office/imports/${id}/cancel`, { cookie: member.cookie }), "not_found");
  });
});

test("the import routes stay in the schema", () => {
  const paths = openapi.paths as Record<string, unknown>;
  expect(Object.keys(paths).filter((p) => p.startsWith("/v1/office/")).sort()).toEqual([
    "/v1/office/imports",
    "/v1/office/imports/{importId}",
    "/v1/office/imports/{importId}/cancel",
  ]);
  expect([...openapi.components.schemas.ImportJobResponse.required].sort()).toEqual([
    "createdAt",
    "dropped",
    "error",
    "finishedAt",
    "format",
    "id",
    "resultAssetId",
    "spaceId",
    "startedAt",
    "status",
    "title",
    "updatedAt",
  ]);
});
