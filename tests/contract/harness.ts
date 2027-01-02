// The contract harness. Every suite runs against the real server, started by scripts/contract.sh,
// which passes its address in CONTRACT_BASE_URL. A suite whose module is in MIGRATED_MODULES also
// runs against the demo transport, so both sides must pass the same checks (docs/cutover.md).
import { beforeAll, describe, expect } from "bun:test";

import { ERROR_CODES, type ErrorCode } from "../../apps/web/src/api/error-codes.gen.ts";
import { MIGRATED_MODULES } from "../../apps/web/src/api/migratedModules.ts";
import { serverFixtures } from "./fixtures.ts";
import type { components } from "../../apps/web/src/api/schema.gen.ts";

export type ContractFetch = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * The state a suite sets up without an endpoint (W1-8b). The server target writes PostgreSQL rows
 * (fixtures.ts `serverFixtures`); the demo target writes the demo transport's in-memory store
 * (`contractFixtures` in apps/web/src/demo/transport.ts, bound to the same store as `contractFetch`).
 */
export interface ContractFixtures {
  /** A new organization; returns its id. */
  createOrg(name?: string): Promise<string>;
  /** A user with password PASSWORD (none when invited) and a membership in `orgId` (a new org when omitted). */
  createUser(opts?: { orgId?: string; role?: string; status?: string }): Promise<{ userId: string; orgId: string; email: string; password: string }>;
  /** Changes a membership behind the API: deactivated or not, and the reporting line. */
  setMembership(orgId: string, userId: string, change: { deactivated?: boolean; managerId?: string | null }): Promise<void>;
  /** Changes one asset's kind behind the API, as a row written before kinds were closed. */
  setAssetKind(assetId: string, kind: string): Promise<void>;
  /** Adds an existing user to another org. */
  addMembership(orgId: string, userId: string, role: string): Promise<void>;
  /** Stores an unexpired token the test knows; an invite token replaces the user's current invite. */
  setAuthToken(userId: string, kind: "invite" | "password_reset", token: string): Promise<void>;
  /** One outgoing pending external-contact row, as a request would leave it. */
  addPendingOutgoingContact(orgId: string, userId: string, email: string): Promise<void>;
  /** Audit actions recorded for `orgId`, oldest first. */
  auditActions(orgId: string): Promise<string[]>;
  /** Audit rows recorded for `orgId`, oldest first; `objectId` is null where none was recorded. */
  auditRows(orgId: string): Promise<AuditRow[]>;
  /** External-contact rows owned by `userId`, real or shadow. */
  contactRowCount(userId: string): Promise<number>;
  /** Sets the status of `userId`'s contact row for `contactUserId` behind the API, so no hook runs. */
  setContactStatus(orgId: string, userId: string, contactUserId: string, status: "accepted" | "blocked"): Promise<void>;
  /** W2-10: a conversation's archive state, readable even when nobody is left on its roster. */
  conversationArchive(conversationId: string): Promise<{ archivedAt: string | null; archivedBy: string | null }>;
  /** W2-11: a conversation's dissolve state, readable when nobody can see the conversation any more. */
  conversationDissolve(conversationId: string): Promise<{ dissolvedAt: string | null; dissolvedBy: string | null }>;
  /**
   * W3-0a: runs `orgId`'s scheduled jobs due within `advanceSeconds` (only `kind`, when given) at once.
   * The server target calls the test-only endpoint; the demo transport has no jobs and reports zeros.
   */
  advanceScheduledJobs(body: { orgId: string; advanceSeconds?: number; kind?: string }): Promise<JobRunReport>;
}

/** The parts of an audit row a contract test may assert on. */
export interface AuditRow {
  action: string;
  objectType: string | null;
  objectId: string | null;
}

/** What one scheduled-job run did (W3-0a). */
export interface JobRunReport {
  processed: number;
  succeeded: number;
  failed: number;
  retried: number;
}

const FIXTURE_METHODS: readonly (keyof ContractFixtures)[] = [
  "createOrg",
  "createUser",
  "setMembership",
  "setAssetKind",
  "addMembership",
  "setAuthToken",
  "addPendingOutgoingContact",
  "auditActions",
  "auditRows",
  "contactRowCount",
  "setContactStatus",
  "conversationArchive",
  "conversationDissolve",
  "advanceScheduledJobs",
];

/** Opens a WebSocket to `url` with `headers` (Bun's client accepts headers; browsers set Origin themselves). */
export type OpenSocket = (url: string, headers: Record<string, string>) => WebSocket;

export interface ContractTarget {
  name: "server" | "demo";
  fetch: ContractFetch;
  fixtures: ContractFixtures;
  /** Fetch for absolute URLs the API hands out, such as presigned blob uploads and downloads (W1-9). */
  external: ContractFetch;
  /** Opens the target's socket at `/v1/ws` (W1-9). */
  openSocket: OpenSocket;
}

export const openServerSocket: OpenSocket = (url, headers) => new WebSocket(url, { headers } as unknown as string[]);

export type ErrorEnvelope = components["schemas"]["ErrorEnvelope"];

// The demo transport (W1-8) must export `contractFetch: ContractFetch`, (W1-8b)
// `contractFixtures: ContractFixtures` and (W1-9) `contractSocket`, a WebSocket-compatible class whose
// constructor takes `(url, { headers })`, from this file. They are resolved at run time, in beforeAll.
const DEMO_TRANSPORT = new URL("../../apps/web/src/demo/transport.ts", import.meta.url).href;

function serverTarget(): ContractTarget {
  const base = process.env.CONTRACT_BASE_URL;
  if (!base) {
    throw new Error("CONTRACT_BASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  }
  return {
    name: "server",
    fetch: (path, init) => fetch(new URL(path, base), init),
    fixtures: serverFixtures,
    external: (url, init) => fetch(url, init),
    openSocket: openServerSocket,
  };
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
      const loaded = (await import(DEMO_TRANSPORT)) as {
        contractFetch?: unknown;
        contractFixtures?: Record<string, unknown>;
        contractSocket?: unknown;
      };
      if (typeof loaded.contractFetch !== "function") {
        throw new Error(`${module} is a migrated module, but ${DEMO_TRANSPORT} exports no contractFetch.`);
      }
      const missing = FIXTURE_METHODS.filter((name) => typeof loaded.contractFixtures?.[name] !== "function");
      if (missing.length > 0) {
        throw new Error(`${module} is a migrated module, but ${DEMO_TRANSPORT} contractFixtures lacks ${missing.join(", ")}.`);
      }
      if (typeof loaded.contractSocket !== "function") {
        throw new Error(`${module} is a migrated module, but ${DEMO_TRANSPORT} exports no contractSocket.`);
      }
      const DemoSocket = loaded.contractSocket as new (url: string, opts: { headers: Record<string, string> }) => WebSocket;
      const demoFetch = loaded.contractFetch as ContractFetch;
      demo = {
        name: "demo",
        fetch: demoFetch,
        fixtures: loaded.contractFixtures as unknown as ContractFixtures,
        external: demoFetch,
        openSocket: (url, headers) => new DemoSocket(url, { headers }),
      };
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
