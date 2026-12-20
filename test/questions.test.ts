import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { run, type Io } from "../cli/src/cli";
import { states, webhooks } from "../src/db/schema";
import { answerQuestion, getQuestion } from "../src/questions";
import { getState, listJournal, updateState } from "../src/store";
import { setup } from "./helpers";

const QUESTIONS = [
  { text: "Which name?", options: [{ label: "dura" }, { label: "agent-state", description: "longer, but says what it is" }] },
  { text: "Ship it this week?", options: [{ label: "Yes" }, { label: "No" }] },
];

async function ctx() {
  const c = await setup();
  const token = await c.tokenFor("agent");
  await c.call(token, "POST", "/api/states", { id: "s", title: "S" });
  return { ...c, token };
}

describe("questions", () => {
  it("opens a question with the questions when the status is set to waiting", async () => {
    const { call, token } = await ctx();
    const res = await call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Two things to decide.", questions: QUESTIONS });
    expect(res.status).toBe(200);
    const { state, question } = await res.json();
    expect(state.status).toBe("waiting");
    expect(question.id).toMatch(/^q_/);
    expect(state.questionId).toBe(question.id);
    expect(question.items).toEqual(QUESTIONS);
    expect(question.answered).toBe(false);

    const json = await (await call(token, "GET", "/api/states/s")).json();
    expect(json.question.id).toBe(question.id);

    const md = await (await call(token, "GET", "/api/states/s", undefined, { Accept: "text/markdown" })).text();
    expect(md).toContain(`## Open question ${question.id}`);
    expect(md).toContain("1. Which name?\n   - dura\n   - agent-state — longer, but says what it is\n2. Ship it this week?");

    const journal = await (await call(token, "GET", "/api/states/s/journal")).json();
    expect(journal.entries.at(-1).body).toBe(
      `Status changed from **active** to **waiting**.\n\nTwo things to decide.\n\nQuestions (${question.id}):\n\n` +
        "1. Which name?\n   - dura\n   - agent-state — longer, but says what it is\n2. Ship it this week?\n   - Yes\n   - No",
    );
  });

  it("opens a question without items when waiting has no questions, and keeps it while only the note changes", async () => {
    const { call, token, db } = await ctx();
    const first = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Q?" })).json();
    expect(first.question.items).toEqual([]);
    const noted = await (await call(token, "PATCH", "/api/states/s", { statusNote: "Q, reworded?" })).json();
    expect(noted.question).toBeUndefined();
    expect(noted.state.questionId).toBe(first.question.id);

    // New questions while waiting replace the open one.
    const replaced = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", questions: QUESTIONS })).json();
    expect(replaced.question.id).not.toBe(first.question.id);
    expect((await getState(db, "s")).questionId).toBe(replaced.question.id);

    // Leaving waiting closes it.
    await call(token, "PATCH", "/api/states/s", { status: "active" });
    expect((await getState(db, "s")).questionId).toBeNull();
    const json = await (await call(token, "GET", "/api/states/s")).json();
    expect(json.question).toBeNull();
    await expect(answerQuestion(db, "s", replaced.question.id, [{ choice: 0 }, { choice: 0 }], "owner")).rejects.toMatchObject({
      code: "question_closed",
    });
  });

  it("opens a new question when the state is set waiting again, and notifies a replaced question", async () => {
    const requests: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const c = await setup({ fetch: fakeFetch });
    await c.db.insert(webhooks).values({ id: "1", name: "phone", kind: "json", url: "https://hook.example.com/x" });
    const token = await c.tokenFor("agent");
    await c.call(token, "POST", "/api/states", { id: "s", title: "S" });

    const first = await (await c.call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Q?" })).json();
    await c.call(token, "PATCH", "/api/states/s", { status: "active" });
    const again = await (await c.call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Q?" })).json();
    expect(again.question.id).not.toBe(first.question.id);
    await c.flush();
    expect(requests).toHaveLength(2);

    // Asking again while waiting is notified too; only changing the note is not.
    const replaced = await (await c.call(token, "PATCH", "/api/states/s", { status: "waiting", questions: QUESTIONS })).json();
    await c.call(token, "PATCH", "/api/states/s", { statusNote: "Q, reworded?" });
    await c.flush();
    expect(requests).toHaveLength(3);
    const journal = await listJournal(c.db, "s", {});
    expect(journal.at(-2)?.body).toMatch(/^Question replaced \(status: \*\*waiting\*\*\)\.\n\nQ\?\n\nQuestions \(q_/);

    // Replacing the question and the note together is still told as a replaced question.
    const both = await updateState(c.db, "s", { status: "waiting", statusNote: "New note", questions: QUESTIONS.slice(0, 1) }, "agent");
    expect((await listJournal(c.db, "s", {})).at(-1)?.body).toMatch(/^Question replaced \(status: \*\*waiting\*\*\)\.\n\nNew note\n\nQuestions/);

    // The replaced questions can no longer be answered.
    await expect(answerQuestion(c.db, "s", replaced.question.id, [{ choice: 0 }, { choice: 1 }], "owner")).rejects.toMatchObject({ code: "question_closed" });
    await expect(answerQuestion(c.db, "s", again.question.id, [{ other: "x" }], "owner")).rejects.toMatchObject({ code: "question_closed" });
    await answerQuestion(c.db, "s", both.question!.id, [{ choice: 0 }], "owner");
  });

  it("gives a question to states waiting before questions existed", async () => {
    // The migrations up to 0002, a waiting state, then the questions migration.
    const sqlite = new Database(":memory:");
    const dir = resolve(__dirname, "../drizzle");
    const apply = (file: string) => {
      for (const stmt of readFileSync(join(dir, file), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
    };
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files.filter((f) => f < "0003")) apply(f);
    sqlite.exec("INSERT INTO states (id, title, status, status_note) VALUES ('w', 'W', 'waiting', 'Q?'), ('a', 'A', 'active', NULL)");
    apply(files.find((f) => f.startsWith("0003"))!);
    const rows = sqlite.prepare("SELECT id, question_id FROM states ORDER BY id").all() as { id: string; question_id: string | null }[];
    expect(rows[0]).toEqual({ id: "a", question_id: null });
    expect(rows[1]!.question_id).toMatch(/^q_[0-9a-f]{18}$/);
    expect(sqlite.prepare("SELECT state_id, id, items FROM questions").all()).toEqual([{ state_id: "w", id: rows[1]!.question_id, items: "[]" }]);

    // A waiting state without a question (e.g. one written by an older server) gets one when it is set waiting again.
    const { db, call, tokenFor } = await ctx();
    await call(await tokenFor("x"), "PATCH", "/api/states/s", { status: "waiting", statusNote: "Q?" });
    await db.update(states).set({ questionId: null });
    const { question } = await updateState(db, "s", { status: "waiting" }, "agent");
    expect(question?.id).toMatch(/^q_/);
    expect((await listJournal(db, "s", {})).at(-1)?.body).toBe("Question opened (status: **waiting**).\n\nQ?");
  });

  it("opens a question for a state created waiting", async () => {
    const { call, token } = await ctx();
    const { state } = await (await call(token, "POST", "/api/states", { id: "w", title: "W", status: "waiting", statusNote: "Q?" })).json();
    expect(state.questionId).toMatch(/^q_/);
  });

  it("rejects questions without waiting, and malformed questions", async () => {
    const { call, token, db } = await ctx();
    const bad = async (body: unknown, message: RegExp) => {
      const res = await call(token, "PATCH", "/api/states/s", body);
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toMatch(message);
    };
    await bad({ status: "active", questions: QUESTIONS }, /only for status waiting/);
    await bad({ questions: QUESTIONS }, /only for status waiting/);
    await bad({ status: "waiting", questions: { text: "x" } }, /must be an array/);
    await bad({ status: "waiting", questions: [{ text: " " }] }, /questions\[0\]\.text is required/);
    await bad({ status: "waiting", questions: [{ text: "x", choices: [] }] }, /unknown field "choices"/);
    await bad({ status: "waiting", questions: [{ text: "x", options: [{ label: "a" }, { label: "a" }] }] }, /twice/);
    await bad({ status: "waiting", questions: [{ text: "x", options: [{ label: "" }] }] }, /options\[0\]\.label is required/);
    await bad({ status: "waiting", questions: [{ text: "x", options: [{ label: "a", description: 1 }] }] }, /description must be a string/);
    await bad({ status: "waiting", questions: Array.from({ length: 11 }, () => ({ text: "x" })) }, /at most 10/);
    await bad({ status: "waiting", questions: [{ text: "x", options: Array.from({ length: 11 }, (_, i) => ({ label: `${i}` })) }] }, /at most 10/);
    await bad({ status: "waiting", questions: [{ text: "x".repeat(2001) }] }, /text is longer than 2000/);
    await bad({ status: "waiting", questions: [{ text: "x", options: [{ label: "x".repeat(201) }] }] }, /label is longer than 200/);
    await bad({ status: "waiting", questions: [{ text: "x", options: [{ label: "a", description: "x".repeat(1001) }] }] }, /description is longer than 1000/);
    // Nothing was written.
    expect((await getState(db, "s")).status).toBe("active");
    expect(await listJournal(db, "s", {})).toEqual([]);

    // At the limits, and with line breaks joined so each question and choice stays one line.
    const max = [
      ...Array.from({ length: 9 }, () => ({ text: "x" })),
      { text: "x".repeat(2000), options: Array.from({ length: 10 }, (_, i) => ({ label: `${i}`.padEnd(200, "y"), description: "d".repeat(1000) })) },
    ];
    expect((await call(token, "PATCH", "/api/states/s", { status: "waiting", questions: max })).status).toBe(200);
    const { question } = await (
      await call(token, "PATCH", "/api/states/s", { status: "waiting", questions: [{ text: "Which\n## name?", options: [{ label: "a\n- b", description: " c\r\nd " }] }] })
    ).json();
    expect(question.items).toEqual([{ text: "Which ## name?", options: [{ label: "a - b", description: "c d" }] }]);
    await expect(answerQuestion(db, "s", question.id, [{ other: "x".repeat(10001) }], "owner")).rejects.toThrow(/longer than 10000/);
    await answerQuestion(db, "s", question.id, [{ other: "x".repeat(10000) }], "owner");
  });

  it("records a reply as one decision entry and sets the status back to active", async () => {
    const { call, token, db } = await ctx();
    const { question } = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Decide.", questions: QUESTIONS })).json();

    await expect(answerQuestion(db, "s", question.id, [{ choice: 1 }], "owner")).rejects.toThrow(/2 answers expected, 1 given/);
    await expect(answerQuestion(db, "s", question.id, [{ choice: 2 }, { choice: 0 }], "owner")).rejects.toThrow(/from 0 to 1/);
    await expect(answerQuestion(db, "s", question.id, [{ choice: 0 }, { other: "  " }], "owner")).rejects.toThrow(/non-blank/);
    await expect(answerQuestion(db, "s", question.id, [{ choice: 0, other: "x" }, { choice: 0 }], "owner")).rejects.toThrow(/exactly one/);
    await expect(answerQuestion(db, "s", "q_nope", [], "owner")).rejects.toMatchObject({ code: "question_not_found" });

    const { state, entry } = await answerQuestion(db, "s", question.id, [{ choice: 1 }, { other: "Next week,\nafter the review." }], "owner");
    expect(state).toMatchObject({ status: "active", statusNote: null, questionId: null });
    expect(await getState(db, "s")).toMatchObject({ status: "active", statusNote: null, questionId: null });
    expect(entry.kind).toBe("decision");
    expect(entry.actor).toBe("owner");
    expect(entry.body).toBe(
      `Answered question ${question.id}. Status changed from **waiting** to **active**.\n\n**Status note**\n\nDecide.\n\n` +
        "**1. Which name?**\n\nAnswer: agent-state\n\n**2. Ship it this week?**\n\nAnswer (in their own words):\n\nNext week,\nafter the review.",
    );
    const journal = await listJournal(db, "s", {});
    expect(journal.at(-1)).toMatchObject({ seq: entry.seq, kind: "decision" });

    const answered = await getQuestion(db, "s", question.id);
    expect(answered).toMatchObject({
      answers: [{ choice: 1, label: "agent-state" }, { other: "Next week,\nafter the review." }],
      answeredBy: "owner",
      answerSeq: entry.seq,
    });
    await expect(answerQuestion(db, "s", question.id, [{ choice: 0 }, { choice: 0 }], "owner")).rejects.toMatchObject({
      code: "already_answered",
    });
  });

  it("takes one free-text answer for a question without items", async () => {
    const { call, token, db } = await ctx();
    const { question } = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Keep v1?" })).json();
    await expect(answerQuestion(db, "s", question.id, [{ choice: 0 }], "owner")).rejects.toThrow(/no choices/);
    const { entry } = await answerQuestion(db, "s", question.id, [{ other: "Yes, for a year." }], "owner");
    expect(entry.body).toBe(
      `Answered question ${question.id}. Status changed from **waiting** to **active**.\n\n**Status note**\n\nKeep v1?\n\nAnswer (in their own words):\n\nYes, for a year.`,
    );
  });

  it("records only one of two concurrent replies", async () => {
    const { call, token, db } = await ctx();
    const { question } = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", questions: QUESTIONS })).json();
    const [a, b] = await Promise.allSettled([
      answerQuestion(db, "s", question.id, [{ choice: 0 }, { choice: 0 }], "owner"),
      answerQuestion(db, "s", question.id, [{ choice: 1 }, { choice: 1 }], "owner"),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(b).toMatchObject({ status: "rejected", reason: { code: "already_answered" } });
    expect((await listJournal(db, "s", {})).filter((e) => e.kind === "decision")).toHaveLength(1);
  });

  it("reads the state again when it changes between reading and writing a reply", async () => {
    const { call, token, db } = await ctx();
    const { question } = await (await call(token, "PATCH", "/api/states/s", { status: "waiting", statusNote: "Q?", questions: QUESTIONS })).json();
    // The status change lands after the reply has read the state and before it writes, so the reply's entry gets no seq.
    const [reply, change] = await Promise.allSettled([
      answerQuestion(db, "s", question.id, [{ choice: 0 }, { choice: 0 }], "owner"),
      updateState(db, "s", { status: "active" }, "agent"),
    ]);
    expect(change.status).toBe("fulfilled");
    expect(reply).toMatchObject({ status: "rejected", reason: { code: "question_closed" } });
    expect((await listJournal(db, "s", {})).map((e) => e.kind)).toEqual(["status", "status"]);
    expect((await getQuestion(db, "s", question.id)).answerSeq).toBeNull();

    // A concurrent change of the note alone also makes the reply read again, so its entry has the latest note.
    const reopened = await updateState(db, "s", { status: "waiting", statusNote: "Old", questions: QUESTIONS }, "agent");
    const [answered] = await Promise.all([
      answerQuestion(db, "s", reopened.question!.id, [{ choice: 0 }, { choice: 0 }], "owner"),
      updateState(db, "s", { statusNote: "New" }, "agent"),
    ]);
    expect(answered.entry.body).toContain("**Status note**\n\nNew");
  });

  it("takes the questions from a JSON file in the CLI and from an argument in MCP", async () => {
    const { app, token } = await ctx();
    let stdout = "";
    let stderr = "";
    const io: Io = {
      env: { DURA_URL: "http://localhost", DURA_TOKEN: token, DURA_STATE: "s" },
      fetch: (url, init) => app.request(url, init) as unknown as Promise<Response>,
      readStdin: async () => JSON.stringify(QUESTIONS.slice(0, 1)),
      readFile: async (path) => (path === "q.json" ? JSON.stringify(QUESTIONS) : "not json"),
      stdout: (t) => (stdout += t),
      stderr: (t) => (stderr += t),
    };
    expect(await run(["status", "waiting", "--note", "Decide.", "--questions", "q.json"], io)).toBe(0);
    expect(stderr).toMatch(/^Status of s is now waiting\. Opened question q_\S+ \(2 questions\)\.\n$/);
    stderr = "";
    expect(await run(["status", "waiting", "--questions", "-"], io)).toBe(0);
    expect(stderr).toMatch(/\(1 question\)\./);
    stderr = "";
    expect(await run(["status", "waiting", "--questions", "bad.json"], io)).toBe(2);
    expect(stderr).toContain("--questions must be a JSON file (bad.json)");
    stderr = "";
    expect(await run(["status", "waiting", "--questions", "-", "--token-stdin"], { ...io, readStdin: async () => token })).toBe(2);
    expect(stderr).toContain("stdin already carries the token");

    const rpc = async (method: string, params: unknown) =>
      (
        await app.request("/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json();
    const tools = (await rpc("tools/list", {})).result.tools;
    const setStatus = tools.find((t: { name: string }) => t.name === "set_status");
    expect(setStatus.inputSchema.properties.questions.type).toBe("array");
    expect(setStatus.inputSchema.properties.questions.items.required).toEqual(["text"]);
    const called = await rpc("tools/call", { name: "set_status", arguments: { state: "s", status: "waiting", questions: QUESTIONS } });
    expect(called.result.content[0].text).toMatch(/Opened question q_\S+ \(2 questions\)\./);
    const invalid = await rpc("tools/call", { name: "set_status", arguments: { state: "s", status: "active", questions: QUESTIONS } });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.content[0].text).toContain("only for status waiting");
  });
});
