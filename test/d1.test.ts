import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import type { DB } from "../src/db";
import * as schema from "../src/db/schema";
import { createConnection, deleteConnection, listConnections, updateConnection } from "../src/connections";
import { answerQuestion, getQuestion, readQuestion } from "../src/questions";
import { deleteImage, getImage, listImages, r2ImageStore, uploadImage } from "../src/images";
import {
  appendJournal,
  createState,
  findSection,
  findState,
  findSummary,
  getJournalEntry,
  journalFooter,
  lastJournalSeq,
  listJournal,
  listJournalBefore,
  putSection,
  putSummary,
  searchJournal,
  updateState,
} from "../src/store";

// The same atomic writes as test/atomic.test.ts, on the real drizzle D1 driver (batch) against wrangler's local D1.
describe("atomic writes on D1", () => {
  let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database; IMAGES: R2Bucket }>>>;
  let d1: D1Database;
  let db: DB;
  const persist = mkdtempSync(join(tmpdir(), "dura-d1-"));

  beforeAll(async () => {
    proxy = await getPlatformProxy<{ DB: D1Database; IMAGES: R2Bucket }>({
      configPath: resolve(__dirname, "../wrangler.toml"),
      persist: { path: persist },
    });
    d1 = proxy.env.DB;
    const dir = resolve(__dirname, "../drizzle");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      for (const stmt of readFileSync(join(dir, file), "utf8").split("--> statement-breakpoint")) {
        if (stmt.trim()) await d1.prepare(stmt).run();
      }
    }
    db = drizzle(d1, { schema }) as unknown as DB;
  }, 60_000);

  afterAll(async () => {
    await proxy?.dispose();
    rmSync(persist, { recursive: true, force: true });
  });

  const count = async (table: string, stateId: string) =>
    (await d1.prepare(`SELECT count(*) AS n FROM ${table} WHERE state_id = ?`).bind(stateId).first<{ n: number }>())?.n;

  it("rolls back a state whose initial section fails, and reports a real duplicate as already_exists", async () => {
    await d1.exec(
      "CREATE TRIGGER fail_boom BEFORE INSERT ON sections WHEN NEW.name = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      await expect(createState(db, { id: "c", title: "C", sections: { goal: "g", boom: "x" } }, "me")).rejects.toThrow(
        /boom/,
      );
      expect(await findState(db, "c")).toBeUndefined();
      expect(await count("section_revisions", "c")).toBe(0);
    } finally {
      await d1.exec("DROP TRIGGER fail_boom");
    }
    await createState(db, { id: "c", title: "C", sections: { goal: "g" } }, "me");
    await expect(createState(db, { id: "c", title: "C" }, "me")).rejects.toMatchObject({ code: "already_exists" });
  });

  it("rolls back a section write and a journal entry when touching the state fails", async () => {
    await createState(db, { id: "p", title: "P", sections: { plan: "v1" } }, "me");
    await d1.exec(
      "CREATE TRIGGER fail_touch BEFORE UPDATE ON states WHEN NEW.id = 'p' BEGIN SELECT RAISE(ABORT, 'touch'); END",
    );
    try {
      // A trigger failure is not a version conflict, even though D1 calls it SQLITE_CONSTRAINT.
      await expect(putSection(db, "p", "plan", "v2", 1, "me")).rejects.toThrow(/touch/);
      await expect(appendJournal(db, "p", "me", "note", "x")).rejects.toThrow(/touch/);
      expect(await count("section_revisions", "p")).toBe(1);
      expect(await count("journal_entries", "p")).toBe(0);
    } finally {
      await d1.exec("DROP TRIGGER fail_touch");
    }
    expect((await putSection(db, "p", "plan", "v2", 1, "me")).version).toBe(2);
  });

  it("lets exactly one concurrent section writer win with version_conflict for the other", async () => {
    await createState(db, { id: "r", title: "R", sections: { plan: "v1" } }, "me");
    const results = await Promise.allSettled([
      putSection(db, "r", "plan", "a", 1, "me"),
      putSection(db, "r", "plan", "b", 1, "me"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "version_conflict" });
    expect((await findSection(db, "r", "plan"))?.version).toBe(2);
  });

  it("rolls back a status change when its journal entry fails", async () => {
    await createState(db, { id: "u", title: "U" }, "me");
    await d1.exec(
      "CREATE TRIGGER fail_entry BEFORE INSERT ON journal_entries WHEN NEW.state_id = 'u' BEGIN SELECT RAISE(ABORT, 'entry'); END",
    );
    try {
      await expect(updateState(db, "u", { status: "waiting" }, "me")).rejects.toThrow(/entry/);
      expect((await findState(db, "u"))?.status).toBe("active");
    } finally {
      await d1.exec("DROP TRIGGER fail_entry");
    }
    expect(await count("journal_entries", "u")).toBe(0);
  });

  it("records only one of two concurrent identical status changes", async () => {
    await createState(db, { id: "w", title: "W" }, "me");
    const results = await Promise.all([
      updateState(db, "w", { status: "waiting", statusNote: "Q" }, "me"),
      updateState(db, "w", { status: "waiting", statusNote: "Q" }, "me"),
    ]);
    // Only one of them saw the change from active, so only one notifies.
    expect(results.map((r) => r.previous.status).sort()).toEqual(["active", "waiting"]);
    expect((await listJournal(db, "w")).map((e) => e.body)).toEqual(["Status changed from **active** to **waiting**.\n\nQ"]);
  });

  it("opens a question with waiting and records the reply together with the status", async () => {
    await createState(db, { id: "qa", title: "Q" }, "me");
    const items = [{ text: "Which?", options: [{ label: "A" }, { label: "B" }] }];
    const { question } = await updateState(db, "qa", { status: "waiting", statusNote: "Pick", questions: items }, "me");
    expect((await findState(db, "qa"))?.questionId).toBe(question!.id);
    expect((await getQuestion(db, "qa", question!.id)).items).toEqual(items);

    // Two concurrent replies: one is recorded, the other is told the question was answered.
    const results = await Promise.allSettled([
      answerQuestion(db, "qa", question!.id, [{ choice: 1 }], "owner"),
      answerQuestion(db, "qa", question!.id, [{ other: "C" }], "owner"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await findState(db, "qa")).toMatchObject({ status: "active", statusNote: null, questionId: null });
    const decisions = (await listJournal(db, "qa")).filter((e) => e.kind === "decision");
    expect(decisions).toHaveLength(1);
    expect((await getQuestion(db, "qa", question!.id)).answerSeq).toBe(decisions[0]!.seq);
  });

  it("expires a wait once and adds that to the status note", async () => {
    await createState(db, { id: "qx", title: "Q" }, "me");
    const { question } = await updateState(db, "qx", { status: "waiting", statusNote: "Pick" }, "me");
    await d1.prepare("UPDATE questions SET created_at = ? WHERE state_id = 'qx'").bind(new Date(Date.now() - 2 * 3600_000).toISOString()).run();
    const read = () => readQuestion(db, "qx", question!.id, { waiter: "mcp", mayWrite: true });
    const results = await Promise.all([read(), read()]);
    expect(results.map((r) => r.status)).toEqual(["expired", "expired"]);
    const state = await findState(db, "qx");
    expect(state?.status).toBe("waiting");
    expect(state?.statusNote?.match(/stopped waiting for an answer/g)).toHaveLength(1);
    expect((await getQuestion(db, "qx", question!.id)).waitExpiredAt).not.toBeNull();
  });

  it("gives concurrent creates with the same title different generated ids", async () => {
    await createState(db, { title: "Race" }, "me");
    const created = await Promise.all([1, 2, 3].map(() => createState(db, { title: "Race" }, "me")));
    expect(created.map((s) => s.id).sort()).toEqual(["race-2", "race-3", "race-4"]);
  });

  it("retries concurrent journal appends on the next seq", async () => {
    await createState(db, { id: "j", title: "J" }, "me");
    await Promise.all(Array.from({ length: 5 }, (_, i) => appendJournal(db, "j", "me", "note", `n${i}`)));
    expect((await listJournal(db, "j")).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads the newest entries before a seq, and one entry by seq", async () => {
    await createState(db, { id: "b", title: "B" }, "me");
    for (let i = 1; i <= 5; i++) await appendJournal(db, "b", "me", "note", `n${i}`);
    const latest = await listJournalBefore(db, "b", { before: Number.MAX_SAFE_INTEGER, limit: 2 });
    expect(latest.entries.map((e) => e.seq)).toEqual([4, 5]);
    expect(latest.olderBefore).toBe(4);
    const oldest = await listJournalBefore(db, "b", { before: 3, limit: 2 });
    expect(oldest).toMatchObject({ entries: [{ seq: 1 }, { seq: 2 }], olderBefore: null });
    expect((await getJournalEntry(db, "b", 3)).body).toBe("n3");
    await expect(getJournalEntry(db, "b", 9)).rejects.toMatchObject({ code: "journal_entry_not_found" });
  });

  it("searches the journal literally (long, non-ASCII, % and _) and by kind", async () => {
    await createState(db, { id: "q", title: "Q" }, "me");
    for (const [kind, body] of [
      ["decision", "Use SQLite"],
      ["report", "100% done with sqlite"],
      ["decision", "a_b"],
    ]) {
      await appendJournal(db, "q", "me", kind!, body!);
    }
    expect((await searchJournal(db, "q", { terms: ["sqlite"] })).entries.map((e) => e.seq)).toEqual([2, 1]);
    expect((await searchJournal(db, "q", { terms: ["100%"] })).entries.map((e) => e.seq)).toEqual([2]);
    expect((await searchJournal(db, "q", { terms: ["a_b"] })).entries.map((e) => e.seq)).toEqual([3]);
    expect((await searchJournal(db, "q", { terms: ["e_s"] })).entries).toEqual([]);
    // D1 rejects LIKE patterns over 50 bytes; long and Japanese terms must still work.
    await appendJournal(db, "q", "me", "note", `${"y".repeat(60)} 長い日本語の語句で検索できることを確かめる`);
    expect((await searchJournal(db, "q", { terms: ["y".repeat(60)] })).entries.map((e) => e.seq)).toEqual([4]);
    expect((await searchJournal(db, "q", { terms: ["長い日本語の語句で検索できることを確かめる"] })).entries.map((e) => e.seq)).toEqual([4]);
    expect((await searchJournal(db, "q", { terms: ["SQLITE"], kind: "decision" })).entries.map((e) => e.seq)).toEqual([1]);
    expect((await searchJournal(db, "q", { terms: [], kind: "decision", limit: 1 })).nextBefore).toBe(3);
  });

  it("writes the journal summary atomically and lets one concurrent writer win", async () => {
    await createState(db, { id: "m", title: "M" }, "me");
    await appendJournal(db, "m", "me", "note", "one");
    await d1.exec(
      "CREATE TRIGGER fail_touch_m BEFORE UPDATE ON states WHEN NEW.id = 'm' BEGIN SELECT RAISE(ABORT, 'touch'); END",
    );
    try {
      await expect(putSummary(db, "m", { content: "s", coveredThroughSeq: 1 }, null, "me")).rejects.toThrow(/touch/);
      expect(await count("journal_summary_revisions", "m")).toBe(0);
      expect(await findSummary(db, "m")).toBeUndefined();
    } finally {
      await d1.exec("DROP TRIGGER fail_touch_m");
    }
    const results = await Promise.allSettled([
      putSummary(db, "m", { content: "a", coveredThroughSeq: 1 }, 0, "me"),
      putSummary(db, "m", { content: "b", coveredThroughSeq: 1 }, 0, "me"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({
      code: "version_conflict",
    });
    expect(await count("journal_summary_revisions", "m")).toBe(1);
    expect((await findSummary(db, "m"))?.version).toBe(1);
  });
  it("resumes a long journal page by page from the summary", async () => {
    await createState(db, { id: "resume", title: "R" }, "me");
    for (let i = 1; i <= 60; i++) await appendJournal(db, "resume", "me", "report", `e${i}`);
    const seqs = (entries: { seq: number }[]) => [entries[0]?.seq, entries.at(-1)?.seq, entries.length];

    // No summary: read from 0, a page at a time, and keep the progress in the summary.
    expect(await findSummary(db, "resume")).toBeUndefined();
    expect(seqs(await listJournal(db, "resume", { after: 0, limit: 25 }))).toEqual([1, 25, 25]);
    expect(await lastJournalSeq(db, "resume")).toBe(60);
    await putSummary(db, "resume", { content: "through 25", coveredThroughSeq: 25 }, null, "me");

    // The next session starts from the summary and reads only what follows it.
    const c = (await findSummary(db, "resume"))!.coveredThroughSeq;
    expect(seqs(await listJournal(db, "resume", { after: c, limit: 25 }))).toEqual([26, 50, 25]);
    await putSummary(db, "resume", { content: "through 50", coveredThroughSeq: 50 }, 1, "me");
    await appendJournal(db, "resume", "me", "report", "late");
    expect(seqs(await listJournal(db, "resume", { after: 50, limit: 25 }))).toEqual([51, 61, 11]);
    // The page footer the routes build from these reads names the unread range on D1 as well.
    expect(journalFooter(25, await lastJournalSeq(db, "resume"))).toContain("Entries after #25 (through #61) are not shown");
  }, 30_000);

  it("stores an image in R2 and its row in D1, and reads both back", async () => {
    await createState(db, { id: "img", title: "Img" }, "me");
    const store = r2ImageStore(proxy.env.IMAGES);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
    const image = await uploadImage(db, store, "img", png, "me");
    expect(image).toMatchObject({ stateId: "img", contentType: "image/png", size: png.byteLength });
    expect((await proxy.env.IMAGES.head(`img/${image.id}`))?.httpMetadata?.contentType).toBe("image/png");
    const got = await getImage(db, store, "img", image.id);
    expect(got.data).toEqual(png);
    expect(await count("images", "img")).toBe(1);
    await expect(getImage(db, store, "img", "nope")).rejects.toMatchObject({ code: "image_not_found" });

    expect((await listImages(db, "img")).map((i) => i.id)).toEqual([image.id]);
    await deleteImage(db, store, "img", image.id);
    expect(await count("images", "img")).toBe(0);
    expect(await proxy.env.IMAGES.head(`img/${image.id}`)).toBeNull();
    await expect(deleteImage(db, store, "img", image.id)).rejects.toMatchObject({ code: "image_not_found" });
  });
  it("keeps one connection per pair and shows each side to its own state", async () => {
    await createState(db, { id: "conn-a", title: "A" }, "me");
    await createState(db, { id: "conn-b", title: "B" }, "me");
    await createConnection(db, "conn-b", { other: "conn-a", description: "A, seen from B", otherDescription: "B, seen from A" }, "me");
    await expect(
      createConnection(db, "conn-a", { other: "conn-b", description: "x", otherDescription: "y" }, "me"),
    ).rejects.toMatchObject({ code: "already_exists" });
    expect((await listConnections(db, "conn-a")).map((c) => [c.other.id, c.description])).toEqual([["conn-b", "B, seen from A"]]);
    expect((await listConnections(db, "conn-b")).map((c) => [c.other.id, c.description])).toEqual([["conn-a", "A, seen from B"]]);
    const updated = await updateConnection(db, "conn-a", "conn-b", { otherDescription: "Changed" }, "me");
    expect(updated).toMatchObject({ description: "B, seen from A", otherDescription: "Changed" });
    await deleteConnection(db, "conn-b", "conn-a");
    expect(await listConnections(db, "conn-a")).toEqual([]);
    await expect(deleteConnection(db, "conn-a", "conn-b")).rejects.toMatchObject({ code: "not_found" });
  });
});
