// The contract harness. Every suite runs against the real server, started by scripts/contract.sh,
// which passes its address in CONTRACT_BASE_URL. A suite whose module is in MIGRATED_MODULES also
// runs against the demo transport, so both sides must pass the same checks (docs/cutover.md).
import { beforeAll, describe, expect } from "bun:test";

import { ERROR_CODES, type ErrorCode } from "../../apps/web/src/api/error-codes.gen.ts";
import { MIGRATED_MODULES } from "../../apps/web/src/api/migratedModules.ts";
import type { components } from "../../apps/web/src/api/schema.gen.ts";

export type ContractFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface ContractTarget {
  name: "server" | "demo";
  fetch: ContractFetch;
}

export type ErrorEnvelope = components["schemas"]["ErrorEnvelope"];

// The demo transport (W1-8) must export `contractFetch: ContractFetch` from this file. It is
// resolved at run time, in beforeAll, so the suite loads while the file does not exist yet.
const DEMO_TRANSPORT = new URL("../../apps/web/src/demo/transport.ts", import.meta.url).href;

function serverTarget(): ContractTarget {
  const base = process.env.CONTRACT_BASE_URL;
  if (!base) {
    throw new Error("CONTRACT_BASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  }
  return { name: "server", fetch: (path, init) => fetch(new URL(path, base), init) };
}

/**
 * Registers `suite` once per target. Tests call `target()` inside a test body, never while
 * registering, because the demo target only exists after its beforeAll has run.
 */
export function describeContract(module: string, suite: (target: () => ContractTarget) => void): void {
  const server = serverTarget();
  describe(`${module} (server)`, () => suite(() => server));

  if (!MIGRATED_MODULES.includes(module)) return;
  describe(`${module} (demo transport)`, () => {
    let demo: ContractTarget | undefined;
    beforeAll(async () => {
      const loaded = (await import(DEMO_TRANSPORT)) as { contractFetch?: unknown };
      if (typeof loaded.contractFetch !== "function") {
        throw new Error(`${module} is a migrated module, but ${DEMO_TRANSPORT} exports no contractFetch.`);
      }
      demo = { name: "demo", fetch: loaded.contractFetch as ContractFetch };
    });
    suite(() => {
      if (!demo) throw new Error(`the demo transport for ${module} did not load`);
      return demo;
    });
  });
}

/** Fails on any object key that contains `_` (docs/conventions.md: JSON fields are camelCase). */
export function expectCamelCaseKeys(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => expectCamelCaseKeys(item, `${path}[${i}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      expect(`${path}.${key}`).not.toContain("_");
      expectCamelCaseKeys(child, `${path}.${key}`);
    }
  }
}

/**
 * Checks the standard error envelope: the status comes from the registry, the body is exactly
 * `{ error: { code, message, requestId } }` (plus `errors` for invalid_request), and `requestId`
 * equals the X-Request-Id header.
 */
export async function expectErrorEnvelope(res: Response, code: ErrorCode): Promise<ErrorEnvelope> {
  expect(res.status).toBe(ERROR_CODES[code].status);
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  const body = (await res.json()) as ErrorEnvelope;
  expect(Object.keys(body)).toEqual(["error"]);
  const allowed = code === "invalid_request" ? ["code", "message", "requestId", "errors"] : ["code", "message", "requestId"];
  for (const key of Object.keys(body.error)) expect(allowed).toContain(key);
  expect(body.error.code).toBe(code);
  expect(body.error.message.length).toBeGreaterThan(0);
  // conventions.md: a request id is 1 to 128 characters, and the header and the body agree.
  const header = res.headers.get("x-request-id") ?? "";
  expect(header.length).toBeGreaterThan(0);
  expect(header.length).toBeLessThanOrEqual(128);
  expect(body.error.requestId).toBe(header);
  expectCamelCaseKeys(body);
  return body;
}
