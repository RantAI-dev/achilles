// Contract for the upload facts beside `capabilities` in the MeResponse: the blob size limit
// in bytes the server really enforces, and whether object storage is configured. Each test
// starts its own server on its own database, because the limit and the storage switch are
// boot-time configuration: storage off, storage on at the default limit, and storage on with
// ACHILLES_BLOB_MAX_SIZE_BYTES changed. No bucket, host or key may appear in the answer.
import { afterAll, describe, expect, test } from "bun:test";

import type { components } from "../../apps/web/src/api/schema.gen.ts";
import { PASSWORD } from "./fixtures.ts";
import { dropCreatedDatabases, freshDatabase, run, SLOW, startServer } from "./seed-fixtures.ts";

type MeResponse = components["schemas"]["MeResponse"];

afterAll(async () => {
  await dropCreatedDatabases();
}, SLOW);

function s3Env(extra: Record<string, string> = {}): Record<string, string> {
  const endpoint = process.env.TEST_S3_ENDPOINT;
  const bucket = process.env.TEST_S3_BUCKET;
  const accessKeyId = process.env.TEST_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.TEST_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error("TEST_S3_* is unset. Run the suite with scripts/check.sh --part contract.");
  }
  return {
    ACHILLES_S3_ENDPOINT: endpoint,
    ACHILLES_S3_PUBLIC_ENDPOINT: endpoint,
    ACHILLES_S3_BUCKET: bucket,
    ACHILLES_S3_ACCESS_KEY_ID: accessKeyId,
    ACHILLES_S3_SECRET_ACCESS_KEY: secretAccessKey,
    ...extra,
  };
}

/** Boots one server with `env` over a bootstrapped org and signs the owner in by invite. */
async function signedInBodies(env: Record<string, string>): Promise<{ accepted: MeResponse; me: MeResponse }> {
  const db = await freshDatabase();
  const booted = run(["bootstrap", "--org", "Acme Corp", "--owner", "owner@acme.test"], db);
  expect(booted.exitCode, booted.stderr).toBe(0);
  const token = /invite\/([A-Za-z0-9_-]{43})/.exec(booted.stdout)?.[1] ?? "";
  expect(token, booted.stdout).not.toBe("");

  const server = await startServer(db, { env });
  try {
    const acceptedRes = await fetch(`${server.base}/v1/auth/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, password: PASSWORD }),
    });
    expect(acceptedRes.status).toBe(200);
    const cookie = acceptedRes.headers.getSetCookie().find((line) => line.startsWith("achilles_session="));
    expect(cookie).toBeTruthy();
    const accepted = (await acceptedRes.json()) as MeResponse;

    const meRes = await fetch(`${server.base}/v1/auth/me`, {
      headers: { cookie: cookie!.split(";")[0] },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    return { accepted, me };
  } finally {
    await server.stop();
  }
}

function expectUploadFacts(body: MeResponse, maxUploadBytes: number | null, isStorageConfigured: boolean): void {
  expect(Object.keys(body).sort()).toEqual([
    "capabilities",
    "isStorageConfigured",
    "maxMultipartUploadBytes",
    "maxUploadBytes",
    "organization",
    "user",
  ]);
  expect(body.maxUploadBytes ?? null).toBe(maxUploadBytes);
  expect(body.maxMultipartUploadBytes ?? null).toBe(isStorageConfigured ? 1_073_741_824 : null);
  expect(body.isStorageConfigured).toBe(isStorageConfigured);
  const text = JSON.stringify(body);
  expect(text).not.toContain("bucket");
  expect(text).not.toContain("endpoint");
  expect(text).not.toContain("accessKey");
  expect(text).not.toContain("secret");
}

describe("upload facts in the capabilities response", () => {
  test("storage off: no limit is named and storage reports unconfigured, on accept and on /me", async () => {
    const { accepted, me } = await signedInBodies({});
    expectUploadFacts(accepted, null, false);
    expectUploadFacts(me, null, false);
  }, SLOW);

  test("storage on at the default limit from the S3 configuration", async () => {
    const { accepted, me } = await signedInBodies(s3Env());
    expectUploadFacts(accepted, 26_214_400, true);
    expectUploadFacts(me, 26_214_400, true);
  }, SLOW);

  test("a changed ACHILLES_BLOB_MAX_SIZE_BYTES is the limit the response names", async () => {
    const { accepted, me } = await signedInBodies(s3Env({ ACHILLES_BLOB_MAX_SIZE_BYTES: "1048576" }));
    expectUploadFacts(accepted, 1_048_576, true);
    expectUploadFacts(me, 1_048_576, true);
  }, SLOW);
});
