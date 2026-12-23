// Contract of the Office import routes: who may call them, which request fields they refuse, that
// a job is found by its starter only, and one CSV file from its upload to the sheet. The repeat
// rule, cancel and the failures of a job are in crates/achilles-server/tests/office_imports_pg.rs.
import { describe, expect, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { docOfState, fetchState } from "./crdt-fixtures.ts";
import { createUser, freshIp, PASSWORD, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, person } from "./org-fixtures.ts";
import { readyWorkspaceBlob } from "./workspace-files-fixtures.ts";
import { syncOrgTuples } from "./workspace-fixtures.ts";

const COOKIE = "achilles_session";
const SOME_ID = "0198c1f0-0000-7000-8000-000000000000";

interface ImportJob {
  id: string;
  status: string;
  title: string;
  dropped: unknown[];
  resultAssetId: string | null;
}

async function signIn(target: ContractTarget): Promise<string> {
  const user = await createUser();
  const res = await target.fetch("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE}=`));
  if (!line) throw new Error("login set no session cookie");
  return line.slice(COOKIE.length + 1).split(";")[0];
}

function call(target: ContractTarget, method: string, path: string, cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { "x-forwarded-for": freshIp(), origin: WEB_ORIGIN };
  if (cookie !== undefined) headers.cookie = `${COOKIE}=${cookie}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return target.fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function refusedField(res: Response): Promise<string> {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: { code: string; errors: { field: string }[] } };
  expect(body.error.code).toBe("invalid_request");
  return body.error.errors[0].field;
}

describeContract("office imports", (target) => {
  test("every route needs a session", async () => {
    const start = await call(target(), "POST", "/v1/office/imports", undefined, { blobId: SOME_ID, format: "csv" });
    await expectErrorEnvelope(start, "unauthenticated");
    const read = await call(target(), "GET", `/v1/office/imports/${SOME_ID}`);
    await expectErrorEnvelope(read, "unauthenticated");
    const cancel = await call(target(), "POST", `/v1/office/imports/${SOME_ID}/cancel`);
    await expectErrorEnvelope(cancel, "unauthenticated");
  });

  test("a wrong field is named", async () => {
    const cookie = await signIn(target());
    const start = (body: unknown) => call(target(), "POST", "/v1/office/imports", cookie, body);
    expect(await refusedField(await start({ blobId: "x", format: "csv" }))).toBe("/blobId");
    expect(await refusedField(await start({ blobId: SOME_ID, format: "pdf" }))).toBe("/format");
    // A format of the list that this server has no importer for.
    expect(await refusedField(await start({ blobId: SOME_ID, format: "docx" }))).toBe("/format");
    const unknown = await start({ blobId: SOME_ID, format: "csv", folderId: SOME_ID });
    expect(unknown.status).toBe(400);
    expect(await refusedField(await call(target(), "GET", "/v1/office/imports/x", cookie))).toBe("/importId");
  });

  test("an unknown job is not found", async () => {
    const cookie = await signIn(target());
    const read = await call(target(), "GET", `/v1/office/imports/${SOME_ID}`, cookie);
    await expectErrorEnvelope(read, "not_found");
    const cancel = await call(target(), "POST", `/v1/office/imports/${SOME_ID}/cancel`, cookie);
    await expectErrorEnvelope(cancel, "not_found");
  });

  test("a CSV upload becomes a sheet that opens with its cells", async () => {
    const owner = await person(target(), "owner");
    await syncOrgTuples(target(), owner.orgId);
    const bytes = new TextEncoder().encode("Nama;Saldo\r\nRina Wijaya;1250.5\r\n");
    const { blobId } = await readyWorkspaceBlob(target(), owner, { filename: "Daftar saldo.csv", contentType: "text/csv", bytes });
    const started = await json<ImportJob>(
      await api(target(), "POST", "/v1/office/imports", { cookie: owner.cookie, body: { blobId, format: "csv" } }),
      202,
    );

    let job = started;
    for (let poll = 0; poll < 200 && (job.status === "queued" || job.status === "running"); poll += 1) {
      await Bun.sleep(100);
      job = await json<ImportJob>(await api(target(), "GET", `/v1/office/imports/${started.id}`, { cookie: owner.cookie }), 200);
    }

    expect(job.status).toBe("succeeded");
    expect(job.title).toBe("Daftar saldo");
    expect(job.dropped).toEqual([]);
    const doc = docOfState((await fetchState(target(), owner, job.resultAssetId!)).update);
    const sheet = doc.getMap<{ get(key: string): { toJSON(): [string, unknown][][] } }>("sheets").get("s1")!;
    expect(Object.fromEntries(sheet.get("cells").toJSON().flat())).toEqual({
      "r1:c1": "Nama",
      "r1:c2": "Saldo",
      "r2:c1": "Rina Wijaya",
      "r2:c2": 1250.5,
    });
  });

  describe("the schema", () => {
    test("lists the three routes and every field of a job", () => {
      const paths = openapi.paths as Record<string, unknown>;
      expect(Object.keys(paths).filter((p) => p.startsWith("/v1/office/")).sort()).toEqual([
        "/v1/office/imports",
        "/v1/office/imports/{importId}",
        "/v1/office/imports/{importId}/cancel",
      ]);
      expect([...openapi.components.schemas.ImportJobResponse.required].sort()).toEqual(
        ["createdAt", "dropped", "error", "finishedAt", "format", "id", "resultAssetId", "spaceId", "startedAt", "status", "title", "updatedAt"],
      );
    });
  });
});
