// Contract for the server core: liveness, readiness against a real PostgreSQL, and the error
// envelope the framework fallbacks return. "core" is never a migrated module: the demo transport
// does not serve /health or /ready.
import { expect, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import type { components } from "../../apps/web/src/api/schema.gen.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";

type HealthBody = components["schemas"]["HealthBody"];
type ReadyBody = components["schemas"]["ReadyBody"];

describeContract("core", (target) => {
  test("openapi.json documents the paths this file checks", () => {
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(["/health", "/ready"]));
  });

  test("GET /health is 200 with status ok and a request id", async () => {
    const res = await target().fetch("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthBody;
    expect(body).toEqual({ status: "ok" });
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  test("GET /ready is 200 when PostgreSQL answers", async () => {
    const res = await target().fetch("/ready");
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReadyBody;
    expect(body).toEqual({ status: "ok", checks: { postgres: "ok" } });
    expectCamelCaseKeys(body);
  });

  test("an unknown path is 404 not_found in the error envelope", async () => {
    await expectErrorEnvelope(await target().fetch("/does-not-exist"), "not_found");
  });

  test("a wrong method is 405 method_not_allowed with an Allow header", async () => {
    const res = await target().fetch("/health", { method: "POST" });
    expect(res.headers.get("allow") ?? "").toContain("GET");
    await expectErrorEnvelope(res, "method_not_allowed");
  });

  test("a valid X-Request-Id is echoed in the header and the envelope", async () => {
    const id = "contract-test-0001";
    const res = await target().fetch("/does-not-exist", { headers: { "x-request-id": id } });
    expect(res.headers.get("x-request-id")).toBe(id);
    const body = await expectErrorEnvelope(res, "not_found");
    expect(body.error.requestId).toBe(id);
  });
});
