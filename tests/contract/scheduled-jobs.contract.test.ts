// W3-0a acceptance: the test-only scheduled-job endpoint and targeted outbox delivery end to end.
// Contract files run in parallel against one server, so every job here is scheduled an hour out:
// the background sweeper never runs it, and only an advance call for its own org can. Written by the
// lead before the build.
import { SQL } from "bun";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ADVANCE_JOBS_PATH, exec, postAdvanceJobs } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { person, type Person } from "./org-fixtures.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

const HOUR = 3600;

/** Schedules one job of `kind` for `who`'s org, `offsetSeconds` from now, naming `who` in its payload. */
async function scheduleFor(who: Person, kind: string, offsetSeconds = HOUR): Promise<string> {
  const id = Bun.randomUUIDv7();
  await exec(
    `INSERT INTO scheduled_jobs (id, org_id, kind, payload, run_at)
     VALUES ($1, $2, $3, jsonb_build_object('userId', $4::text), now() + make_interval(secs => $5))`,
    id,
    who.orgId,
    kind,
    who.userId,
    offsetSeconds,
  );
  return id;
}

let db: SQL | undefined;

async function statusOf(jobId: string): Promise<string> {
  db ??= new SQL(process.env.TEST_DATABASE_URL ?? "");
  const [row] = (await db.unsafe("SELECT status FROM scheduled_jobs WHERE id = $1", [jobId])) as { status: string }[];
  return row.status;
}

function pinged(jobId: string) {
  return (f: Frame) =>
    f.type === "event" &&
    (f.event as { type: string }).type === "contract.pinged" &&
    (f.event as { data: { jobId: string } }).data.jobId === jobId;
}

describeContract("scheduled-jobs", (target) => {
  test("an advance runs only the named org's due jobs, and a targeted row reaches only its user", async () => {
    const [a, b] = [await person(target(), "member"), await person(target(), "member")];
    const [socketA, socketB] = [await connect(target(), a), await connect(target(), b)];
    try {
      const jobA = await scheduleFor(a, "contract.ping");
      const jobB = await scheduleFor(b, "contract.ping");

      const report = await target().fixtures.advanceScheduledJobs({ orgId: a.orgId, advanceSeconds: HOUR + 60 });
      expect(report).toEqual({ processed: 1, succeeded: 1, failed: 0, retried: 0 });

      const frame = await socketA.next(pinged(jobA), 5000);
      expect((frame.event as { data: unknown }).data).toEqual({ jobId: jobA, orgId: a.orgId });
      expect(await statusOf(jobA)).toBe("completed");

      // Org B's job is due within the same window, but nobody asked for org B.
      expect(await statusOf(jobB)).toBe("pending");
      // Sentinel through the same job and targeted-delivery path: asking for org B now
      // delivers its ping, after everything the first advance published, so a frame the
      // first advance wrongly sent to B, or a duplicate to A, would still be buffered.
      expect(await target().fixtures.advanceScheduledJobs({ orgId: b.orgId, advanceSeconds: HOUR + 60 })).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        retried: 0,
      });
      await socketB.next(pinged(jobB), 5000);
      expect(socketB.frames.filter((f) => f.type === "event")).toEqual([]);
      expect(socketA.frames.filter(pinged(jobA))).toEqual([]);
    } finally {
      socketA.close();
      socketB.close();
    }
  });

  test("without advanceSeconds only jobs already due run; a kind narrows the run", async () => {
    const a = await person(target(), "member");
    const later = await scheduleFor(a, "contract.ping");
    const other = await scheduleFor(a, "contract.unregistered");

    expect(await target().fixtures.advanceScheduledJobs({ orgId: a.orgId })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(await statusOf(later)).toBe("pending");

    const report = await target().fixtures.advanceScheduledJobs({
      orgId: a.orgId,
      advanceSeconds: HOUR + 60,
      kind: "contract.ping",
    });
    expect(report).toEqual({ processed: 1, succeeded: 1, failed: 0, retried: 0 });
    expect(await statusOf(later)).toBe("completed");
    expect(await statusOf(other)).toBe("pending");
  });

  test("a job of a kind nobody registered fails closed", async () => {
    const a = await person(target(), "member");
    const job = await scheduleFor(a, "contract.unregistered");
    const report = await target().fixtures.advanceScheduledJobs({ orgId: a.orgId, advanceSeconds: HOUR + 60 });
    expect(report).toEqual({ processed: 1, succeeded: 0, failed: 1, retried: 0 });
    expect(await statusOf(job)).toBe("failed");
  });

  test("a bad body is 400 invalid_request and runs nothing", async () => {
    const a = await person(target(), "member");
    const job = await scheduleFor(a, "contract.ping");
    for (const body of [
      {},
      { orgId: "not-a-uuid" },
      { orgId: a.orgId, advanceSeconds: -1 },
      { orgId: a.orgId, advanceSeconds: 31_536_001 },
      { orgId: a.orgId, advanceSeconds: 1.5 },
      { orgId: a.orgId, advanceSeconds: "60" },
    ]) {
      await expectErrorEnvelope(await postAdvanceJobs(body), "invalid_request");
    }
    expect(await statusOf(job)).toBe("pending");
  });

  test("the endpoint is not in the OpenAPI document", () => {
    const doc = readFileSync(new URL("../../apps/web/src/api/openapi.json", import.meta.url), "utf8");
    expect(doc).not.toContain(ADVANCE_JOBS_PATH);
    expect(doc).not.toContain("/internal/");
  });
});
