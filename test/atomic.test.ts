import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { atomic, type DB, type Write } from "../src/db";
import { journalEntries, sectionRevisions, sections, states } from "../src/db/schema";
import { isNotNullViolation, isUniqueViolation } from "../src/lib/errors";
import { appendJournal, createState, updateState } from "../src/store";
import { setup } from "./helpers";

// A failure in the middle of a write must leave nothing behind. A SQLite trigger makes one statement fail.
async function failWhen(db: DB, trigger: string) {
  await db.run(sql.raw(trigger));
}

describe("atomic writes (Node / better-sqlite3)", () => {
  it("does not leave a half-created state when an initial section fails", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await failWhen(
      db,
      `CREATE TRIGGER fail_boom BEFORE INSERT ON sections WHEN NEW.name = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await call(t, "POST", "/api/states", { id: "s", title: "S", sections: { goal: "# Goal", boom: "x" } });
    expect(res.status).toBe(500);
    expect(await db.select().from(states)).toEqual([]);
    expect(await db.select().from(sections)).toEqual([]);
    expect(await db.select().from(sectionRevisions)).toEqual([]);

    // The same id can be created once the failure is gone.
    await db.run(sql`DROP TRIGGER fail_boom`);
    const ok = await call(t, "POST", "/api/states", { id: "s", title: "S", sections: { goal: "# Goal", boom: "x" } });
    expect(ok.status).toBe(201);
    const created = (await db.select().from(sections)).map((s) => [s.name, s.version]).sort();
    expect(created).toEqual([
      ["boom", 1],
      ["goal", 1],
    ]);
    expect(await db.select().from(sectionRevisions)).toHaveLength(2);
  });

  it("does not leave an orphan revision when a section write fails", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await call(t, "POST", "/api/states", { id: "s", title: "S", sections: { plan: "v1" } });
    const [before] = await db.select().from(states);
    await failWhen(db, `CREATE TRIGGER fail_touch BEFORE UPDATE ON states BEGIN SELECT RAISE(ABORT, 'touch'); END`);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await call(t, "PUT", "/api/states/s/sections/plan", "v2", {
      "Content-Type": "text/markdown",
      "If-Match": "1",
    });
    expect(res.status).toBe(500);
    const [plan] = await db.select().from(sections);
    expect([plan?.content, plan?.version]).toEqual(["v1", 1]);
    expect(await db.select().from(sectionRevisions)).toHaveLength(1);
    expect((await db.select().from(states))[0]?.updatedAt).toBe(before?.updatedAt);

    // Version 2 was not claimed, so the retry with the same If-Match succeeds instead of conflicting.
    await db.run(sql`DROP TRIGGER fail_touch`);
    const retry = await call(t, "PUT", "/api/states/s/sections/plan", "v2", {
      "Content-Type": "text/markdown",
      "If-Match": "1",
    });
    expect(retry.status).toBe(200);
    expect((await retry.json()).section.version).toBe(2);
  });

  it("does not keep a journal entry when updating the state fails", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await call(t, "POST", "/api/states", { id: "s", title: "S" });
    await failWhen(db, `CREATE TRIGGER fail_touch BEFORE UPDATE ON states BEGIN SELECT RAISE(ABORT, 'touch'); END`);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await call(t, "POST", "/api/states/s/journal?kind=report", "done", { "Content-Type": "text/markdown" });
    expect(res.status).toBe(500);
    expect(await db.select().from(journalEntries)).toEqual([]);
  });

  it("does not keep a status change when its journal entry fails", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await call(t, "POST", "/api/states", { id: "s", title: "S" });
    await failWhen(db, `CREATE TRIGGER fail_entry BEFORE INSERT ON journal_entries BEGIN SELECT RAISE(ABORT, 'entry'); END`);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await call(t, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Pick A or B" });
    expect(res.status).toBe(500);
    const [s] = await db.select().from(states);
    expect([s?.status, s?.statusNote]).toEqual(["active", null]);

    await db.run(sql`DROP TRIGGER fail_entry`);
    expect((await call(t, "PATCH", "/api/states/s", { status: "waiting" })).status).toBe(200);
    expect((await db.select().from(journalEntries)).map((e) => e.body)).toEqual([
      "Status changed from **active** to **waiting**.",
    ]);
  });

  // Through the store: requests through the app do not interleave between reading and writing the state.
  it("records only one of two concurrent identical status changes", async () => {
    const { db } = await setup();
    await createState(db, { id: "s", title: "S" }, "me");

    const change = () => updateState(db, "s", { status: "waiting", statusNote: "Pick A or B" }, "me");
    const results = await Promise.all([change(), change()]);
    // Only one of them replaced active, so only one notifies (notifyStatusChange compares previous and state).
    expect(results.map((r) => r.previous.status).sort()).toEqual(["active", "waiting"]);
    expect(results.map((r) => r.state.status)).toEqual(["waiting", "waiting"]);
    expect((await db.select().from(journalEntries)).map((e) => e.body)).toEqual([
      "Status changed from **active** to **waiting**.\n\nPick A or B",
    ]);
  });

  it("applies a concurrent status change on top of the other, and returns what each one wrote", async () => {
    const { db } = await setup();
    await createState(db, { id: "s", title: "S" }, "me");

    // Both read active; waiting is written first, so completed is applied again on top of it.
    const [a, b] = await Promise.all([
      updateState(db, "s", { status: "waiting" }, "me"),
      updateState(db, "s", { status: "completed", statusNote: "Done" }, "me"),
    ]);
    expect([a.previous.status, a.state.status]).toEqual(["active", "waiting"]);
    expect([b.previous.status, b.state.status, b.state.statusNote]).toEqual(["waiting", "completed", "Done"]);
    expect((await db.select().from(journalEntries)).map((e) => e.body)).toEqual([
      "Status changed from **active** to **waiting**.",
      "Status changed from **waiting** to **completed**.\n\nDone",
    ]);
  });

  it("compares the note it read, when the state already has one", async () => {
    const { db } = await setup();
    await createState(db, { id: "s", title: "S", status: "waiting", statusNote: "Q1" }, "me");

    const [a, b] = await Promise.all([
      updateState(db, "s", { statusNote: "Q2" }, "me"),
      updateState(db, "s", { statusNote: "Q3" }, "me"),
    ]);
    expect([a.previous.statusNote, a.state.statusNote]).toEqual(["Q1", "Q2"]);
    expect([b.previous.statusNote, b.state.statusNote]).toEqual(["Q2", "Q3"]);
    expect((await db.select().from(journalEntries)).map((e) => e.body)).toEqual([
      "Status note updated (status: **waiting**).\n\nQ2",
      "Status note updated (status: **waiting**).\n\nQ3",
    ]);
  });

  it("keeps a concurrent status change when only the title changes", async () => {
    const { db } = await setup();
    await createState(db, { id: "s", title: "S" }, "me");

    // Both read active; waiting is written first, then the rename, which must not write back the active it read.
    const [, renamed] = await Promise.all([
      updateState(db, "s", { status: "waiting" }, "me"),
      updateState(db, "s", { title: "T" }, "me"),
    ]);
    expect([renamed.previous.status, renamed.state.status]).toEqual(["active", "active"]); // Nothing of its own to notify.
    const [s] = await db.select().from(states);
    expect([s?.title, s?.status]).toEqual(["T", "waiting"]);
    expect((await db.select().from(journalEntries)).map((e) => e.body)).toEqual([
      "Status changed from **active** to **waiting**.",
    ]);
  });

  it("takes the next seq when a journal append takes it first", async () => {
    const { db } = await setup();
    await createState(db, { id: "s", title: "S" }, "me");

    await Promise.all([updateState(db, "s", { status: "waiting" }, "me"), appendJournal(db, "s", "me", "note", "n")]);
    const entries = await db.select().from(journalEntries);
    expect(entries.map((e) => [e.seq, e.kind]).sort()).toEqual([
      [1, expect.any(String)],
      [2, expect.any(String)],
    ]);
    expect(entries.map((e) => e.kind).sort()).toEqual(["note", "status"]);
  });

  it("gives up with busy when every attempt loses", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await call(t, "POST", "/api/states", { id: "s", title: "S" });
    // Every status entry fails as if the status changed after it was read.
    await failWhen(
      db,
      `CREATE TRIGGER lose BEFORE INSERT ON journal_entries WHEN NEW.kind = 'status' BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: journal_entries.seq'); END`,
    );

    const res = await call(t, "PATCH", "/api/states/s", { status: "waiting" });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("busy");
    expect((await db.select().from(states))[0]?.status).toBe("active");
  });

  // The API checks the input before the store; the web form goes straight to it.
  it("reports a missing state before checking the patch", async () => {
    const { db } = await setup();
    await expect(updateState(db, "nope", { status: "bogus" as never, title: " " }, "me")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("still reports a concurrent section write as a version conflict", async () => {
    const { call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    await call(t, "POST", "/api/states", { id: "s", title: "S", sections: { plan: "v1" } });
    const put = (body: string) =>
      call(t, "PUT", "/api/states/s/sections/plan", body, { "Content-Type": "text/markdown", "If-Match": "1" });
    const statuses = (await Promise.all([put("a"), put("b")])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
  });

  // Through the store: both creates look up the same free id before either inserts it.
  it("gives concurrent creates with the same title different generated ids", async () => {
    const { db } = await setup();
    await createState(db, { title: "Plan" }, "me");

    const created = await Promise.all([1, 2, 3].map((i) => createState(db, { title: "Plan", sections: { goal: `g${i}` } }, "me")));
    expect(created.map((s) => s.id).sort()).toEqual(["plan-2", "plan-3", "plan-4"]);
    expect((await db.select().from(states)).map((s) => s.id).sort()).toEqual(["plan", "plan-2", "plan-3", "plan-4"]);
    // Each state got its own initial section.
    expect((await db.select().from(sections)).map((s) => s.stateId).sort()).toEqual(["plan-2", "plan-3", "plan-4"]);
  });

  it("gives up with busy when every generated id is taken first", async () => {
    const { db, call, tokenFor } = await setup();
    const t = await tokenFor("orchestrator");
    // Every insert fails as if a concurrent create took the id after the lookup.
    await failWhen(
      db,
      `CREATE TRIGGER lose BEFORE INSERT ON states BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: states.id'); END`,
    );

    const res = await call(t, "POST", "/api/states", { title: "Plan" });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("busy");
    expect(await db.select().from(states)).toEqual([]);
  });

  it("still rejects an explicit id that is taken", async () => {
    const { db } = await setup();
    await createState(db, { id: "plan", title: "Plan" }, "me");
    await expect(createState(db, { id: "plan", title: "Plan" }, "me")).rejects.toMatchObject({ code: "already_exists" });
  });
});

describe("atomic writes (D1)", () => {
  it("sends the queries as one batch when the driver has batch()", async () => {
    const { db } = await setup();
    const batch = vi.fn(async () => []);
    const transaction = vi.fn();
    const d1Like = { batch, transaction } as unknown as DB;
    const queries: [Write, ...Write[]] = [
      db.insert(states).values({ id: "s", title: "S", createdAt: "t", updatedAt: "t" }),
      db.update(states).set({ updatedAt: "u" }),
    ];

    await atomic(d1Like, queries);
    expect(batch).toHaveBeenCalledWith(queries);
    expect(transaction).not.toHaveBeenCalled();
    // The queries were only handed over, not run on their own.
    expect(await db.select().from(states)).toEqual([]);
  });

  it("propagates a failed batch", async () => {
    const { db } = await setup();
    const d1Like = {
      batch: async () => {
        throw new Error("D1_ERROR: UNIQUE constraint failed: states.id: SQLITE_CONSTRAINT");
      },
    } as unknown as DB;
    await expect(
      atomic(d1Like, [db.insert(states).values({ id: "s", title: "S", createdAt: "t", updatedAt: "t" })]),
    ).rejects.toThrow(/UNIQUE constraint failed/);
  });
});

describe("isUniqueViolation", () => {
  it("matches UNIQUE / PRIMARY KEY violations only, as D1 and better-sqlite3 word them", () => {
    const d1 = (m: string) => new Error("Failed query", { cause: new Error(`D1_ERROR: ${m}`) });
    expect(isUniqueViolation(d1("UNIQUE constraint failed: p.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"))).toBe(true);
    expect(isUniqueViolation(new Error("UNIQUE constraint failed: section_revisions.state_id"))).toBe(true);
    expect(isUniqueViolation(d1("FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)"))).toBe(false);
    expect(isUniqueViolation(d1("NOT NULL constraint failed: c.pid: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)"))).toBe(false);
    expect(isUniqueViolation(d1("boom: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)"))).toBe(false);
  });

  it("isNotNullViolation matches the named column only", () => {
    const d1 = (m: string) => new Error("Failed query", { cause: new Error(`D1_ERROR: ${m}`) });
    const seq = "journal_entries.seq";
    expect(isNotNullViolation(d1("NOT NULL constraint failed: journal_entries.seq: SQLITE_CONSTRAINT"), seq)).toBe(true);
    expect(isNotNullViolation(new Error("NOT NULL constraint failed: journal_entries.seq"), seq)).toBe(true);
    expect(isNotNullViolation(new Error("NOT NULL constraint failed: journal_entries.seq_x"), seq)).toBe(false);
    expect(isNotNullViolation(new Error("NOT NULL constraint failed: journal_entries.body"), seq)).toBe(false);
    expect(isNotNullViolation(new Error("NOT NULL constraint failed: journal_entriesXseq"), seq)).toBe(false);
  });
});
