import { ActorKeyring } from "@agboss/core";
import { PauseNoticeKind } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { appendNotices } from "../../src/stores/paused/pause-notice-append.js";
import { connectionTo } from "./pause-fixtures.js";
import {
  DEADLINE,
  MID,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  rowsOn,
  seenNowOf,
} from "./pause-fixtures.js";
import { recordingSession, type Sent } from "./pause-recording.js";

/**
 * The append of planned notices (agbossjs/agboss#935, #1471): each mailbox's notices numbered after
 * what it holds, its `actor_ids` the union of what it had and what the notices name, the recipients
 * and notices mapped by the actor write guard, and nothing sent for nothing planned.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "append-root" });
const AUDIT = "listener:audit-listener";
const CHANGED = new Date("2026-01-05T11:00:00.000Z");

const mailboxesOf = (tenantId: string) =>
  rowsOn(
    database.url(),
    "SELECT recipient, notices, actor_ids FROM agboss_pause_notices WHERE tenant_id = ? ORDER BY recipient",
    [tenantId],
  );

describe("a notice appended to a mailbox that holds some", () => {
  it("is numbered after them, and the mailbox's actor ids gain the actor it names", async () => {
    const store = instanceOn(database.url());
    await store.findOrCreateByStepKey({ ...expiringPauseOf("seq"), tenantId: "append" });
    await store.markSentByTenantIdAndPauseId("append", "seq", { listeners: ["audit-listener"] });

    await store.changeTimeoutByTenantIdAndPauseId(
      "append",
      "seq",
      {
        expiresAt: CHANGED,
        previousExpiresAt: DEADLINE,
        seen: await seenNowOf(store, "append", "seq"),
        actor: { id: "emp-9" },
      },
      MID,
      { listeners: ["audit-listener"] },
    );

    const [mailbox] = await mailboxesOf("append");
    expect(mailbox?.recipient).toBe(AUDIT);
    expect(JSON.parse(String(mailbox?.notices))).toMatchObject([
      { seq: 1, kind: "opened" },
      { seq: 2, kind: "timeout-changed", actor: { id: "emp-9" } },
    ]);
    expect(mailbox?.actor_ids).toEqual([AUDIT, "emp-9"]);
  });
});

describe("recipients the write guard maps", () => {
  it("an anonymised recipient is stored under its pseudonym, merged with the one that is it, in the order planned", async () => {
    const store = instanceOn(database.url());
    store.bindActorKeyring(ring);
    await store.anonymiseActor({
      tenantId: "merge",
      actorId: AUDIT,
      keyring: ring,
      rewrite: ring.rewritesOf("merge", AUDIT, {
        pseudonym: "listener:anon-a",
        anonymiseOrgId: false,
      })[0],
    });
    await store.findOrCreateByStepKey({ ...expiringPauseOf("merged"), tenantId: "merge" });

    await store.markSentByTenantIdAndPauseId("merge", "merged", {
      listeners: ["audit-listener", "anon-a"],
    });

    const mailboxes = await mailboxesOf("merge");
    expect(mailboxes.map((mailbox) => mailbox.recipient)).toEqual(["listener:anon-a"]);
    expect(JSON.parse(String(mailboxes[0]?.notices))).toMatchObject([
      { seq: 1, kind: "opened" },
      { seq: 2, kind: "opened" },
    ]);
    expect(mailboxes[0]?.actor_ids).toEqual(["listener:anon-a"]);
  });

  it("two of them merged into a mailbox that holds notices are numbered after them, one by one", async () => {
    const store = instanceOn(database.url());
    store.bindActorKeyring(ring);
    const both = { listeners: ["audit-listener", "anon-a"] };

    await store.changeTimeoutByTenantIdAndPauseId(
      "merge",
      "merged",
      {
        expiresAt: CHANGED,
        previousExpiresAt: DEADLINE,
        seen: await seenNowOf(store, "merge", "merged"),
      },
      MID,
      both,
    );

    const [mailbox] = await mailboxesOf("merge");
    expect(
      JSON.parse(String(mailbox?.notices)).map((notice: { seq: number }) => notice.seq),
    ).toEqual([1, 2, 3, 4]);
  });

  it("one that is not anonymised is stored as it is, its own id in the mailbox's actor ids", async () => {
    const store = instanceOn(database.url());
    store.bindActorKeyring(ring);
    await store.findOrCreateByStepKey({ ...expiringPauseOf("plain"), tenantId: "plain" });

    await store.markSentByTenantIdAndPauseId("plain", "plain", RECIPIENTS);

    expect(await mailboxesOf("plain")).toMatchObject([
      { recipient: AUDIT, actor_ids: [AUDIT] },
      { recipient: "listener:slack-listener", actor_ids: ["listener:slack-listener"] },
    ]);
  });
});

describe("a mailbox whose stored notices are not JSON", () => {
  it("is refused as a pause mailbox by the tenant and the pause, and the change is not written", async () => {
    const store = instanceOn(database.url());
    await store.findOrCreateByStepKey({ ...expiringPauseOf("broken"), tenantId: "broken" });
    await store.markSentByTenantIdAndPauseId("broken", "broken", { listeners: ["audit-listener"] });
    await rowsOn(
      database.url(),
      "UPDATE agboss_pause_notices SET notices = '[oops' WHERE tenant_id = 'broken'",
    );

    const thrown: unknown = await store
      .changeTimeoutByTenantIdAndPauseId(
        "broken",
        "broken",
        {
          expiresAt: CHANGED,
          previousExpiresAt: DEADLINE,
          seen: await seenNowOf(store, "broken", "broken"),
        },
        MID,
        { listeners: ["audit-listener"] },
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    const message = String(Object(thrown).message);
    expect(message).toContain("pause mailbox");
    expect(message).toContain("broken");
    const rows = await rowsOn(
      database.url(),
      "SELECT expires_at FROM agboss_pauses WHERE tenant_id = 'broken'",
    );
    expect(rows).toEqual([{ expires_at: DEADLINE.getTime() }]);
  });
});

describe("nothing planned", () => {
  it("sends no statement at all: the guard, the once-check and the locks are not asked", async () => {
    const connection = connectionTo(database.url());
    const sent: Sent[] = [];

    const written = await connection.pool.inTransaction((session) =>
      appendNotices(recordingSession(session, sent), "t", "p", []),
    );
    const onceWritten = await connection.pool.inTransaction((session) =>
      appendNotices(recordingSession(session, sent), "t", "p", [], PauseNoticeKind.JoinFailed),
    );

    expect([written, onceWritten, sent]).toEqual([0, 0, []]);
  });
});
