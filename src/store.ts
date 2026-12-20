import { and, asc, count, desc, eq, gt, inArray, isNull, lt, max, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { atomic, type DB, type Write } from "./db";
import {
  journalEntries,
  questions,
  journalSummaries,
  journalSummaryRevisions,
  sectionRevisions,
  sections,
  states,
  type StateStatus,
} from "./db/schema";
import { ApiError, badRequest, isNotNullViolation, isUniqueViolation, notFound } from "./lib/errors";
import { ID_PATTERN, nowIso, SECTION_NAME_PATTERN, slugify } from "./lib/util";
import { JOURNAL_LIMIT, REVISION_LIMIT, SEARCH_LIMIT } from "./ops/spec";
import { connectionsMarkdown, type Connection } from "./connections";
import { newQuestionId, parseQuestionItems, questionItemsMarkdown, type Question } from "./questions";

export type State = typeof states.$inferSelect;
export type Section = typeof sections.$inferSelect;
export type SectionRevision = typeof sectionRevisions.$inferSelect;
export type JournalEntry = typeof journalEntries.$inferSelect;
export type JournalSummary = typeof journalSummaries.$inferSelect;
export type JournalSummaryRevision = typeof journalSummaryRevisions.$inferSelect;

const STATUS_ORDER = sql`case ${states.status} when 'waiting' then 0 when 'active' then 1 when 'completed' then 2 else 3 end`;

export async function listStates(db: DB, opts: { ids?: string[] | null; status?: StateStatus } = {}): Promise<State[]> {
  const conds = [];
  if (opts.ids) {
    if (opts.ids.length === 0) return [];
    conds.push(inArray(states.id, opts.ids));
  }
  if (opts.status) conds.push(eq(states.status, opts.status));
  return db
    .select()
    .from(states)
    .where(and(...conds))
    .orderBy(STATUS_ORDER, desc(states.updatedAt));
}

export async function findState(db: DB, id: string): Promise<State | undefined> {
  const [row] = await db.select().from(states).where(eq(states.id, id));
  return row;
}

export async function getState(db: DB, id: string): Promise<State> {
  const row = await findState(db, id);
  if (!row) throw notFound(`State "${id}"`);
  return row;
}

export function assertStatus(status: unknown): asserts status is StateStatus {
  if (!["active", "waiting", "completed", "abandoned"].includes(status as string)) {
    throw badRequest(`status must be one of active, waiting, completed, abandoned (got ${JSON.stringify(status)}).`);
  }
}

export function assertSectionName(name: string) {
  if (!SECTION_NAME_PATTERN.test(name)) {
    throw badRequest(
      `Invalid section name "${name}". Use lowercase letters, digits, "-", "_" or "." (max 64 chars), e.g. "goal", "plan", "tasks".`,
    );
  }
}

export async function createState(
  db: DB,
  input: { id?: string; title: string; status?: StateStatus; statusNote?: string | null; sections?: Record<string, string> },
  actor: string,
): Promise<State> {
  const title = input.title?.trim();
  if (!title) throw badRequest("title is required.");
  if (input.status !== undefined) assertStatus(input.status);
  for (const name of Object.keys(input.sections ?? {})) assertSectionName(name);

  const id = input.id?.trim();
  if (id) {
    if (!ID_PATTERN.test(id)) {
      throw badRequest(`Invalid id "${id}". Use lowercase letters, digits, "-" or "_" (max 64 chars).`);
    }
    return insertState(db, id, title, input, actor);
  }

  // A generated id can be taken by a concurrent create between the lookup and the insert: then the next free one is tried.
  const base = slugify(title) || "state";
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const candidate = await uniqueSlug(db, base);
    try {
      return await insertState(db, candidate, title, input, actor);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "already_exists")) throw err;
    }
  }
  // Every attempt lost. The caller did not choose the id, so it is told to retry rather than that the id exists.
  throw new ApiError(503, "busy", "Could not create the state because of heavy concurrent writes. Please retry.");
}

async function insertState(
  db: DB,
  id: string,
  title: string,
  input: { status?: StateStatus; statusNote?: string | null; sections?: Record<string, string> },
  actor: string,
): Promise<State> {
  const ts = nowIso();
  const status = input.status ?? "active";
  // A state created waiting opens a question like any change into waiting (with no items: the note is the question).
  const questionId = status === "waiting" ? newQuestionId() : null;
  // The state and its initial sections are written together, so a failure never leaves a half-created state.
  const writes: [Write, ...Write[]] = [
    db.insert(states).values({
      id,
      title,
      status,
      statusNote: input.statusNote ?? null,
      questionId,
      createdAt: ts,
      updatedAt: ts,
    }),
  ];
  if (questionId) writes.push(db.insert(questions).values({ stateId: id, id: questionId, items: [], createdBy: actor, createdAt: ts }));
  for (const [name, content] of Object.entries(input.sections ?? {})) {
    writes.push(...sectionWrites(db, { stateId: id, name, content, version: 1, actor, ts }));
  }
  try {
    await atomic(db, writes);
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError(409, "already_exists", `State "${id}" already exists.`);
    throw err;
  }
  return getState(db, id);
}

async function uniqueSlug(db: DB, base: string): Promise<string> {
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    if (!(await findState(db, candidate))) return candidate;
  }
}

/** How many times a write retries when a concurrent writer took the journal seq (or changed what it read) first. */
const WRITE_ATTEMPTS = 20;

export async function updateState(
  db: DB,
  id: string,
  patch: { title?: string; status?: StateStatus; statusNote?: string | null; questions?: unknown },
  actor: string,
): Promise<{ state: State; previous: State; question?: Question }> {
  const title = patch.title?.trim();
  const statusNote = patch.statusNote === undefined ? undefined : patch.statusNote || null;

  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const previous = await getState(db, id); // A missing state is a 404 before the patch is checked.
    if (title === "") throw badRequest("title must not be empty.");
    if (patch.status !== undefined) assertStatus(patch.status);
    const status = patch.status ?? previous.status;
    const note = statusNote === undefined ? previous.statusNote : statusNote;
    if (patch.questions !== undefined && status !== "waiting") {
      throw badRequest("questions are only for status waiting: pass status waiting with them.");
    }
    const items = patch.questions === undefined ? undefined : parseQuestionItems(patch.questions);
    const ts = nowIso();
    const values: Partial<State> = { updatedAt: ts };
    if (title !== undefined) values.title = title;

    // A change into waiting, or new questions while waiting, opens a new question; leaving waiting closes it.
    // A state left waiting without a question (from before questions existed) gets one the next time it is set waiting.
    const opens = status === "waiting" && (previous.status !== "waiting" || previous.questionId === null || items !== undefined);
    const question: Question | undefined = opens
      ? {
          stateId: id,
          id: newQuestionId(),
          items: items ?? [],
          createdBy: actor,
          createdAt: ts,
          answers: null,
          answeredBy: null,
          answeredAt: null,
          answerSeq: null,
          waitExpiredAt: null,
        }
      : undefined;
    const questionId = question ? question.id : status === "waiting" ? previous.questionId : null;

    if (status === previous.status && note === previous.statusNote && questionId === previous.questionId) {
      // The status and its note stay as they are, so they are not written: a concurrent change to them is kept.
      await db.update(states).set(values).where(eq(states.id, id));
      return { state: { ...previous, ...values }, previous };
    }

    // The change and its status entry are written together, and only if the status, note and question are still
    // what was read. Otherwise the entry's seq is NULL, which fails the whole write; the state is then read again and
    // the patch applied on top of it. So of two concurrent changes, each is recorded (and notified) from the status it replaced.
    values.status = status;
    values.statusNote = note;
    values.questionId = questionId;
    const head =
      status !== previous.status
        ? `Status changed from **${previous.status}** to **${status}**.`
        : question && previous.questionId !== null
          ? `Question replaced (status: **${status}**).`
          : question && note === previous.statusNote
            ? `Question opened (status: **${status}**).`
            : `Status note updated (status: **${status}**).`;
    const parts = [head];
    if (note) parts.push(note);
    // The questions are kept in the journal too; a question without items is the status note above.
    if (question && question.items.length > 0) parts.push(`Questions (${question.id}):\n\n${questionItemsMarkdown(question.items)}`);
    const body = parts.join("\n\n");
    const seq = (await lastJournalSeq(db, id)) + 1;
    const unchanged = and(
      eq(states.id, id),
      eq(states.status, previous.status),
      previous.statusNote === null ? isNull(states.statusNote) : eq(states.statusNote, previous.statusNote),
      previous.questionId === null ? isNull(states.questionId) : eq(states.questionId, previous.questionId),
    );
    try {
      const writes: [Write, ...Write[]] = [
        db
          .insert(journalEntries)
          .select(
            sql`select ${id}, case when exists (select 1 from ${states} where ${unchanged}) then ${seq} end, ${actor}, 'status', ${body}, ${ts}`,
          ),
      ];
      if (question) writes.push(db.insert(questions).values(question));
      writes.push(db.update(states).set(values).where(eq(states.id, id)));
      await atomic(db, writes);
      // Built from what this call wrote, not read again: a later concurrent change is not reported (and notified) as this one.
      return { state: { ...previous, ...values }, previous, question };
    } catch (err) {
      // Another writer took this seq, or changed the status or note after it was read.
      if (!isUniqueViolation(err) && !isNotNullViolation(err, "journal_entries.seq")) throw err;
    }
  }
  throw new ApiError(503, "busy", "Could not update the state because of heavy concurrent writes. Please retry.");
}

/** A query that bumps the state's updatedAt; run it with atomic() alongside the write it records. */
function touchState(db: DB, id: string) {
  return db.update(states).set({ updatedAt: nowIso() }).where(eq(states.id, id));
}

// ---------------------------------------------------------------------------
// Sections

export async function listSections(db: DB, stateId: string): Promise<Section[]> {
  return db.select().from(sections).where(eq(sections.stateId, stateId)).orderBy(asc(sections.name));
}

export async function findSection(db: DB, stateId: string, name: string): Promise<Section | undefined> {
  const [row] = await db
    .select()
    .from(sections)
    .where(and(eq(sections.stateId, stateId), eq(sections.name, name)));
  return row;
}

export async function getSection(db: DB, stateId: string, name: string): Promise<Section> {
  await getState(db, stateId);
  const row = await findSection(db, stateId, name);
  if (!row) throw notFound(`Section "${name}" of state "${stateId}"`);
  return row;
}

type Versioned = { version: number; updatedBy: string; updatedAt: string };

/**
 * 409 for a stale write to a versioned document (a section or the journal summary).
 * `what` names it mid-sentence; `reread` says how to re-read it and re-apply the change.
 */
function versionConflict(what: string, reread: string, sent: number, current: Versioned | undefined): ApiError {
  const currentVersion = current?.version ?? 0;
  const who = current ? ` (last written by ${current.updatedBy} at ${current.updatedAt})` : "";
  return new ApiError(
    409,
    "version_conflict",
    `You sent version ${sent}, but ${what} is now at version ${currentVersion}${who}. ` +
      `${reread}, and retry with If-Match: ${currentVersion}.`,
    { currentVersion, sentVersion: sent },
  );
}

/** 428 for a write without If-Match to a versioned document that already exists. `What` starts the sentence. */
function versionRequired(What: string, current: Versioned): ApiError {
  return new ApiError(
    428,
    "precondition_required",
    `${What} already exists (version ${current.version}). Send If-Match: ${current.version} ` +
      `with the version you based your edit on, so concurrent edits are not lost.`,
    { currentVersion: current.version },
  );
}

function conflict(stateId: string, name: string, sent: number, current: Section | undefined): ApiError {
  return versionConflict(
    `section "${name}"`,
    `Re-read it with GET /api/states/${stateId}/sections/${name}, re-apply your change to the latest content`,
    sent,
    current,
  );
}

/**
 * The queries that store one version of a section: its revision, then the latest content.
 * The revision goes first so that its primary key (the optimistic lock) fails before anything else is written.
 */
function sectionWrites(
  db: DB,
  w: { stateId: string; name: string; content: string; version: number; actor: string; ts: string },
): [Write, Write] {
  const { stateId, name, content, version, actor, ts } = w;
  return [
    db.insert(sectionRevisions).values({ stateId, name, version, content, updatedBy: actor, createdAt: ts }),
    db
      .insert(sections)
      .values({ stateId, name, content, version, updatedBy: actor, updatedAt: ts })
      .onConflictDoUpdate({
        target: [sections.stateId, sections.name],
        set: { content, version, updatedBy: actor, updatedAt: ts },
      }),
  ];
}

/**
 * Writes the full content of a section.
 * expectedVersion is the version the caller based its edit on (0 = section must not exist yet);
 * null means the caller sent no If-Match, which is only allowed when creating.
 */
export async function putSection(
  db: DB,
  stateId: string,
  name: string,
  content: string,
  expectedVersion: number | null,
  actor: string,
): Promise<Section> {
  assertSectionName(name);
  await getState(db, stateId);
  const current = await findSection(db, stateId, name);
  if (expectedVersion === null) {
    if (current) throw versionRequired(`Section "${name}"`, current);
    expectedVersion = 0;
  }
  if ((current?.version ?? 0) !== expectedVersion) throw conflict(stateId, name, expectedVersion, current);

  const version = expectedVersion + 1;
  const ts = nowIso();
  try {
    // Claiming the revision row is the lock: only one writer can create version N+1.
    // The revision, the latest content and the state's updatedAt are written together,
    // so a failure never leaves a revision without the matching section (or the reverse).
    await atomic(db, [...sectionWrites(db, { stateId, name, content, version, actor, ts }), touchState(db, stateId)]);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(stateId, name, expectedVersion, await findSection(db, stateId, name));
    throw err;
  }
  return (await findSection(db, stateId, name))!;
}

/** old/new partial replacement, the same model as the edit tools of coding agents. */
export async function replaceInSection(
  db: DB,
  stateId: string,
  name: string,
  edit: { old: string; new: string; replaceAll?: boolean },
  expectedVersion: number,
  actor: string,
): Promise<Section> {
  if (typeof edit.old !== "string" || edit.old === "") throw badRequest("old must be a non-empty string.");
  if (typeof edit.new !== "string") throw badRequest("new must be a string.");
  if (edit.old === edit.new) throw badRequest("old and new are identical; nothing to change.");
  const current = await getSection(db, stateId, name);
  if (current.version !== expectedVersion) throw conflict(stateId, name, expectedVersion, current);

  const count = current.content.split(edit.old).length - 1;
  if (count === 0) {
    throw new ApiError(
      422,
      "old_not_found",
      `The old text was not found in section "${name}" (version ${current.version}). ` +
        `Re-read the section and copy the text to replace exactly, including whitespace.`,
    );
  }
  if (count > 1 && !edit.replaceAll) {
    throw new ApiError(
      422,
      "old_not_unique",
      `The old text occurs ${count} times in section "${name}". ` +
        `Include more surrounding text to make it unique, or set replaceAll to replace every occurrence.`,
      { occurrences: count },
    );
  }
  const content = edit.replaceAll
    ? current.content.split(edit.old).join(edit.new)
    : current.content.replace(edit.old, () => edit.new);
  return putSection(db, stateId, name, content, expectedVersion, actor);
}

/** Options of a page of versions, newest first: only versions below `before`, at most `limit` of them. */
export interface RevisionPage {
  before?: number;
  limit?: number;
}

/**
 * Reads one page of versions, newest first: the rows matching `conditions` with a version below `opts.before`,
 * fetched with one row more than the limit to tell whether an older page remains. `nextBefore` is the `before`
 * of the next page (the oldest version returned), or null when no older version remains.
 */
async function versionPage<T extends { version: number }>(
  opts: RevisionPage,
  version: SQLiteColumn,
  conditions: SQL[],
  fetch: (where: SQL | undefined, limit: number) => Promise<T[]>,
): Promise<{ revisions: T[]; nextBefore: number | null }> {
  const limit = Math.min(Math.max(opts.limit ?? REVISION_LIMIT.default, 1), REVISION_LIMIT.max);
  const where = opts.before === undefined ? conditions : [...conditions, lt(version, opts.before)];
  const rows = await fetch(and(...where), limit + 1);
  const revisions = rows.slice(0, limit);
  return { revisions, nextBefore: rows.length > limit ? revisions.at(-1)!.version : null };
}

export async function listRevisions(
  db: DB,
  stateId: string,
  name: string,
  opts: RevisionPage = {},
): Promise<{ revisions: SectionRevision[]; nextBefore: number | null }> {
  await getSection(db, stateId, name);
  const conditions = [eq(sectionRevisions.stateId, stateId), eq(sectionRevisions.name, name)];
  return versionPage(opts, sectionRevisions.version, conditions, (where, limit) =>
    db.select().from(sectionRevisions).where(where).orderBy(desc(sectionRevisions.version)).limit(limit),
  );
}

// ---------------------------------------------------------------------------
// Journal

export async function listJournal(
  db: DB,
  stateId: string,
  opts: { after?: number; limit?: number } = {},
): Promise<JournalEntry[]> {
  const limit = Math.min(Math.max(opts.limit ?? JOURNAL_LIMIT.default, 1), JOURNAL_LIMIT.max);
  return db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.stateId, stateId), gt(journalEntries.seq, opts.after ?? 0)))
    .orderBy(asc(journalEntries.seq))
    .limit(limit);
}

/**
 * The newest `limit` entries with seq < before, returned oldest first. `olderBefore` is the
 * smallest seq returned when older entries remain (pass it as the next `before`), or null.
 */
export async function listJournalBefore(
  db: DB,
  stateId: string,
  opts: { before: number; limit?: number },
): Promise<{ entries: JournalEntry[]; olderBefore: number | null }> {
  const limit = Math.min(Math.max(opts.limit ?? JOURNAL_LIMIT.default, 1), JOURNAL_LIMIT.max);
  const rows = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.stateId, stateId), lt(journalEntries.seq, opts.before)))
    .orderBy(desc(journalEntries.seq))
    .limit(limit + 1);
  const entries = rows.slice(0, limit).reverse();
  return { entries, olderBefore: rows.length > limit ? entries[0]!.seq : null };
}

/** At most this many search terms, so one query cannot build an unbounded LIKE chain. */
export const SEARCH_MAX_TERMS = 10;
export const SEARCH_MAX_QUERY = 500;

/**
 * Splits a search query into terms: whitespace separates terms and "double quotes" keep a phrase
 * (an unclosed quote runs to the end). Every term must occur in the body (AND).
 */
export function searchTerms(q: string): string[] {
  const terms: string[] = [];
  for (const m of q.matchAll(/"([^"]*)(?:"|$)|([^\s"]+)/g)) {
    const term = (m[1] ?? m[2] ?? "").trim();
    if (term) terms.push(term);
  }
  return terms;
}

/**
 * Journal entries whose body contains every term (ASCII letters ignore case) and whose kind matches,
 * newest first, with seq < before. `nextBefore` is the `before` for the next page, or null when no
 * older match remains.
 */
export async function searchJournal(
  db: DB,
  stateId: string,
  opts: { terms: string[]; kind?: string; before?: number; limit?: number },
): Promise<{ entries: JournalEntry[]; nextBefore: number | null }> {
  const limit = Math.min(Math.max(opts.limit ?? SEARCH_LIMIT.default, 1), SEARCH_LIMIT.max);
  const conditions = [eq(journalEntries.stateId, stateId)];
  if (opts.before !== undefined) conditions.push(lt(journalEntries.seq, opts.before));
  if (opts.kind !== undefined) conditions.push(eq(journalEntries.kind, opts.kind));
  for (const term of opts.terms) {
    // instr, not LIKE: D1 rejects LIKE patterns over 50 bytes ("pattern too complex"), which a long
    // or Japanese term reaches quickly, and instr needs no escaping. lower() folds ASCII only, like LIKE.
    conditions.push(sql`instr(lower(${journalEntries.body}), lower(${term})) > 0`);
  }
  const rows = await db
    .select()
    .from(journalEntries)
    .where(and(...conditions))
    .orderBy(desc(journalEntries.seq))
    .limit(limit + 1);
  const entries = rows.slice(0, limit);
  return { entries, nextBefore: rows.length > limit ? entries.at(-1)!.seq : null };
}

export async function getJournalEntry(db: DB, stateId: string, seq: number): Promise<JournalEntry> {
  await getState(db, stateId);
  const [row] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.stateId, stateId), eq(journalEntries.seq, seq)));
  if (!row) {
    // A code of its own, so clients can tell "no such entry" from "no such state" (not_found).
    throw new ApiError(404, "journal_entry_not_found", `State "${stateId}" has no journal entry #${seq}.`);
  }
  return row;
}

/** Character count used by maxChars: Unicode code points, so an excerpt never splits a surrogate pair. */
export function excerpt(body: string, maxChars: number | undefined): { body: string; truncated: boolean; totalChars: number } {
  // Callers only read totalChars when maxChars is set, so skip counting otherwise.
  if (maxChars === undefined) return { body, truncated: false, totalChars: body.length };
  const chars = Array.from(body);
  if (chars.length <= maxChars) return { body, truncated: false, totalChars: chars.length };
  return { body: chars.slice(0, maxChars).join(""), truncated: true, totalChars: chars.length };
}

/**
 * The fence of a code block left open at the end of `text`, following CommonMark: a backtick opening
 * fence has no backtick in its info string, and a closing fence uses the same character, is at least
 * as long and has nothing after it. Fences nested in lists or quotes (indented further) are not
 * tracked; missing one only leaves the excerpt as unbalanced as it was cut.
 */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  // CRLF bodies (pasted from Windows) must match too: "." and "[ \t]" do not match "\r".
  for (const line of text.split(/\r?\n/)) {
    if (open === undefined) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m && !(m[1]![0] === "`" && m[2]!.includes("`"))) open = m[1];
    } else {
      const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (fence && fence[0] === open[0] && fence.length >= open.length) open = undefined;
    }
  }
  return open;
}

/**
 * The end of a forward (after) page: the seq to continue from, and whether newer entries remain unread.
 * latestSeq is read alongside the page, so an entry appended in between can make it older than the page
 * (then nothing newer is known) or newer (then the entry is reported unread): either way nothing is called read
 * that was not shown. Without latestSeq the page cannot tell, so it only gives the seq.
 */
export function journalFooter(last: number, latestSeq?: number): string {
  if (latestSeq !== undefined && latestSeq > last) {
    return (
      `Last journal seq: ${last}. Entries after #${last} (through #${latestSeq}) are not shown and have not been read. ` +
      `Continue with after=${last}.`
    );
  }
  return `Last journal seq: ${last}.${latestSeq === undefined ? "" : " No newer entries."} Read entries appended later with after=${last}.`;
}

/** Said of an empty forward page whose `after` is past the newest entry, so that cursor is not kept. */
export function beyondLatest(after: number, latestSeq: number): string {
  return (
    `after=${after} is beyond the latest journal entry (#${latestSeq}). ` +
    `Entries appended later start at #${latestSeq + 1}, so continue with after=${latestSeq}.`
  );
}

/** One journal entry as Markdown. With maxChars, a longer body is cut and the cut is stated with where to read it all. */
export function journalEntryMarkdown(stateId: string, e: JournalEntry, maxChars?: number): string {
  // Counted on the stored body, like the JSON response, so both report the same totalChars.
  const x = excerpt(e.body, maxChars);
  let text = x.body.trim();
  // A cut inside a fenced code block would leave it open and swallow the notice and the next entries.
  if (x.truncated) {
    // Judge the cut line as it is in the whole body: a cut inside "``` a`b" must not make it look like a fence.
    // A cut right after a newline ends a line, so the next line is not part of the excerpt.
    const lineEnd = x.body.endsWith("\n") ? x.body.length : e.body.indexOf("\n", x.body.length);
    // Slicing at "\n" keeps the "\r" of a CRLF line, which the fence patterns would not match.
    const fence = openFence((lineEnd === -1 ? e.body : e.body.slice(0, lineEnd)).replace(/\r$/, ""));
    if (fence) text += `\n${fence}`;
  }
  const lines = [`### #${e.seq} ${e.kind} by ${e.actor} at ${e.createdAt}`, "", text];
  if (x.truncated) {
    lines.push(
      "",
      `_[Truncated: showing ${maxChars} of ${x.totalChars} characters. Read the whole entry with ` +
        `GET /api/states/${encodeURIComponent(stateId)}/journal/${e.seq} (CLI: \`dura journal ${e.seq}\`, MCP: get_journal_entry).]_`,
    );
  }
  return lines.join("\n");
}

/** Where a page of the web UI's journal starts: entries below `before`, entries above `after`, or the newest. */
export type JournalCursor = { before: number } | { after: number } | undefined;

/**
 * A page of entries, newest first, for the web UI. The REST API keeps the oldest-first `listJournal`.
 * The page is fixed by a seq cursor, not an offset, so entries appended while someone is paging do not
 * shift it. `before` gives the newest `limit` entries below it; `after` gives the oldest `limit` entries
 * above it, or the newest page when no more than `limit` remain above it, which can repeat entries of
 * the page the reader came from (nothing is skipped). The returned `cursor` is undefined when the page
 * is the newest one, so links from it do not keep a cursor that later entries would leave behind.
 * `newer` and `older` say whether entries remain on either side of the page.
 */
export async function journalPage(
  db: DB,
  stateId: string,
  opts: { limit: number; cursor: JournalCursor },
): Promise<{ entries: JournalEntry[]; cursor: JournalCursor; newer: boolean; older: boolean }> {
  const ofState = eq(journalEntries.stateId, stateId);
  const exists = async (where: SQL) =>
    (await db.select({ seq: journalEntries.seq }).from(journalEntries).where(and(ofState, where)).limit(1)).length > 0;
  let { cursor } = opts;
  if (cursor && "after" in cursor) {
    const rows = await db
      .select()
      .from(journalEntries)
      .where(and(ofState, gt(journalEntries.seq, cursor.after)))
      .orderBy(asc(journalEntries.seq))
      .limit(opts.limit + 1);
    if (rows.length > opts.limit) {
      const entries = rows.slice(0, opts.limit).reverse();
      return { entries, cursor, newer: true, older: await exists(lt(journalEntries.seq, entries.at(-1)!.seq)) };
    }
    cursor = undefined;
  }
  // Both the newest page and a `before` page are the newest entries below a seq.
  const { entries, olderBefore } = await listJournalBefore(db, stateId, {
    before: cursor?.before ?? Number.MAX_SAFE_INTEGER,
    limit: opts.limit,
  });
  // A cursor whose page is empty (below the first entry) shows the newest page.
  if (entries.length === 0 && cursor) return journalPage(db, stateId, { limit: opts.limit, cursor: undefined });
  entries.reverse();
  const newer = cursor !== undefined && (await exists(gt(journalEntries.seq, entries[0]!.seq)));
  return { entries, cursor: newer ? cursor : undefined, newer, older: olderBefore !== null };
}

export async function countJournal(db: DB, stateId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(journalEntries).where(eq(journalEntries.stateId, stateId));
  return row?.n ?? 0;
}

export async function lastJournalSeq(db: DB, stateId: string): Promise<number> {
  const [row] = await db
    .select({ seq: max(journalEntries.seq) })
    .from(journalEntries)
    .where(eq(journalEntries.stateId, stateId));
  return row?.seq ?? 0;
}

/** Append-only, so concurrent writers never conflict; seq is assigned by the server. */
export async function appendJournal(
  db: DB,
  stateId: string,
  actor: string,
  kind: string,
  body: string,
): Promise<JournalEntry> {
  kind = kind.trim() || "note";
  if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(kind)) {
    throw badRequest(`Invalid kind "${kind}". Use a short lowercase word such as report, decision or note.`);
  }
  if (!body.trim()) throw badRequest("body must not be empty.");
  await getState(db, stateId);
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const seq = (await lastJournalSeq(db, stateId)) + 1;
    const entry = { stateId, seq, actor, kind, body, createdAt: nowIso() };
    try {
      await atomic(db, [db.insert(journalEntries).values(entry), touchState(db, stateId)]);
      return entry;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Another writer took this seq; try the next one.
    }
  }
  throw new ApiError(503, "busy", "Could not append to the journal because of heavy concurrent writes. Please retry.");
}

// ---------------------------------------------------------------------------
// Journal summary: what a new session reads instead of the whole journal.

export async function findSummary(db: DB, stateId: string): Promise<JournalSummary | undefined> {
  const [row] = await db.select().from(journalSummaries).where(eq(journalSummaries.stateId, stateId));
  return row;
}

export async function getSummary(db: DB, stateId: string): Promise<JournalSummary> {
  await getState(db, stateId);
  const row = await findSummary(db, stateId);
  if (!row) {
    // A code of its own, so clients can tell "no summary yet" from "no such state" (not_found).
    throw new ApiError(
      404,
      "summary_not_found",
      `State "${stateId}" has no journal summary yet. Read the journal from the start (after=0), ` +
        `then write one with PUT /api/states/${stateId}/summary.`,
    );
  }
  return row;
}

function summaryConflict(stateId: string, sent: number, current: JournalSummary | undefined): ApiError {
  return versionConflict(
    "the journal summary",
    `Re-read it with GET /api/states/${stateId}/summary, read the journal after its coveredThroughSeq, ` +
      `merge your summary into it`,
    sent,
    current,
  );
}

export async function listSummaryRevisions(
  db: DB,
  stateId: string,
  opts: RevisionPage = {},
): Promise<{ revisions: JournalSummaryRevision[]; nextBefore: number | null }> {
  await getSummary(db, stateId);
  const conditions = [eq(journalSummaryRevisions.stateId, stateId)];
  return versionPage(opts, journalSummaryRevisions.version, conditions, (where, limit) =>
    db.select().from(journalSummaryRevisions).where(where).orderBy(desc(journalSummaryRevisions.version)).limit(limit),
  );
}

/**
 * Writes the journal summary and the journal seq it covers, as one version.
 * expectedVersion works as in putSection: 0 = must not exist yet, null = no If-Match (only allowed when creating).
 * coveredThroughSeq is never moved by the server: the writer states which entries the content reflects,
 * so entries appended while the summary was being written are not skipped by the next session.
 */
export async function putSummary(
  db: DB,
  stateId: string,
  input: { content: string; coveredThroughSeq: number },
  expectedVersion: number | null,
  actor: string,
): Promise<JournalSummary> {
  const { content, coveredThroughSeq } = input;
  if (!Number.isSafeInteger(coveredThroughSeq) || coveredThroughSeq < 0) {
    throw badRequest("coveredThroughSeq must be a non-negative integer: the last journal seq the summary reflects.");
  }
  if (!content.trim()) throw badRequest("content must not be empty.");
  await getState(db, stateId);
  const current = await findSummary(db, stateId);
  if (expectedVersion === null) {
    if (current) throw versionRequired("The journal summary", current);
    expectedVersion = 0;
  }
  if ((current?.version ?? 0) !== expectedVersion) throw summaryConflict(stateId, expectedVersion, current);
  const lastSeq = await lastJournalSeq(db, stateId);
  if (coveredThroughSeq > lastSeq) {
    throw new ApiError(
      422,
      "seq_out_of_range",
      `coveredThroughSeq ${coveredThroughSeq} is beyond the last journal seq ${lastSeq}. ` +
        `Set it to the last seq you actually read and reflected in the summary.`,
      { lastSeq },
    );
  }

  const version = expectedVersion + 1;
  const ts = nowIso();
  try {
    // As in putSection, claiming the revision row is the lock, and everything is written together.
    await atomic(db, [
      db
        .insert(journalSummaryRevisions)
        .values({ stateId, version, content, coveredThroughSeq, updatedBy: actor, createdAt: ts }),
      db
        .insert(journalSummaries)
        .values({ stateId, content, coveredThroughSeq, version, updatedBy: actor, updatedAt: ts })
        .onConflictDoUpdate({
          target: journalSummaries.stateId,
          set: { content, coveredThroughSeq, version, updatedBy: actor, updatedAt: ts },
        }),
      touchState(db, stateId),
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) throw summaryConflict(stateId, expectedVersion, await findSummary(db, stateId));
    throw err;
  }
  return (await findSummary(db, stateId))!;
}

// ---------------------------------------------------------------------------
// Markdown export: everything an agent needs to resume work, in one document.

export function renderStateMarkdown(
  state: State,
  secs: Section[],
  journal: JournalEntry[],
  after: number,
  summary?: JournalSummary,
  maxChars?: number,
  latestSeq?: number,
  question?: Question,
  connections: Connection[] = [],
): string {
  const lines: string[] = [];
  lines.push(`# ${state.title}`, "");
  lines.push(`- id: ${state.id}`);
  lines.push(`- status: ${state.status}`);
  lines.push(`- updated: ${state.updatedAt}`);
  // Right after the status, before the sections: what other states this one relates to (only this state's side).
  if (connections.length > 0) lines.push("", "## Connections", "", connectionsMarkdown(connections).trimEnd());
  if (state.statusNote) lines.push("", "## Status note", "", state.statusNote.trim());
  if (question) {
    lines.push("", `## Open question ${question.id}`, "");
    lines.push(
      question.items.length > 0 ? questionItemsMarkdown(question.items) : "_The status note is the question._",
      "",
      "_Waiting for the human's decision._",
    );
  }
  lines.push("");
  if (summary) {
    lines.push("## Journal summary", "");
    lines.push(
      `<!-- version: ${summary.version}, covers journal through #${summary.coveredThroughSeq}, ` +
        `updated by ${summary.updatedBy} at ${summary.updatedAt} -->`,
      "",
    );
    lines.push(summary.content.trim() || "_(empty)_", "");
    lines.push(
      `_This summary reflects the journal through #${summary.coveredThroughSeq}. ` +
        `To resume, read only the entries after it (after=${summary.coveredThroughSeq})._`,
      "",
    );
  }
  if (secs.length === 0) {
    lines.push("_No sections yet._", "");
  }
  for (const s of secs) {
    lines.push(`## Section: ${s.name}`, "");
    lines.push(`<!-- version: ${s.version}, updated by ${s.updatedBy} at ${s.updatedAt} -->`, "");
    lines.push(s.content.trim() || "_(empty)_", "");
  }
  lines.push(after > 0 ? `## Journal (after #${after})` : "## Journal", "");
  if (journal.length === 0) lines.push("_No entries._", "");
  for (const e of journal) lines.push(journalEntryMarkdown(state.id, e, maxChars), "");
  const last = journal.at(-1)?.seq ?? after;
  const beyond = journal.length === 0 && latestSeq !== undefined && after > latestSeq;
  lines.push("---", "", beyond ? beyondLatest(after, latestSeq) : journalFooter(last, latestSeq), "");
  return lines.join("\n");
}
