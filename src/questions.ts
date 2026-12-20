import { and, eq, isNull, sql } from "drizzle-orm";
import { atomic, type DB } from "./db";
import { journalEntries, questions, states, type QuestionAnswer, type QuestionItem } from "./db/schema";
import { ApiError, badRequest, isNotNullViolation, isUniqueViolation } from "./lib/errors";
import { nowIso, randomToken } from "./lib/util";
import { QUESTION_LIMITS } from "./ops/spec";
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
  };
}
