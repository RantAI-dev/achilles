// Database fixtures for the auth contract suite. There is no signup and no admin endpoint yet (W1-4),
// so a test creates its org, users and one-time tokens straight in the test database, the same way
// the server stores them: argon2id PHC hashes (Bun.password) and sha256 token digests. Server target
// only; when auth joins MIGRATED_MODULES the demo transport needs its own fixture (W1-8).
import { SQL } from "bun";

/** The origins scripts/contract.sh gives the server. */
export const WEB_ORIGIN = "http://web.allowed.test";
export const CORS_ORIGIN = "http://cors.allowed.test";
export const EVIL_ORIGIN = "https://evil.test";
export const PASSWORD = "correct horse battery";

let db: SQL | undefined;

function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  db ??= new SQL(url);
  return db;
}

/** Runs one statement with positional parameters ($1, $2, ...). */
export async function exec(query: string, ...params: unknown[]): Promise<void> {
  await sql().unsafe(query, params);
}

/** A client IP nobody else uses, sent as X-Forwarded-For, so rate-limit buckets never collide. */
export function freshIp(): string {
  const n = crypto.getRandomValues(new Uint16Array(3));
  return `2001:db8::${n[0].toString(16)}:${n[1].toString(16)}:${n[2].toString(16)}`;
}

export function uniqueEmail(): string {
  return `user-${Bun.randomUUIDv7().replaceAll("-", "")}@contract.test`;
}

/** 32 random bytes, base64url without padding: the server's token format. */
export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function digest(token: string): Buffer {
  return Buffer.from(new Bun.CryptoHasher("sha256").update(token).digest());
}

export async function createOrg(name = "Contract Org"): Promise<string> {
  const id = Bun.randomUUIDv7();
  await exec("INSERT INTO organizations (id, name) VALUES ($1, $2)", id, name);
  return id;
}

export interface FixtureUser {
  userId: string;
  orgId: string;
  email: string;
  password: string;
}

let hashed: Promise<string> | undefined;

/**
 * PASSWORD as an argon2id PHC string with the server's parameters (`Argon2::default()`: m=19456,
 * t=2, p=1), hashed once per process. Every fixture user shares it: hashing it again for each of
 * about 2,000 users cost ~200 ms apiece with Bun's heavier defaults, and the server's verify cost
 * follows the parameters in the PHC string.
 */
function passwordHash(): Promise<string> {
  hashed ??= Bun.password.hash(PASSWORD, { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
  return hashed;
}

/** An `active` user with a password and a membership in `orgId` (a new org when omitted). */
export async function createUser(opts: { orgId?: string; role?: string; status?: string } = {}): Promise<FixtureUser> {
  const orgId = opts.orgId ?? (await createOrg());
  const userId = Bun.randomUUIDv7();
  const email = uniqueEmail();
  const status = opts.status ?? "active";
  const hash = status === "invited" ? null : await passwordHash();
  // One statement instead of three: the user, primary email and membership commit together, and
  // the fixture costs one round trip per user.
  await exec(
    "WITH u AS (INSERT INTO users (id, display_name, password_hash, status) " +
      "VALUES ($1, $2, $3, $4) RETURNING id), " +
      "e AS (INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) " +
      "SELECT $5, id, $6, $7, true FROM u RETURNING id), " +
      "m AS (INSERT INTO org_members (id, org_id, user_id, role) " +
      "SELECT $8, $9, id, $10 FROM u RETURNING id) SELECT COUNT(*) FROM u",
    userId,
    "Contract User",
    hash,
    status,
    Bun.randomUUIDv7(),
    email,
    email.toLowerCase(),
    Bun.randomUUIDv7(),
    orgId,
    opts.role ?? "member",
  );
  return { userId, orgId, email, password: PASSWORD };
}

async function createToken(userId: string, kind: "invite" | "password_reset", ttl: string): Promise<string> {
  const token = randomToken();
  await exec(
    `INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '${ttl}')`,
    Bun.randomUUIDv7(),
    userId,
    kind,
    digest(token),
  );
  return token;
}

/** An `invited` user with a membership and an unexpired invite token. */
export async function createInvite(orgId?: string): Promise<FixtureUser & { token: string }> {
  const user = await createUser({ orgId, status: "invited" });
  return { ...user, token: await createToken(user.userId, "invite", "7 days") };
}

export async function createResetToken(userId: string): Promise<string> {
  return createToken(userId, "password_reset", "1 hour");
}

/** The test-only job endpoint (W3-0a), mounted when scripts/contract.sh starts the server with ACHILLES_ENV=test. */
export const ADVANCE_JOBS_PATH = "/internal/test/scheduled-jobs/advance";

/** Posts `body` to the job endpoint as is, so a test can also send a bad body. */
export function postAdvanceJobs(body: unknown): Promise<Response> {
  const base = process.env.CONTRACT_BASE_URL;
  if (!base) throw new Error("CONTRACT_BASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return fetch(new URL(ADVANCE_JOBS_PATH, base), {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: JSON.stringify(body),
  });
}

/** The server target's `ContractFixtures` (harness.ts): the same rows the W1-4 suites used to write by hand. */
export const serverFixtures = {
  createOrg,
  createUser,
  async setMembership(orgId: string, userId: string, change: { deactivated?: boolean; managerId?: string | null }): Promise<void> {
    if (change.deactivated !== undefined) {
      const at = change.deactivated ? "now()" : "NULL";
      await exec(`UPDATE org_members SET deactivated_at = ${at} WHERE org_id = $1 AND user_id = $2`, orgId, userId);
    }
    if (change.managerId !== undefined) {
      await exec("UPDATE org_members SET manager_id = $1 WHERE org_id = $2 AND user_id = $3", change.managerId, orgId, userId);
    }
  },
  async setAssetKind(assetId: string, kind: string): Promise<void> {
    await exec("UPDATE workspace_assets SET kind = $2 WHERE id = $1", assetId, kind);
  },
  async addMembership(orgId: string, userId: string, role: string): Promise<void> {
    await exec("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)", Bun.randomUUIDv7(), orgId, userId, role);
  },
  async setAuthToken(userId: string, kind: "invite" | "password_reset", token: string): Promise<void> {
    if (kind === "invite") {
      // Replaces the invite the server issued, whose link only reaches the server log.
      await exec("DELETE FROM auth_tokens WHERE user_id = $1 AND kind = 'invite'", userId);
    }
    const ttl = kind === "invite" ? "7 days" : "1 hour";
    await exec(
      `INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '${ttl}')`,
      Bun.randomUUIDv7(),
      userId,
      kind,
      digest(token),
    );
  },
  async addPendingOutgoingContact(orgId: string, userId: string, email: string): Promise<void> {
    await exec(
      `INSERT INTO contact_connections (id, org_id, user_id, contact_email, contact_email_normalized, direction, status)
       VALUES ($1, $2, $3, $4, $4, 'outgoing', 'pending')`,
      Bun.randomUUIDv7(),
      orgId,
      userId,
      email,
    );
  },
  async auditActions(orgId: string): Promise<string[]> {
    const rows = (await sql().unsafe("SELECT action FROM audit_logs WHERE org_id = $1 ORDER BY created_at, id", [orgId])) as {
      action: string;
    }[];
    return rows.map((row) => row.action);
  },
  async auditRows(orgId: string): Promise<{ action: string; objectType: string | null; objectId: string | null }[]> {
    const rows = (await sql().unsafe(
      "SELECT action, object_type, object_id::text AS object_id FROM audit_logs WHERE org_id = $1 ORDER BY created_at, id",
      [orgId],
    )) as { action: string; object_type: string | null; object_id: string | null }[];
    return rows.map((row) => ({ action: row.action, objectType: row.object_type, objectId: row.object_id }));
  },
  async contactRowCount(userId: string): Promise<number> {
    const [row] = (await sql().unsafe("SELECT count(*)::int AS n FROM contact_connections WHERE user_id = $1", [userId])) as { n: number }[];
    return row.n;
  },
  async setContactStatus(orgId: string, userId: string, contactUserId: string, status: "accepted" | "blocked"): Promise<void> {
    await sql().unsafe(
      "UPDATE contact_connections SET status = $4, updated_at = now() WHERE org_id = $1 AND user_id = $2 AND contact_user_id = $3",
      [orgId, userId, contactUserId, status],
    );
  },
  async conversationArchive(conversationId: string): Promise<{ archivedAt: string | null; archivedBy: string | null }> {
    const [row] = (await sql().unsafe("SELECT archived_at, archived_by FROM conversations WHERE id = $1", [conversationId])) as {
      archived_at: Date | null;
      archived_by: string | null;
    }[];
    return { archivedAt: row.archived_at === null ? null : row.archived_at.toISOString(), archivedBy: row.archived_by };
  },
  async conversationDissolve(conversationId: string): Promise<{ dissolvedAt: string | null; dissolvedBy: string | null }> {
    const [row] = (await sql().unsafe("SELECT dissolved_at, dissolved_by FROM conversations WHERE id = $1", [conversationId])) as {
      dissolved_at: Date | null;
      dissolved_by: string | null;
    }[];
    return { dissolvedAt: row.dissolved_at === null ? null : row.dissolved_at.toISOString(), dissolvedBy: row.dissolved_by };
  },
  async advanceScheduledJobs(body: {
    orgId: string;
    advanceSeconds?: number;
    kind?: string;
  }): Promise<{ processed: number; succeeded: number; failed: number; retried: number }> {
    const res = await postAdvanceJobs(body);
    if (res.status !== 200) throw new Error(`${ADVANCE_JOBS_PATH} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as { processed: number; succeeded: number; failed: number; retried: number };
  },
};
