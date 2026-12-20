import { and, eq, isNull, sql } from "drizzle-orm";
import { atomic, type DB } from "./db";
import { journalEntries, questions, states, type QuestionAnswer, type QuestionItem } from "./db/schema";
import { ApiError, badRequest, isNotNullViolation, isUniqueViolation } from "./lib/errors";
import { nowIso, randomToken } from "./lib/util";
import { QUESTION_LIMITS, WAIT, type QUESTION_STATUSES } from "./ops/spec";
import { getState, lastJournalSeq, type JournalEntry, type State } from "./store";

/**
 * Questions: what an agent asks the human when it sets the status to waiting. Every change into waiting opens one
 * (with no items when the agent gave none: the status note is then the question, answered in the human's own words).
 * The human answers every item at once; the answers become one decision entry in the journal and the status goes back
 * to active. A question stops being open when the status leaves waiting or a new question replaces it.
 */

export type Question = typeof questions.$inferSelect;

export const newQuestionId = () => `q_${randomToken(9)}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Trims a string and joins its lines, so a question or a choice stays one line in the Markdown it is shown in. */
const oneLine = (v: string) => v.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();

/** Checks the questions an agent sent and returns them trimmed, without unknown fields. */
export function parseQuestionItems(value: unknown): QuestionItem[] {
  const L = QUESTION_LIMITS;
  if (!Array.isArray(value)) throw badRequest('questions must be an array such as [{"text": "Which name?", "options": [{"label": "dura"}]}].');
  if (value.length > L.items) throw badRequest(`questions has ${value.length} items; at most ${L.items} are allowed.`);
  return value.map((item, i) => {
    const at = `questions[${i}]`;
    if (!isObject(item)) throw badRequest(`${at} must be an object with text and options.`);
    const unknown = Object.keys(item).find((k) => k !== "text" && k !== "options");
    if (unknown) throw badRequest(`${at} has an unknown field "${unknown}" (use text and options).`);
    const text = typeof item.text === "string" ? oneLine(item.text) : "";
    if (!text) throw badRequest(`${at}.text is required and must be a non-blank string.`);
    if (text.length > L.text) throw badRequest(`${at}.text is longer than ${L.text} characters.`);
    const options = item.options ?? [];
    if (!Array.isArray(options)) throw badRequest(`${at}.options must be an array of {label, description}.`);
    if (options.length > L.options) throw badRequest(`${at}.options has ${options.length} items; at most ${L.options} are allowed.`);
    const labels = new Set<string>();
    return {
      text,
      options: options.map((o, j) => {
        const oat = `${at}.options[${j}]`;
        if (!isObject(o)) throw badRequest(`${oat} must be an object with label and an optional description.`);
        const extra = Object.keys(o).find((k) => k !== "label" && k !== "description");
        if (extra) throw badRequest(`${oat} has an unknown field "${extra}" (use label and description).`);
        const label = typeof o.label === "string" ? oneLine(o.label) : "";
        if (!label) throw badRequest(`${oat}.label is required and must be a non-blank string.`);
        if (label.length > L.label) throw badRequest(`${oat}.label is longer than ${L.label} characters.`);
        if (labels.has(label)) throw badRequest(`${at}.options has the label ${JSON.stringify(label)} twice.`);
        labels.add(label);
        if (o.description !== undefined && typeof o.description !== "string") throw badRequest(`${oat}.description must be a string.`);
        const description = o.description === undefined ? undefined : oneLine(o.description);
        if (description && description.length > L.description) throw badRequest(`${oat}.description is longer than ${L.description} characters.`);
        return description ? { label, description } : { label };
      }),
    };
  });
}

/**
 * Checks the human's answers: one per item (one for a question without items), each the index of a choice
 * (`{"choice": 0}`) or their own words (`{"other": "..."}`). Returns them with the label of each choice.
 */
export function parseAnswers(items: QuestionItem[], value: unknown): QuestionAnswer[] {
  const expected = Math.max(items.length, 1);
  if (!Array.isArray(value)) throw badRequest('answers must be an array such as [{"choice": 0}, {"other": "..."}].');
  if (value.length !== expected) {
    throw badRequest(`Answer every question: ${expected} answer${expected === 1 ? "" : "s"} expected, ${value.length} given.`);
  }
  return value.map((a, i): QuestionAnswer => {
    const at = `answers[${i}]`;
    const options = items[i]?.options ?? [];
    if (!isObject(a)) throw badRequest(`${at} must be {"choice": <index>} or {"other": "<text>"}.`);
    const keys = Object.keys(a);
    if (keys.length !== 1 || (keys[0] !== "choice" && keys[0] !== "other")) {
      throw badRequest(`${at} must have exactly one of choice or other.`);
    }
    if ("choice" in a) {
      const choice = a.choice;
      if (typeof choice !== "number" || !Number.isInteger(choice) || choice < 0 || choice >= options.length) {
        throw badRequest(
          options.length === 0
            ? `${at}: this question has no choices; answer with {"other": "<text>"}.`
            : `${at}.choice must be an integer from 0 to ${options.length - 1}.`,
        );
      }
      return { choice, label: options[choice]!.label };
    }
    const other = typeof a.other === "string" ? a.other.trim() : "";
    if (!other) throw badRequest(`${at}.other must be a non-blank string.`);
    if (other.length > QUESTION_LIMITS.other) throw badRequest(`${at}.other is longer than ${QUESTION_LIMITS.other} characters.`);
    return { other };
  });
}

/** The questions as Markdown, for the status entry of the journal and for show_state. */
export function questionItemsMarkdown(items: QuestionItem[]): string {
  return items
    .map((item, i) => {
      const options = item.options.map((o) => `   - ${o.label}${o.description ? ` — ${o.description}` : ""}`);
      return [`${i + 1}. ${item.text}`, ...options].join("\n");
    })
    .join("\n");
}

/** The body of the decision entry that records a reply. */
export function answerMarkdown(question: Question, note: string | null, answers: QuestionAnswer[]): string {
  const lines = [`Answered question ${question.id}. Status changed from **waiting** to **active**.`];
  if (note?.trim()) lines.push("", "**Status note**", "", note.trim());
  const items: (QuestionItem | undefined)[] = question.items.length > 0 ? question.items : [undefined];
  items.forEach((item, i) => {
    const a = answers[i]!;
    lines.push("");
    if (item) lines.push(`**${i + 1}. ${item.text}**`, "");
    lines.push("choice" in a ? `Answer: ${a.label}` : `Answer (in their own words):\n\n${a.other}`);
  });
  return lines.join("\n");
}

export async function findQuestion(db: DB, stateId: string, id: string): Promise<Question | undefined> {
  const [row] = await db
    .select()
    .from(questions)
    .where(and(eq(questions.stateId, stateId), eq(questions.id, id)));
  return row;
}

export async function getQuestion(db: DB, stateId: string, id: string): Promise<Question> {
  const row = await findQuestion(db, stateId, id);
  if (!row) throw new ApiError(404, "question_not_found", `Question "${id}" of state "${stateId}" was not found.`);
  return row;
}

/** The open question of a state, if it is waiting on one. */
export async function openQuestion(db: DB, state: State): Promise<Question | undefined> {
  if (state.status !== "waiting" || !state.questionId) return undefined;
  return findQuestion(db, state.id, state.questionId);
}

const WRITE_ATTEMPTS = 20;

/**
 * Records the human's reply to the open question: the answers as one decision entry in the journal, the question
 * as answered with that entry's seq, and the status back to active with the status note cleared. All of it is
 * written together, and only while the question is still the open one.
 */
export async function answerQuestion(
  db: DB,
  stateId: string,
  questionId: string,
  value: unknown,
  actor: string,
): Promise<{ state: State; previous: State; question: Question; entry: JournalEntry }> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const previous = await getState(db, stateId);
    const question = await getQuestion(db, stateId, questionId);
    if (question.answerSeq !== null) {
      throw new ApiError(409, "already_answered", `Question ${questionId} was already answered (journal #${question.answerSeq}).`, {
        answerSeq: question.answerSeq,
      });
    }
    if (previous.status !== "waiting" || previous.questionId !== questionId) {
      throw new ApiError(409, "question_closed", `Question ${questionId} is no longer open: the status changed or a newer question replaced it.`);
    }
    const answers = parseAnswers(question.items, value);
    const body = answerMarkdown(question, previous.statusNote, answers);
    const ts = nowIso();
    const seq = (await lastJournalSeq(db, stateId)) + 1;
    // The status note is in the entry, so a concurrent change to it makes the reply read the state again too.
    const stillOpen = and(
      eq(states.id, stateId),
      eq(states.status, "waiting"),
      eq(states.questionId, questionId),
      previous.statusNote === null ? isNull(states.statusNote) : eq(states.statusNote, previous.statusNote),
    );
    try {
      await atomic(db, [
        // The seq is NULL (failing the whole write) unless the question is still open, as in updateState.
        db
          .insert(journalEntries)
          .select(
            sql`select ${stateId}, case when exists (select 1 from ${states} where ${stillOpen}) then ${seq} end, ${actor}, 'decision', ${body}, ${ts}`,
          ),
        db
          .update(questions)
          .set({ answers, answeredBy: actor, answeredAt: ts, answerSeq: seq })
          .where(and(eq(questions.stateId, stateId), eq(questions.id, questionId), isNull(questions.answerSeq))),
        db.update(states).set({ status: "active", statusNote: null, questionId: null, updatedAt: ts }).where(eq(states.id, stateId)),
      ]);
      const state: State = { ...previous, status: "active", statusNote: null, questionId: null, updatedAt: ts };
      const entry: JournalEntry = { stateId, seq, actor, kind: "decision", body, createdAt: ts };
      return { state, previous, question: { ...question, answers, answeredBy: actor, answeredAt: ts, answerSeq: seq }, entry };
    } catch (err) {
      // Another writer took this seq, or the question stopped being open after it was read: read again.
      if (!isUniqueViolation(err) && !isNotNullViolation(err, "journal_entries.seq")) throw err;
    }
  }
  throw new ApiError(503, "busy", "Could not record the reply because of heavy concurrent writes. Please retry.");
}

/** The JSON of a question in API responses. */
export function questionJson(q: Question) {
  return {
    id: q.id,
    items: q.items,
    createdBy: q.createdBy,
    createdAt: q.createdAt,
    answered: q.answerSeq !== null,
    answers: q.answers,
    answeredBy: q.answeredBy,
    answeredAt: q.answeredAt,
    answerSeq: q.answerSeq,
    waitExpiredAt: q.waitExpiredAt,
  };
}

export type QuestionStatus = (typeof QUESTION_STATUSES)[number];
export type Waiter = "cli" | "mcp";

/** When the wait of the given waiter ends: WAIT.cliHours or WAIT.mcpMinutes after the question was asked. */
export function waitDeadline(question: Question, waiter: Waiter): string {
  const ms = waiter === "cli" ? WAIT.cliHours * 3600_000 : WAIT.mcpMinutes * 60_000;
  return new Date(Date.parse(question.createdAt) + ms).toISOString();
}

/**
 * Where a question stands: answered; closed (no longer open and never answered: the status left waiting or a newer
 * question replaced it); expired (still open, but past the waiter's deadline); or open.
 */
export function questionStatus(state: Pick<State, "status" | "questionId">, question: Question, waiter: Waiter | undefined, now: string): QuestionStatus {
  if (question.answerSeq !== null) return "answered";
  if (state.status !== "waiting" || state.questionId !== question.id) return "closed";
  if (waiter && now >= waitDeadline(question, waiter)) return "expired";
  return "open";
}

/** How often a held request reads the question again (one query each time). */
const WAIT_POLL_MS = 3000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A question with the status of its state and the state's open question, in one query. */
async function questionWithState(db: DB, stateId: string, questionId: string): Promise<{ question: Question; state: Pick<State, "status" | "questionId"> }> {
  const [row] = await db
    .select({ question: questions, status: states.status, questionId: states.questionId })
    .from(questions)
    .innerJoin(states, eq(states.id, questions.stateId))
    .where(and(eq(questions.stateId, stateId), eq(questions.id, questionId)));
  if (!row) {
    await getState(db, stateId); // not_found for a missing state
    throw new ApiError(404, "question_not_found", `Question "${questionId}" of state "${stateId}" was not found.`);
  }
  return { question: row.question, state: { status: row.status, questionId: row.questionId } };
}

/**
 * Reads a question and where it stands, holding the request up to `wait` seconds while it is open (or until `signal`
 * aborts, when the client went away). The first time a wait expires, the status note tells the human that the agent
 * stopped waiting (only for a token that may write the state); the status stays waiting, so a later reply still sets
 * it back to active.
 */
export async function readQuestion(
  db: DB,
  stateId: string,
  questionId: string,
  opts: { wait?: number; waiter?: Waiter; mayWrite: boolean; signal?: AbortSignal },
): Promise<{ question: Question; status: QuestionStatus }> {
  const until = Date.now() + Math.min(opts.wait ?? 0, WAIT.maxSeconds) * 1000;
  for (;;) {
    const { question, state } = await questionWithState(db, stateId, questionId);
    const status = questionStatus(state, question, opts.waiter, nowIso());
    if (status === "expired" && opts.waiter && question.waitExpiredAt === null && opts.mayWrite) {
      return { question: await noteExpiredWait(db, question, opts.waiter), status };
    }
    const left = until - Date.now();
    if (status !== "open" || left <= 0 || opts.signal?.aborted) return { question, status };
    await sleep(Math.min(WAIT_POLL_MS, left));
  }
}

/**
 * Records that a wait expired and adds that to the status note, together: the note is added only after the mark was
 * set at this time, only while the question is still the open one, and never twice (two writes may share the time).
 */
async function noteExpiredWait(db: DB, question: Question, waiter: Waiter): Promise<Question> {
  const ts = nowIso();
  const marker = `stopped waiting for an answer to question ${question.id}`;
  const line = `(The agent waiting with ${waiter === "cli" ? "the CLI" : "MCP"} ${marker} at ${ts}. You can still answer: the next session reads it in the journal.)`;
  const thisQuestion = and(eq(questions.stateId, question.stateId), eq(questions.id, question.id));
  await atomic(db, [
    db.update(questions).set({ waitExpiredAt: ts }).where(and(thisQuestion, isNull(questions.waitExpiredAt), isNull(questions.answerSeq))),
    db
      .update(states)
      .set({ statusNote: sql`coalesce(${states.statusNote} || char(10) || char(10), '') || ${line}`, updatedAt: ts })
      .where(
        and(
          eq(states.id, question.stateId),
          eq(states.status, "waiting"),
          eq(states.questionId, question.id),
          sql`exists (select 1 from ${questions} where ${thisQuestion} and ${questions.waitExpiredAt} = ${ts})`,
          sql`instr(coalesce(${states.statusNote}, ''), ${marker}) = 0`,
        ),
      ),
  ]);
  return getQuestion(db, question.stateId, question.id);
}

/** What the agent should do next, by where the question stands. */
function nextStep(question: Question, status: QuestionStatus, waiter: Waiter | undefined): string {
  switch (status) {
    case "answered":
      return `Answered. The status is active again: resume work with these answers (also in the journal as decision #${question.answerSeq}).`;
    case "closed":
      return "This question is no longer open and was never answered: the status changed or a newer question replaced it. Read the state again.";
    case "expired":
      return (
        "Expired: stop waiting and end the session. The status stays waiting, and the status note tells the human that you stopped. " +
        "If the human answers later, the next session reads the answer in the journal (a decision entry)."
      );
    case "open":
      return waiter === "mcp"
        ? "Not answered yet: call wait_for_answer again."
        : `Not answered yet. Wait with \`dura wait ${question.id}\` (in the background) or wait_for_answer.`;
  }
}

/** A question as Markdown: where it stands, the questions, the answers once given, and the next step. */
export function questionMarkdown(question: Question, status: QuestionStatus, waiter: Waiter | undefined, note: string | null): string {
  const lines = [`# Question ${question.id} (${status})`, "", `- asked by ${question.createdBy} at ${question.createdAt}`];
  if (waiter) lines.push(`- the wait (${waiter}) ends at ${waitDeadline(question, waiter)}`);
  if (question.waitExpiredAt) lines.push(`- a wait expired at ${question.waitExpiredAt}`);
  if (question.answerSeq !== null) lines.push(`- answered by ${question.answeredBy} at ${question.answeredAt} (journal #${question.answerSeq})`);
  lines.push("");
  if (question.items.length > 0) lines.push(questionItemsMarkdown(question.items));
  else lines.push(note?.trim() ? `The status note is the question:\n\n${note.trim()}` : "_The status note was the question._");
  if (question.answers) {
    lines.push("", "## Answers");
    const items: (QuestionItem | undefined)[] = question.items.length > 0 ? question.items : [undefined];
    items.forEach((item, i) => {
      const a = question.answers![i];
      if (!a) return;
      lines.push("", item ? `${i + 1}. ${item.text}` : "Answer:", "");
      lines.push("choice" in a ? `   Answer: ${a.label}` : `   Answer (in their own words):\n\n${a.other.replace(/^/gm, "   ")}`);
    });
  }
  lines.push("", `Next: ${nextStep(question, status, waiter)}`);
  return `${lines.join("\n")}\n`;
}
