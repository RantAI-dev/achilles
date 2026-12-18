// Schedule time: C06 time-blocks plus SYS-09/20, LINK-03 and CAL-03 (private owner-only block,
// idempotent retry, authoritative Calendar edits/deletion, Work due/publication untouched).
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import {
  allPages,
  api,
  auditActions,
  json,
  orgWithRoles,
  person,
  type Page,
} from "./org-fixtures.ts";
import type { CalendarEvent } from "./calendar-events-fixtures.ts";
import { workFixtures } from "./work-fixtures.ts";
import { newItem, newProject, workApi, type WorkRow } from "./work-v7-fixtures.ts";

setDefaultTimeout(30_000);

type TimeBlock = {
  id: string;
  itemId: string;
  eventId: string;
  status: string;
  title: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  cancelledAt: string | null;
  version: number;
  sourceEventVersion: number;
  createdAt: string;
  updatedAt: string;
};

const START = "2026-12-13T06:00:00.000Z";
const END = "2026-12-13T06:45:00.000Z";
const CALENDAR_WINDOW =
  "/v1/calendar/events?fromAt=2026-12-13T00:00:00.000Z&toAt=2026-12-14T00:00:00.000Z";

function blockBody(expectedVersion: number, overrides: Record<string, unknown> = {}) {
  return {
    expectedVersion,
    title: "Review recap",
    startsAt: START,
    endsAt: END,
    timeZone: "Asia/Jakarta",
    ...overrides,
  };
}

describeContract("tasks", (target) => {
  test("Schedule time creates one private attendee-free Calendar block idempotently without moving Work dates", async () => {
    const { orgId, owner } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const project = await json<WorkRow>(
      await ownerApi("POST", "/projects", { ...newProject(owner.userId), visibility: "company" }),
      201,
    );
    const item = await json<WorkRow>(
      await ownerApi("POST", "/work-items", {
        ...newItem(owner.userId),
        projectId: project.id,
        dueOn: "2026-12-14",
        publishOn: "2026-12-15",
      }),
      201,
    );

    const key = Bun.randomUUIDv7();
    const body = blockBody(item.version);
    const created = await json<TimeBlock>(
      await ownerApi("POST", `/work-items/${item.id}/time-blocks`, body, key),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({
      itemId: item.id,
      status: "active",
      title: "Review recap",
      startsAt: START,
      endsAt: END,
      timeZone: "Asia/Jakarta",
      cancelledAt: null,
    });
    expect(created.id.length).toBeGreaterThan(0);
    expect(created.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    const event = await json<CalendarEvent>(
      await ownerApi("GET", `/calendar/events/${created.eventId}`),
      200,
    );
    expect(event).toMatchObject({
      id: created.eventId,
      organizerId: owner.userId,
      layer: "personal",
      visibility: "private",
      title: "Review recap",
      startAt: START,
      endAt: END,
      timeZone: "Asia/Jakarta",
      description: "",
      location: "",
      cancelledAt: null,
    });
    expect(event.attendees.map((attendee) => attendee.userId)).toEqual([owner.userId]);

    const visible = await allPages<CalendarEvent>(target(), owner.cookie, CALENDAR_WINDOW);
    expect(visible.filter((row) => row.id === created.eventId)).toHaveLength(1);

    // The block is a private Calendar link, never a public resource copy on the Work item.
    const links = await json<Page<unknown>>(
      await ownerApi("GET", `/work-items/${item.id}/resource-links`),
      200,
    );
    expect(links.data).toEqual([]);

    const afterItem = await json<WorkRow & { dueOn: string; publishOn: string; title: string }>(
      await ownerApi("GET", `/work-items/${item.id}`),
      200,
    );
    expect(afterItem).toMatchObject({
      dueOn: "2026-12-14",
      publishOn: "2026-12-15",
      version: item.version,
      title: "Review onboarding copy",
    });

    const markers = await json<Page<{ markerKind: string; dateOn: string }>>(
      await ownerApi("GET", "/work-calendar-markers?fromOn=2026-12-13&toOn=2026-12-15"),
      200,
    );
    expect(markers.data.map((row) => `${row.markerKind}:${row.dateOn}`).sort()).toEqual([
      "deadline:2026-12-14",
      "publication:2026-12-15",
    ]);

    // Identical retry returns the first response and creates no second Calendar event.
    const replayed = await json<TimeBlock>(
      await ownerApi("POST", `/work-items/${item.id}/time-blocks`, body, key),
      201,
    );
    expect(replayed).toEqual(created);
    const afterReplay = await allPages<CalendarEvent>(target(), owner.cookie, CALENDAR_WINDOW);
    expect(afterReplay.filter((row) => row.id === created.eventId)).toHaveLength(1);
    expect(
      (await auditActions(target(), orgId)).filter((action) => action === "work.time_block_scheduled"),
    ).toHaveLength(1);

    // Same key with another body is a conflict; stale item versions conflict too.
    await expectErrorEnvelope(
      await ownerApi("POST", `/work-items/${item.id}/time-blocks`, { ...body, title: "Changed" }, key),
      "conflict",
    );
    await expectErrorEnvelope(
      await ownerApi(
        "POST",
        `/work-items/${item.id}/time-blocks`,
        blockBody(item.version + 100),
        Bun.randomUUIDv7(),
      ),
      "conflict",
    );

    // A distinct key may schedule another block for the same item (R1 supports multiple blocks).
    const secondKey = Bun.randomUUIDv7();
    const second = await json<TimeBlock>(
      await ownerApi(
        "POST",
        `/work-items/${item.id}/time-blocks`,
        blockBody(item.version, {
          title: "Second block",
          startsAt: "2026-12-13T07:00:00.000Z",
          endsAt: "2026-12-13T07:30:00.000Z",
        }),
        secondKey,
      ),
      201,
    );
    expect(second.eventId).not.toBe(created.eventId);
    const listed = await json<Page<TimeBlock>>(
      await ownerApi("GET", `/work-items/${item.id}/time-blocks`),
      200,
    );
    expect(listed.nextCursor).toBeNull();
    expect(listed.data.map((row) => row.eventId).sort()).toEqual(
      [created.eventId, second.eventId].sort(),
    );
  });

  test("time blocks stay owner-only, cross-tenant hidden, guest-denied and validate every field", async () => {
    const { owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);

    const project = await json<WorkRow>(
      await ownerApi("POST", "/projects", { ...newProject(owner.userId), visibility: "company" }),
      201,
    );
    const item = await json<WorkRow>(
      await ownerApi("POST", "/work-items", {
        ...newItem(owner.userId),
        projectId: project.id,
        dueOn: "2026-12-14",
      }),
      201,
    );
    const created = await json<TimeBlock>(
      await ownerApi(
        "POST",
        `/work-items/${item.id}/time-blocks`,
        blockBody(item.version),
        Bun.randomUUIDv7(),
      ),
      201,
    );

    // Another reader of the item sees none of the owner's private blocks or Calendar event.
    expect(
      (await json<Page<TimeBlock>>(await memberApi("GET", `/work-items/${item.id}/time-blocks`), 200))
        .data,
    ).toEqual([]);
    await expectErrorEnvelope(await memberApi("GET", `/calendar/events/${created.eventId}`), "not_found");
    await expectErrorEnvelope(await adminApi("GET", `/calendar/events/${created.eventId}`), "not_found");

    // An outsider gets the same not_found for the item and its blocks.
    const outsider = await person(target(), "owner");
    const outsiderApi = workApi(target(), outsider);
    await expectErrorEnvelope(await outsiderApi("GET", `/work-items/${item.id}/time-blocks`), "not_found");
    await expectErrorEnvelope(
      await outsiderApi(
        "POST",
        `/work-items/${item.id}/time-blocks`,
        blockBody(item.version),
        Bun.randomUUIDv7(),
      ),
      "not_found",
    );

    // Guests cannot create time blocks even on an assigned item.
    const guestItem = await json<WorkRow>(
      await ownerApi("POST", "/work-items", {
        ...newItem(guest.userId),
        title: "Guest task",
      }),
      201,
    );
    await expectErrorEnvelope(
      await guestApi(
        "POST",
        `/work-items/${guestItem.id}/time-blocks`,
        blockBody(guestItem.version),
        Bun.randomUUIDv7(),
      ),
      "permission_denied",
    );

    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/work-items/${item.id}/time-blocks`, {
        cookie: owner.cookie,
        body: blockBody(item.version),
      }),
      "invalid_request",
    );
    for (const invalid of [
      blockBody(item.version, { title: "" }),
      blockBody(item.version, { title: "x".repeat(201) }),
      blockBody(item.version, { startsAt: "not-a-time" }),
      blockBody(item.version, { endsAt: "2026-12-13T05:30:00.000Z" }),
      blockBody(item.version, { endsAt: "2026-12-13T06:00:30.000Z" }),
      blockBody(item.version, { timeZone: "Mars/Olympus" }),
      blockBody(0),
      { ...blockBody(item.version), unknown: true },
    ]) {
      await expectErrorEnvelope(
        await ownerApi("POST", `/work-items/${item.id}/time-blocks`, invalid, Bun.randomUUIDv7()),
        "invalid_request",
      );
    }
  });

  test("Calendar edits and cancellation are read authoritatively without changing Work due or markers", async () => {
    const { orgId, owner } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const item = await json<WorkRow>(
      await ownerApi("POST", "/work-items", {
        ...newItem(owner.userId),
        dueOn: "2026-12-14",
        publishOn: "2026-12-15",
      }),
      201,
    );
    const key = Bun.randomUUIDv7();
    const body = blockBody(item.version);
    const created = await json<TimeBlock>(
      await ownerApi("POST", `/work-items/${item.id}/time-blocks`, body, key),
      201,
    );

    const moved = await json<CalendarEvent>(
      await ownerApi("PATCH", `/calendar/events/${created.eventId}`, {
        title: "Moved focus",
        startLocal: "2026-12-13T14:00:00",
        durationMinutes: 60,
      }),
      200,
    );
    expect(moved.startAt).toBe("2026-12-13T07:00:00.000Z");
    expect(moved.endAt).toBe("2026-12-13T08:00:00.000Z");

    const afterEdit = await json<Page<TimeBlock>>(
      await ownerApi("GET", `/work-items/${item.id}/time-blocks`),
      200,
    );
    expect(afterEdit.data).toHaveLength(1);
    expect(afterEdit.data[0]).toMatchObject({
      id: created.id,
      eventId: created.eventId,
      status: "active",
      title: "Moved focus",
      startsAt: "2026-12-13T07:00:00.000Z",
      endsAt: "2026-12-13T08:00:00.000Z",
      timeZone: "Asia/Jakarta",
    });

    // A retry still names the same event; it never creates a duplicate after Calendar edits.
    const replayed = await json<TimeBlock>(
      await ownerApi("POST", `/work-items/${item.id}/time-blocks`, body, key),
      201,
    );
    expect(replayed.id).toBe(created.id);
    expect(replayed.eventId).toBe(created.eventId);
    const listedEvents = await allPages<CalendarEvent>(target(), owner.cookie, CALENDAR_WINDOW);
    expect(listedEvents.filter((row) => row.id === created.eventId)).toHaveLength(1);

    const cancel = await ownerApi("DELETE", `/calendar/events/${created.eventId}`);
    expect(cancel.status).toBe(204);
    const afterCancel = await json<Page<TimeBlock>>(
      await ownerApi("GET", `/work-items/${item.id}/time-blocks`),
      200,
    );
    expect(afterCancel.data).toHaveLength(1);
    expect(afterCancel.data[0]).toMatchObject({
      id: created.id,
      eventId: created.eventId,
      status: "cancelled",
    });
    expect(afterCancel.data[0]?.cancelledAt).toBeTruthy();
    expect(
      (await auditActions(target(), orgId)).filter((action) => action === "work.time_block_cancelled"),
    ).toHaveLength(1);
    // A second read stays cancelled without writing another audit row.
    await json<Page<TimeBlock>>(await ownerApi("GET", `/work-items/${item.id}/time-blocks`), 200);
    expect(
      (await auditActions(target(), orgId)).filter((action) => action === "work.time_block_cancelled"),
    ).toHaveLength(1);

    const afterItem = await json<WorkRow & { dueOn: string; publishOn: string }>(
      await ownerApi("GET", `/work-items/${item.id}`),
      200,
    );
    expect(afterItem).toMatchObject({
      dueOn: "2026-12-14",
      publishOn: "2026-12-15",
      version: item.version,
    });
    const markers = await json<Page<{ markerKind: string; dateOn: string }>>(
      await ownerApi("GET", "/work-calendar-markers?fromOn=2026-12-13&toOn=2026-12-15"),
      200,
    );
    expect(markers.data.map((row) => `${row.markerKind}:${row.dateOn}`).sort()).toEqual([
      "deadline:2026-12-14",
      "publication:2026-12-15",
    ]);
    const live = await allPages<CalendarEvent>(target(), owner.cookie, CALENDAR_WINDOW);
    expect(live.some((row) => row.id === created.eventId)).toBe(false);

    // Only the server commits Calendar and Work in two separate transactions.
    if (target().name === "server") {
      await workFixtures(target).loseTimeBlockFinalization(orgId, owner.userId, key);
      const path = `/work-items/${item.id}/time-blocks`;
      await expectErrorEnvelope(await ownerApi("POST", path, { ...body, title: "New" }, key), "conflict");
      await expectErrorEnvelope(await ownerApi("POST", path, body, key), "conflict");
      expect((await json<Page<TimeBlock>>(await ownerApi("GET", path), 200)).data).toEqual([]);
    }
  });
});
