import { Hono, type Context } from "hono";
import { assertWrite, canRead, canWrite, publicOrigin } from "../auth";
import {
  connectionsMarkdown,
  createConnection,
  deleteConnection,
  listConnections,
  updateConnection,
  type Connection,
} from "../connections";
import type { StateStatus } from "../db/schema";
import type { AppEnv } from "../env";
import { guideMarkdown } from "../guide";
import { getImage, imageMarkdown, imagePath, uploadImage, type Image } from "../images";
import { ApiError, badRequest } from "../lib/errors";
import { notifyStatusChange } from "../notify";
import { registerOperations, type Handlers, type Input } from "../ops/http";
import { OPERATIONS } from "../ops/spec";
import { openQuestion, questionJson, questionMarkdown, readQuestion, waitDeadline, type Waiter } from "../questions";
import {
  appendJournal,
  beyondLatest,
  createState,
  excerpt,
  findSummary,
  getSection,
  getState,
  getJournalEntry,
  getSummary,
  journalEntryMarkdown,
  journalFooter,
  lastJournalSeq,
  listJournal,
  listJournalBefore,
  listRevisions,
  listSummaryRevisions,
  listSections,
  listStates,
  putSection,
  putSummary,
  renderStateMarkdown,
  replaceInSection,
  SEARCH_MAX_QUERY,
  SEARCH_MAX_TERMS,
  searchJournal,
  searchTerms,
  updateState,
  type JournalEntry,
  type JournalSummary,
  type Section,
} from "../store";

export const api = new Hono<AppEnv>();

/** Markdown (or plain text) was asked for: by Accept, or by ?format=md. Errors follow the same choice (src/app.ts). */
export const wantsMarkdown = (c: Context<AppEnv>) =>
  /text\/(markdown|plain)/.test(c.req.header("Accept") ?? "") || c.req.query("format") === "md";

const markdown = (c: Context<AppEnv>, body: string, status: 200 | 201 = 200) =>
  c.body(body, status, { "Content-Type": "text/markdown; charset=utf-8" });

function sectionJson(s: Section) {
  return { name: s.name, content: s.content, version: s.version, updatedBy: s.updatedBy, updatedAt: s.updatedAt };
}

function summaryJson(s: JournalSummary) {
  return {
    content: s.content,
    coveredThroughSeq: s.coveredThroughSeq,
    version: s.version,
    updatedBy: s.updatedBy,
    updatedAt: s.updatedAt,
  };
}

/** With maxChars, every entry also says whether its body was cut and how long the whole body is. */
function journalJson(e: JournalEntry, maxChars?: number) {
  const base = { seq: e.seq, actor: e.actor, kind: e.kind, body: e.body, createdAt: e.createdAt };
  if (maxChars === undefined) return base;
  const x = excerpt(e.body, maxChars);
  return { ...base, body: x.body, truncated: x.truncated, totalChars: x.totalChars };
}

function journalMarkdown(
  stateId: string,
  entries: JournalEntry[],
  page: { after: number; latestSeq: number } | { before: number; olderBefore: number | null; latestSeq: number },
  maxChars?: number,
) {
  if (entries.length === 0) {
    if (!("after" in page)) return `_No journal entries before #${page.before}._\n`;
    return page.after > page.latestSeq
      ? `_No journal entries after #${page.after}._ ${beyondLatest(page.after, page.latestSeq)}\n`
      : `_No journal entries after #${page.after}._\n`;
  }
  const parts = entries.map((e) => `${journalEntryMarkdown(stateId, e, maxChars)}\n`);
  const last = entries.at(-1)!.seq;
  // A full forward page leaves newer entries unread: say so, so the page is not taken as the end.
  if ("after" in page) return `${parts.join("\n")}\n---\n\n${journalFooter(last, page.latestSeq)}\n`;
  let text = `${parts.join("\n")}\n---\n\nLast journal seq: ${last}.\n`;
  if ("before" in page && page.latestSeq > last) {
    // Paging backwards from an older seq: say that newer entries exist, so "last" is not taken as the latest.
    text +=
      `Newer entries after #${last} (through #${page.latestSeq}) are not shown and have not been read. ` +
      `Read them with after=${last}.\n`;
  }
  if ("before" in page && page.olderBefore !== null) {
    text +=
      `Older entries before #${page.olderBefore} are not shown and have not been read. ` +
      `Continue with before=${page.olderBefore}.\n`;
  }
  return text;
}

function searchMarkdown(
  stateId: string,
  entries: JournalEntry[],
  search: { q?: string; kind?: string; before?: number; nextBefore: number | null },
  maxChars?: number,
) {
  const what = [search.q !== undefined && `q=${JSON.stringify(search.q)}`, search.kind !== undefined && `kind=${search.kind}`]
    .filter(Boolean)
    .join(", ");
  const range = search.before !== undefined ? ` before #${search.before}` : "";
  const reminder =
    "_Search finds past entries; it does not replace reading the journal after the summary's covered seq._\n";
  if (entries.length === 0) return `_No journal entries match ${what}${range}._\n\n${reminder}`;
  const parts = entries.map((e) => `${journalEntryMarkdown(stateId, e, maxChars)}\n`);
  let text = `# Journal search: ${what}${range} (newest first)\n\n${parts.join("\n")}\n---\n\n`;
  text +=
    search.nextBefore !== null
      ? `More matches before #${search.nextBefore} are not shown. Continue with before=${search.nextBefore}.\n`
      : "No more matches.\n";
  return `${text}${reminder}`;
}

/**
 * Every version, newest first. Each body sits in a code fence longer than any backtick run in it, so
 * headings in a body cannot be mistaken for the version headings and the text comes back as written.
 */
function revisionsMarkdown(
  what: string,
  revisions: { version: number; content: string; updatedBy: string; createdAt: string; coveredThroughSeq?: number }[],
  nextBefore: number | null,
  maxChars?: number,
) {
  const parts = revisions.map((r) => {
    const covered = r.coveredThroughSeq !== undefined ? `, covers journal through #${r.coveredThroughSeq}` : "";
    const head = `## Version ${r.version}${covered}\n\nBy ${r.updatedBy} at ${r.createdAt}.\n\n`;
    if (r.content === "") return `${head}_(empty)_\n`;
    const chars = [...r.content];
    const cut = maxChars !== undefined && chars.length > maxChars;
    const body = cut ? chars.slice(0, maxChars).join("") : r.content;
    const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const note = cut ? `\n_[Truncated: showing ${maxChars} of ${chars.length} characters. Read the whole version without maxChars.]_\n` : "";
    return `${head}${fence}markdown\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}\n${note}`;
  });
  const more =
    nextBefore !== null
      ? `\n---\n\nOlder versions before ${nextBefore} are not shown. Continue with before=${nextBefore}.\n`
      : "";
  return `# ${what}: ${revisions.length} version${revisions.length === 1 ? "" : "s"}, newest first\n\n${parts.join("\n")}${more}`;
}

function imageJson(image: Image, alt?: string) {
  return {
    id: image.id,
    stateId: image.stateId,
    contentType: image.contentType,
    size: image.size,
    createdBy: image.createdBy,
    createdAt: image.createdAt,
    url: imagePath(image.stateId, image.id),
    markdown: imageMarkdown(image, alt),
  };
}

/** A connection as one state sees it. Reads give only this state's side; writes also echo the other side. */
function connectionJson(c: Connection, side: "this" | "both" = "this") {
  return {
    stateId: c.stateId,
    other: c.other,
    description: c.description,
    ...(side === "both" ? { otherDescription: c.otherDescription } : {}),
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    updatedBy: c.updatedBy,
    updatedAt: c.updatedAt,
  };
}

const str = (input: Input, key: string) => input[key] as string;
const optStr = (input: Input, key: string) => input[key] as string | undefined;
const optInt = (input: Input, key: string) => input[key] as number | undefined;

const handlers: Handlers = {
  guide: (c) => markdown(c, guideMarkdown(publicOrigin(c))),

  listStates: async (c, input, actor) => {
    const ids = actor.type === "token" ? actor.stateIds : null;
    const rows = await listStates(c.get("deps").db, { ids, status: input.status as StateStatus | undefined });
    if (wantsMarkdown(c)) {
      const lines = rows.map((s) => `- **${s.id}** [${s.status}] ${s.title}${s.statusNote ? ` - ${s.statusNote.split("\n")[0]}` : ""}`);
      return markdown(c, `# States\n\n${lines.join("\n") || "_No states._"}\n`);
    }
    return c.json({ states: rows });
  },

  createState: async (c, input, actor) => {
    const state = await createState(
      c.get("deps").db,
      {
        id: optStr(input, "id"),
        title: str(input, "title"),
        status: input.status as StateStatus | undefined,
        statusNote: (input.statusNote ?? undefined) as string | undefined,
        sections: input.sections as Record<string, string> | undefined,
      },
      actor.name,
    );
    return c.json({ state }, 201);
  },

  showState: async (c, input, actor) => {
    const id = str(input, "id");
    const { db } = c.get("deps");
    const after = optInt(input, "after") ?? 0;
    const maxChars = optInt(input, "maxChars");
    const state = await getState(db, id);
    const [sections, summary, journal, latestSeq, question, connections] = await Promise.all([
      listSections(db, id),
      findSummary(db, id),
      listJournal(db, id, { after, limit: optInt(input, "limit") }),
      lastJournalSeq(db, id),
      openQuestion(db, state),
      // A connection to a state the token cannot read is left out: its description would tell about that state.
      listConnections(db, id, (other) => canRead(actor, other)),
    ]);
    if (wantsMarkdown(c)) {
      return markdown(c, renderStateMarkdown(state, sections, journal, after, summary, maxChars, latestSeq, question, connections));
    }
    return c.json({
      state,
      connections: connections.map((x) => connectionJson(x)),
      question: question ? questionJson(question) : null,
      summary: summary ? summaryJson(summary) : null,
      sections: sections.map(sectionJson),
      journal: journal.map((e) => journalJson(e, maxChars)),
      latestSeq,
    });
  },

  listConnections: async (c, input, actor) => {
    const id = str(input, "id");
    const { db } = c.get("deps");
    await getState(db, id);
    const list = await listConnections(db, id, (other) => canRead(actor, other));
    if (wantsMarkdown(c)) {
      return markdown(c, `# Connections of ${id}\n\n${list.length > 0 ? connectionsMarkdown(list) : "_No connections._\n"}`);
    }
    return c.json({ connections: list.map((x) => connectionJson(x)) });
  },

  // A connection is written by a token that can write both states (the route checked the one in the path).
  createConnection: async (c, input, actor) => {
    const other = str(input, "other").trim();
    assertWrite(actor, other);
    const connection = await createConnection(
      c.get("deps").db,
      str(input, "id"),
      { other, description: str(input, "description"), otherDescription: str(input, "otherDescription") },
      actor.name,
    );
    return c.json({ connection: connectionJson(connection, "both") }, 201);
  },

  updateConnection: async (c, input, actor) => {
    const other = str(input, "other");
    assertWrite(actor, other);
    const patch = { description: optStr(input, "description"), otherDescription: optStr(input, "otherDescription") };
    const connection = await updateConnection(c.get("deps").db, str(input, "id"), other, patch, actor.name);
    return c.json({ connection: connectionJson(connection, "both") });
  },

  deleteConnection: async (c, input, actor) => {
    const id = str(input, "id");
    const other = str(input, "other");
    assertWrite(actor, other);
    await deleteConnection(c.get("deps").db, id, other);
    return c.json({ deleted: { stateId: id, other } });
  },

  getQuestion: async (c, input, actor) => {
    const { db } = c.get("deps");
    const id = str(input, "id");
    const waiter = input.waiter as Waiter | undefined;
    const { question, status } = await readQuestion(db, id, str(input, "questionId"), {
      wait: optInt(input, "wait"),
      waiter,
      mayWrite: canWrite(actor, id),
      signal: c.req.raw.signal,
    });
    c.header("X-Question-Status", status);
    if (wantsMarkdown(c)) {
      const note = question.items.length === 0 && status !== "answered" ? (await getState(db, id)).statusNote : null;
      return markdown(c, questionMarkdown(question, status, waiter, note));
    }
    return c.json({ question: { ...questionJson(question), status, expiresAt: waiter ? waitDeadline(question, waiter) : null } });
  },

  updateState: async (c, input, actor) => {
    const deps = c.get("deps");
    const patch = {
      title: optStr(input, "title"),
      status: input.status as StateStatus | undefined,
      statusNote: input.statusNote as string | null | undefined,
      questions: input.questions,
    };
    const { state, previous, question } = await updateState(deps.db, str(input, "id"), patch, actor.name);
    notifyStatusChange(deps, state, previous, actor.name, publicOrigin(c), question !== undefined);
    return c.json({ state, ...(question ? { question: questionJson(question) } : {}) });
  },

  getSection: async (c, input) => {
    const section = await getSection(c.get("deps").db, str(input, "id"), str(input, "name"));
    c.header("ETag", `"${section.version}"`);
    if (wantsMarkdown(c)) return markdown(c, section.content);
    return c.json({ section: sectionJson(section) });
  },

  putSection: async (c, input, actor) => {
    const version = optInt(input, "version") ?? null;
    const section = await putSection(c.get("deps").db, str(input, "id"), str(input, "name"), str(input, "content"), version, actor.name);
    c.header("ETag", `"${section.version}"`);
    return c.json({ section: sectionJson(section) });
  },

  replaceInSection: async (c, input, actor) => {
    const edit = { old: str(input, "old"), new: str(input, "new"), replaceAll: input.replaceAll as boolean | undefined };
    const section = await replaceInSection(c.get("deps").db, str(input, "id"), str(input, "name"), edit, input.version as number, actor.name);
    c.header("ETag", `"${section.version}"`);
    return c.json({ section: sectionJson(section) });
  },

  listSectionRevisions: async (c, input) => {
    const name = str(input, "name");
    const page = { before: optInt(input, "before"), limit: optInt(input, "limit") };
    const { revisions, nextBefore } = await listRevisions(c.get("deps").db, str(input, "id"), name, page);
    if (wantsMarkdown(c)) return markdown(c, revisionsMarkdown(`Section ${name}`, revisions, nextBefore, optInt(input, "maxChars")));
    return c.json({
      revisions: revisions.map((r) => ({
        version: r.version,
        content: r.content,
        updatedBy: r.updatedBy,
        createdAt: r.createdAt,
      })),
      nextBefore,
    });
  },

  getSummary: async (c, input) => {
    const summary = await getSummary(c.get("deps").db, str(input, "id"));
    c.header("ETag", `"${summary.version}"`);
    if (wantsMarkdown(c)) {
      c.header("X-Covered-Through-Seq", String(summary.coveredThroughSeq));
      return markdown(c, summary.content);
    }
    return c.json({ summary: summaryJson(summary) });
  },

  listSummaryRevisions: async (c, input) => {
    const page = { before: optInt(input, "before"), limit: optInt(input, "limit") };
    const { revisions, nextBefore } = await listSummaryRevisions(c.get("deps").db, str(input, "id"), page);
    if (wantsMarkdown(c)) return markdown(c, revisionsMarkdown("Journal summary", revisions, nextBefore, optInt(input, "maxChars")));
    return c.json({
      revisions: revisions.map((r) => ({
        version: r.version,
        content: r.content,
        coveredThroughSeq: r.coveredThroughSeq,
        updatedBy: r.updatedBy,
        createdAt: r.createdAt,
      })),
      nextBefore,
    });
  },

  putSummary: async (c, input, actor) => {
    const summary = await putSummary(
      c.get("deps").db,
      str(input, "id"),
      { content: str(input, "content"), coveredThroughSeq: input.coveredThroughSeq as number },
      optInt(input, "version") ?? null,
      actor.name,
    );
    c.header("ETag", `"${summary.version}"`);
    return c.json({ summary: summaryJson(summary) });
  },

  readJournal: async (c, input) => {
    const id = str(input, "id");
    const { db } = c.get("deps");
    const after = optInt(input, "after");
    const before = optInt(input, "before");
    const limit = optInt(input, "limit");
    const maxChars = optInt(input, "maxChars");
    await getState(db, id);
    if (before !== undefined) {
      // Newest first in the query, oldest first in the response, like after.
      const [{ entries, olderBefore }, latestSeq] = await Promise.all([
        listJournalBefore(db, id, { before, limit }),
        lastJournalSeq(db, id),
      ]);
      if (wantsMarkdown(c)) return markdown(c, journalMarkdown(id, entries, { before, olderBefore, latestSeq }, maxChars));
      return c.json({ entries: entries.map((e) => journalJson(e, maxChars)), olderBefore, latestSeq });
    }
    const [entries, latestSeq] = await Promise.all([listJournal(db, id, { after: after ?? 0, limit }), lastJournalSeq(db, id)]);
    if (wantsMarkdown(c)) return markdown(c, journalMarkdown(id, entries, { after: after ?? 0, latestSeq }, maxChars));
    return c.json({ entries: entries.map((e) => journalJson(e, maxChars)), latestSeq });
  },

  searchJournal: async (c, input) => {
    const id = str(input, "id");
    const { db } = c.get("deps");
    const q = optStr(input, "q")?.trim();
    const kind = optStr(input, "kind")?.trim();
    const before = optInt(input, "before");
    const maxChars = optInt(input, "maxChars");
    if (q !== undefined && [...q].length > SEARCH_MAX_QUERY) throw badRequest(`q must be at most ${SEARCH_MAX_QUERY} characters.`);
    const terms = q !== undefined ? searchTerms(q) : [];
    // q = '""' has no terms, so it would match everything like an empty q.
    if (terms.length === 0 && kind === undefined) throw badRequest(OPERATIONS.searchJournal.anyOfMessage);
    if (terms.length > SEARCH_MAX_TERMS) throw badRequest(`q may have at most ${SEARCH_MAX_TERMS} terms.`);
    await getState(db, id);
    const { entries, nextBefore } = await searchJournal(db, id, { terms, kind, before, limit: optInt(input, "limit") });
    if (wantsMarkdown(c)) return markdown(c, searchMarkdown(id, entries, { q, kind, before, nextBefore }, maxChars));
    return c.json({ entries: entries.map((e) => journalJson(e, maxChars)), nextBefore });
  },

  getJournalEntry: async (c, input) => {
    const id = str(input, "id");
    const entry = await getJournalEntry(c.get("deps").db, id, input.seq as number);
    if (wantsMarkdown(c)) return markdown(c, `${journalEntryMarkdown(id, entry)}\n`);
    return c.json({ entry: journalJson(entry) });
  },

  uploadImage: async (c, input, actor) => {
    const { db, images } = c.get("deps");
    const image = await uploadImage(db, images, str(input, "id"), input.data as Uint8Array, actor.name);
    return c.json({ image: imageJson(image, optStr(input, "alt")) }, 201);
  },

  getImage: async (c, input) => {
    const { db, images } = c.get("deps");
    const { image, data } = await getImage(db, images, str(input, "id"), str(input, "imageId"));
    // An image never changes under its id, but the browser must not keep it in a shared cache: it needs the token.
    return c.body(data as Uint8Array<ArrayBuffer>, 200, {
      "Content-Type": image.contentType,
      "Content-Length": String(data.byteLength),
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Disposition": "inline",
    });
  },

  appendJournal: async (c, input, actor) => {
    const entry = await appendJournal(c.get("deps").db, str(input, "id"), actor.name, str(input, "kind"), str(input, "body"));
    return c.json({ entry: journalJson(entry) }, 201);
  },
};

registerOperations(api, handlers);

api.all("*", () => {
  throw new ApiError(404, "not_found", "Unknown API endpoint. See GET /api/guide.");
});
