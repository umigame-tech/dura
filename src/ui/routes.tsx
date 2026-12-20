import { count, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { createToken, endSession, HUMAN_ACTOR, listTokens, publicOrigin, revokeToken, type Token } from "../auth";
import {
  passkeys,
  pushSubscriptions,
  STATE_STATUSES,
  webhooks,
  WEBHOOK_KINDS,
  type QuestionItem,
  type StateStatus,
  type WebhookKind,
} from "../db/schema";
import {
  checkConnectionInput,
  type Connection,
  createConnection,
  deleteConnection,
  getConnection,
  listConnections,
  updateConnection,
} from "../connections";
import type { AppEnv } from "../env";
import { deleteImage, imageMarkdown, imagePath, listImages } from "../images";
import { ApiError, badRequest } from "../lib/errors";
import { renderMarkdown } from "../lib/markdown";
import { ID_PATTERN_SOURCE, nowIso, randomToken, SECTION_NAME_PATTERN_SOURCE } from "../lib/util";
import { getVapidKeys, notifyStatusChange, pushTo, reachFetch, testNotification, UnreachableError, webhookRequest } from "../notify";
import { CONNECTION_LIMITS, QUESTION_LIMITS } from "../ops/spec";
import { answerQuestion, getQuestion, openQuestion, type Question } from "../questions";
import { passkeyCount } from "../routes/webauthn";
import {
  appendJournal,
  assertSectionName,
  countJournal,
  createState,
  findSection,
  findSummary,
  getSection,
  getState,
  type JournalCursor,
  journalPage,
  listRevisions,
  listSections,
  listStates,
  putSection,
  updateState,
  type Section,
  type State,
} from "../store";
import { Diff, Flash, Layout, Markdown, StatusBadge, Time } from "./layout";

export const ui = new Hono<AppEnv>();

const JOURNAL_PAGE = 10;
/** Versions per page of a section's history. Each shows a diff, so the page stays short. */
const HISTORY_PAGE = 10;
/** Set by app.js when the side menu is collapsed on a wide screen, so the page renders collapsed without a flash. */
export const NAV_COOKIE = "dura_nav";

// ---------------------------------------------------------------------------
// Login & setup

ui.get("/login", async (c) => {
  if ((await passkeyCount(c)) === 0) return c.redirect("/setup");
  if (c.get("actor")) return c.redirect("/");
  return c.html(
    <Layout title="Log in">
      <div class="card auth-card center">
        <h1>Log in</h1>
        <p class="muted">Use the passkey you registered for this dura instance.</p>
        <button type="button" data-action="login">
          Log in with passkey
        </button>
        <p id="error" class="flash error" hidden></p>
      </div>
    </Layout>,
  );
});

ui.get("/setup", async (c) => {
  if ((await passkeyCount(c)) > 0) return c.redirect("/login");
  const enabled = Boolean(c.get("deps").config.setupToken);
  return c.html(
    <Layout title="Set up">
      <div class="card auth-card">
        <h1>Welcome to dura</h1>
        {enabled ? (
          <div class="stack">
            <p class="muted">Register the passkey you will use to log in. You can add more passkeys later.</p>
            <label for="setup-token">Setup token</label>
            <input id="setup-token" type="password" autocomplete="off" placeholder="DURA_SETUP_TOKEN" />
            <label for="passkey-name">Passkey name</label>
            <input id="passkey-name" type="text" value="My device" />
            <button type="button" data-action="setup">
              Register passkey
            </button>
            <p id="error" class="flash error" hidden></p>
          </div>
        ) : (
          <p>
            Initial setup is disabled. Set the <code>DURA_SETUP_TOKEN</code> environment variable on the server, restart
            it, and reload this page.
          </p>
        )}
      </div>
    </Layout>,
  );
});

ui.post("/logout", async (c) => {
  await endSession(c);
  return c.redirect("/login");
});

// Pages and form posts from a browser ask for HTML; fetch() from app.js (preview, push) does not, and keeps the JSON.
export const wantsHtml = (c: Context<AppEnv>) => /text\/html/.test(c.req.header("Accept") ?? "");

// Everything below requires the owner's session. A page goes to the login page; fetch() from app.js gets a 401 and its
// JSON, since it would follow a redirect and take the login page for its answer.
ui.use("*", async (c, next) => {
  if (c.get("actor")?.type !== "owner") {
    if (c.req.method === "GET" && wantsHtml(c)) {
      const next = c.req.path === "/" ? "" : `?next=${encodeURIComponent(c.req.path + (new URL(c.req.url).search || ""))}`;
      return c.redirect(`/login${next}`);
    }
    throw new ApiError(401, "unauthorized", "Please log in again.");
  }
  await next();
});

const page = (c: Context<AppEnv>, title: string, body: unknown, status: 200 | 400 | 409 = 200) =>
  c.html(
    <Layout title={title} loggedIn path={c.req.path} navCollapsed={getCookie(c, NAV_COOKIE) === "collapsed"}>
      {body as never}
    </Layout>,
    status,
  );

async function form(c: Context<AppEnv>): Promise<Record<string, string>> {
  const data = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) if (typeof v === "string") out[k] = v;
  return out;
}

const stateUrl = (id: string, section?: string, cursor?: JournalCursor) => {
  const q = new URLSearchParams();
  if (section) q.set("section", section);
  if (cursor && "before" in cursor) q.set("jbefore", String(cursor.before));
  if (cursor && "after" in cursor) q.set("jafter", String(cursor.after));
  return `/s/${encodeURIComponent(id)}${q.size ? `?${q}` : ""}`;
};
const sectionUrl = (id: string, name: string, suffix = "") =>
  `/s/${encodeURIComponent(id)}/sections/${encodeURIComponent(name)}${suffix}`;

// ---------------------------------------------------------------------------
// State list

ui.get("/", async (c) => {
  const states = await listStates(c.get("deps").db);
  const open = states.filter((s) => s.status === "waiting" || s.status === "active");
  const closed = states.filter((s) => s.status === "completed" || s.status === "abandoned");
  // "?connect=<id>" (the link on a state's connections page) opens the form with that state chosen to connect to.
  const connectTo = states.find((s) => s.id === c.req.query("connect"))?.id;
  return page(
    c,
    "dura",
    <>
      <h1>States</h1>
      {states.length === 0 && <p class="muted">No states yet. Create one below, or let an agent create it via the API.</p>}
      <StateList states={open} />
      {closed.length > 0 && (
        <details>
          <summary class="muted">
            {closed.length} completed or abandoned
          </summary>
          <StateList states={closed} />
        </details>
      )}
      <h2 id="new">New state</h2>
      <form class="card stack" method="post" action="/states">
        <div class="grid2">
          <div>
            <label for="title">Title</label>
            <input id="title" name="title" type="text" required />
          </div>
          <div>
            <label for="id">ID (optional)</label>
            <input id="id" name="id" type="text" placeholder="derived from the title" pattern={ID_PATTERN_SOURCE} />
          </div>
        </div>
        <label for="goal">Goal (optional, becomes the goal section)</label>
        <textarea id="goal" name="goal" class="short" placeholder="What should be achieved, and how do we know it is done?"></textarea>
        {states.length > 0 && <NewStateConnection states={states} selected={connectTo} />}
        <div>
          <button type="submit">Create</button>
        </div>
      </form>
    </>,
  );
});

function StateList(props: { states: State[] }) {
  return (
    <ul class="state-list">
      {props.states.map((s) => (
        <li class={s.status}>
          <a href={stateUrl(s.id)}>
            <div class="row">
              <StatusBadge status={s.status} />
              <span class="title">{s.title}</span>
              <span class="muted">
                {s.id} · <Time iso={s.updatedAt} />
              </span>
            </div>
            {s.statusNote && <div class="note">{s.statusNote.split("\n")[0]}</div>}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * The part of the new-state form that connects the new state to an existing one. The descriptions default to the
 * usual case, a new phase after the chosen state, and a button (shown by app.js) swaps them. Without JS the labels
 * say "the new state" and "the chosen state"; app.js puts the typed title and the chosen state's title in them.
 */
function NewStateConnection(props: { states: State[]; selected?: string }) {
  return (
    <details class="new-connection" open={props.selected !== undefined}>
      <summary>Connect to an existing state (optional)</summary>
      <div class="stack spaced">
        <label>
          State to connect
          <select name="connectTo" data-connect-select>
            <option value="">Do not connect</option>
            {props.states.map((s) => (
              <option value={s.id} selected={s.id === props.selected} data-title={s.title}>
                {s.title} ({s.id})
              </option>
            ))}
          </select>
        </label>
        <label>
          Seen from <span data-connect-label="new">the new state</span>, what is <span data-connect-label="other">the chosen state</span>?
          <textarea name="description" class="short" maxlength={CONNECTION_LIMITS.description} data-connect-description>
            The previous state
          </textarea>
        </label>
        <label>
          Seen from <span data-connect-label="other">the chosen state</span>, what is <span data-connect-label="new">the new state</span>?
          <textarea name="otherDescription" class="short" maxlength={CONNECTION_LIMITS.description} data-connect-description>
            The next state
          </textarea>
        </label>
        <div data-connect-swap-row hidden>
          <button type="button" class="secondary" data-connect-swap>
            Swap the descriptions
          </button>
        </div>
      </div>
    </details>
  );
}

ui.post("/states", async (c) => {
  const { db } = c.get("deps");
  const f = await form(c);
  const sections = f.goal?.trim() ? { goal: f.goal } : undefined;
  const otherId = f.connectTo?.trim();
  const link = otherId
    ? { other: otherId, description: crlfToLf(f.description ?? ""), otherDescription: crlfToLf(f.otherDescription ?? "") }
    : undefined;
  // Checked before the state is made, so that a mistake in the connection does not leave a state behind unconnected.
  // A blank description gets the error page, as on the other forms here; with JS, choosing a state makes them required.
  if (link) await checkConnectionInput(db, link);
  const state = await createState(db, { id: f.id || undefined, title: f.title ?? "", sections }, HUMAN_ACTOR);
  if (!link) return c.redirect(stateUrl(state.id));
  try {
    await createConnection(db, state.id, link, HUMAN_ACTOR);
  } catch (err) {
    // The state exists now (the chosen one may have been deleted meanwhile): connecting is offered again on its page.
    if (!(err instanceof ApiError)) throw err;
    return c.redirect(connectionsUrl(state.id, `?done=connect-failed&other=${encodeURIComponent(link.other)}#connect`));
  }
  return c.redirect(stateUrl(state.id));
});

// ---------------------------------------------------------------------------
// State page

ui.get("/s/:id", async (c) => {
  const { db } = c.get("deps");
  const id = c.req.param("id");
  const state = await getState(db, id);
  const [sections, total, summary] = await Promise.all([listSections(db, id), countJournal(db, id), findSummary(db, id)]);
  // A cursor that is not a positive integer shows the newest page, as journalPage does for one whose page is empty.
  const seqParam = (name: string) => {
    const n = Number(c.req.query(name) ?? "");
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const [jbefore, jafter] = [seqParam("jbefore"), seqParam("jafter")];
  const requested: JournalCursor =
    jbefore !== undefined ? { before: jbefore } : jafter !== undefined ? { after: jafter } : undefined;
  const journal = await journalPage(db, id, { limit: JOURNAL_PAGE, cursor: requested });
  const { entries, cursor: jcursor } = journal;
  const preferred = ["goal", "plan", "design", "tasks"];
  sections.sort((a, b) => {
    const [ia, ib] = [preferred.indexOf(a.name), preferred.indexOf(b.name)];
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name);
  });
  const sectionParam = c.req.query("section");
  const currentName = sectionParam ?? sections[0]?.name;
  const current = sections.find((s) => s.name === currentName);
  const [question, connections] = await Promise.all([openQuestion(db, state), listConnections(db, id)]);

  return page(
    c,
    state.title,
    <>
      <h1>{state.title}</h1>
      <p class="muted">
        {state.id} · updated <Time iso={state.updatedAt} /> · <a href={`/s/${encodeURIComponent(id)}/images`}>Images</a> ·{" "}
        <a href={connectionsUrl(id)}>Connections</a>
      </p>
      {connections.length > 0 && <ConnectionList connections={connections} />}

      <div class={`card status-box ${state.status}`}>
        <div class="row">
          <StatusBadge status={state.status} />
          {state.status === "waiting" && <strong>An agent is waiting for your decision.</strong>}
        </div>
        {state.statusNote ? <Markdown source={state.statusNote} /> : <p class="muted">No status note.</p>}
        {question && <ReplyForm stateId={id} question={question} />}
        <details>
          <summary class="muted">Change status</summary>
          <form class="stack" method="post" action={`/s/${encodeURIComponent(id)}/status`}>
            <select name="status">
              {STATE_STATUSES.map((s) => (
                <option value={s} selected={s === state.status}>
                  {s}
                </option>
              ))}
            </select>
            <textarea name="statusNote" class="short" placeholder="Status note" data-images={id}>
              {state.statusNote ?? ""}
            </textarea>
            <div>
              <button type="submit">Save status</button>
            </div>
          </form>
        </details>
      </div>

      <nav class="tabs">
        {sections.map((s) => (
          <a href={stateUrl(id, s.name, jcursor)} class={s === current ? "current" : ""}>
            {s.name}
          </a>
        ))}
        <a href={`/s/${encodeURIComponent(id)}/new-section`}>+ section</a>
      </nav>
      <div class="section-body">
        {current ? <SectionView stateId={id} section={current} /> : <p class="muted">No sections yet.</p>}
      </div>

      <h2 id="journal">Journal</h2>
      {summary && (
        <details class="card journal-summary">
          <summary>
            Summary <span class="muted">· covers through #{summary.coveredThroughSeq} · v{summary.version} · {summary.updatedBy} ·{" "}
            <Time iso={summary.updatedAt} /></span>
          </summary>
          <Markdown source={summary.content} />
        </details>
      )}
      {entries.length === 0 && <p class="muted">No journal entries yet.</p>}
      <ol class="journal">
        {entries.map((e) => (
          <li class={e.kind} id={`j${e.seq}`}>
            <div class="entry-head">
              #{e.seq} <span class="kind">{e.kind}</span> by {e.actor} · <Time iso={e.createdAt} />
            </div>
            <Markdown source={e.body} />
          </li>
        ))}
      </ol>
      {(journal.newer || journal.older) && (
        <nav class="pager">
          {journal.newer ? (
            <a href={`${stateUrl(id, sectionParam, { after: entries[0]!.seq })}#journal`}>← Newer</a>
          ) : (
            <span />
          )}
          <span class="muted">
            #{entries[0]!.seq}–#{entries.at(-1)!.seq} · {total} entries
          </span>
          {journal.older ? (
            <a href={`${stateUrl(id, sectionParam, { before: entries.at(-1)!.seq })}#journal`}>Older →</a>
          ) : (
            <span />
          )}
        </nav>
      )}
      <details>
        <summary class="muted">Add a note</summary>
        <form class="stack" method="post" action={`/s/${encodeURIComponent(id)}/journal`}>
          <div class="row">
            <label for="kind">Kind</label>
            <input id="kind" name="kind" type="text" value="note" class="narrow kind" />
          </div>
          <textarea name="body" class="short" required data-images={id}></textarea>
          <div>
            <button type="submit">Append</button>
          </div>
        </form>
      </details>
    </>,
  );
});

/**
 * The reply to the open question: for each item its choices and an "Other" answer in the human's own words, always
 * offered; for a question without items (the status note is the question), only their own words. Every item must be
 * answered. Without JS the human picks "Other" themselves; app.js picks it once they type in its text.
 * maxlength does not stop images inserted by app.js; an answer they push over it gets the server's error page, whose
 * back link returns to the form with the text kept. Keeping the form on the error page would need a re-rendered form
 * with the posted values, which no other form here does yet.
 */
function ReplyForm(props: { stateId: string; question: Question }) {
  const { stateId, question } = props;
  const items: (QuestionItem | undefined)[] = question.items.length > 0 ? question.items : [undefined];
  return (
    <form class="stack reply" method="post" action={`/s/${encodeURIComponent(stateId)}/questions/${encodeURIComponent(question.id)}/answer`}>
      <h2>Reply</h2>
      {items.map((item, i) =>
        item ? (
          <fieldset class="question">
            <legend>
              {items.length > 1 ? `${i + 1}. ` : ""}
              {item.text}
            </legend>
            {item.options.map((o, j) => (
              <label class="choice">
                <input type="radio" name={`a${i}`} value={String(j)} required />
                <span>
                  {o.label}
                  {o.description && <span class="muted description">{o.description}</span>}
                </span>
              </label>
            ))}
            <label class="choice">
              <input type="radio" name={`a${i}`} value="other" required data-other={`o${i}`} />
              <span>Other</span>
            </label>
            <textarea
              name={`o${i}`}
              id={`o${i}`}
              class="short"
              maxlength={QUESTION_LIMITS.other}
              placeholder="Your own answer (choose Other)"
              aria-label={`Other answer to ${item.text}`}
              data-images={stateId}
            ></textarea>
          </fieldset>
        ) : (
          <>
            <input type="hidden" name={`a${i}`} value="other" />
            <textarea
              name={`o${i}`}
              class="short"
              required
              maxlength={QUESTION_LIMITS.other}
              placeholder="Your answer"
              aria-label="Your answer"
              data-images={stateId}
            ></textarea>
          </>
        ),
      )}
      <div>
        <button type="submit">Send reply</button>
      </div>
    </form>
  );
}

/** The answers from the reply form, as answerQuestion takes them (it checks them against the question too). */
function replyAnswers(question: Question, f: Record<string, string>): QuestionAnswerInput[] {
  const count = Math.max(question.items.length, 1);
  return Array.from({ length: count }, (_, i) => {
    const which = count > 1 ? `question ${i + 1}` : "the question";
    const picked = f[`a${i}`] ?? "";
    const other = crlfToLf(f[`o${i}`] ?? "");
    // The radios are required, so a browser asks for a pick; should one skip that, a written answer counts as "Other".
    if (picked === "other" || (picked === "" && other.trim())) {
      if (!other.trim()) throw badRequest(`Write your own answer to ${which}, or pick one of its choices.`);
      return { other };
    }
    if (/^\d+$/.test(picked)) return { choice: Number(picked) };
    throw badRequest(`Answer every question: pick a choice or write your own answer to ${which}.`);
  });
}

type QuestionAnswerInput = { choice: number } | { other: string };

function SectionView(props: { stateId: string; section: Section }) {
  const { stateId, section } = props;
  return (
    <>
      <div class="section-meta">
        <span class="muted">
          v{section.version} · {section.updatedBy} · <Time iso={section.updatedAt} />
        </span>
        <span class="row">
          <a href={sectionUrl(stateId, section.name, "/history")}>History</a>
          <a class="button secondary" href={sectionUrl(stateId, section.name, "/edit")}>
            Edit
          </a>
        </span>
      </div>
      {section.content.trim() ? <Markdown source={section.content} /> : <p class="muted">(empty)</p>}
    </>
  );
}

// Browsers submit textareas with CRLF; store LF so Markdown and diffs stay stable.
const crlfToLf = (v: string) => v.replace(/\r\n/g, "\n");

ui.post("/s/:id/status", async (c) => {
  const deps = c.get("deps");
  const id = c.req.param("id");
  const f = await form(c);
  const { state, previous } = await updateState(
    deps.db,
    id,
    { status: f.status as StateStatus, statusNote: f.statusNote == null ? null : crlfToLf(f.statusNote) },
    HUMAN_ACTOR,
  );
  notifyStatusChange(deps, state, previous, HUMAN_ACTOR, publicOrigin(c));
  return c.redirect(stateUrl(id));
});

ui.post("/s/:id/questions/:questionId/answer", async (c) => {
  const deps = c.get("deps");
  const id = c.req.param("id");
  const questionId = c.req.param("questionId");
  const f = await form(c);
  const question = await getQuestion(deps.db, id, questionId);
  // A reply sent twice (a double tap on a slow connection, one after the other or both in flight at once) shows the
  // recorded reply rather than an error. answerQuestion is what finds the question answered, in either case.
  const recorded = (seq: unknown) => c.redirect(`${stateUrl(id)}#j${seq}`);
  try {
    const { state, previous, entry } = await answerQuestion(deps.db, id, questionId, replyAnswers(question, f), HUMAN_ACTOR);
    notifyStatusChange(deps, state, previous, HUMAN_ACTOR, publicOrigin(c));
    return recorded(entry.seq);
  } catch (err) {
    if (err instanceof ApiError && err.code === "already_answered") return recorded(err.details.answerSeq);
    throw err;
  }
});

ui.post("/s/:id/journal", async (c) => {
  const id = c.req.param("id");
  const f = await form(c);
  const entry = await appendJournal(c.get("deps").db, id, HUMAN_ACTOR, f.kind || "note", crlfToLf(f.body ?? ""));
  return c.redirect(`${stateUrl(id)}#j${entry.seq}`);
});

// ---------------------------------------------------------------------------
// Images

const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

ui.get("/s/:id/images", async (c) => {
  const { db, images } = c.get("deps");
  const id = c.req.param("id");
  const state = await getState(db, id);
  const rows = await listImages(db, id);
  const deleted = c.req.query("deleted");
  return page(
    c,
    `Images of ${state.title}`,
    <>
      <p>
        <a href={stateUrl(id)}>← {state.title}</a>
      </p>
      <h1>Images</h1>
      {deleted === "1" && <Flash kind="ok">Deleted the image.</Flash>}
      {deleted === "bytes-left" && (
        <Flash kind="error">
          Deleted the image from the list, but its stored bytes could not be removed. The server log names the file or R2
          object to remove by hand.
        </Flash>
      )}
      {!images && (
        <Flash kind="error">
          This server has no image storage, so images cannot be shown or deleted. Workers need an R2 bucket bound as IMAGES (see
          the README).
        </Flash>
      )}
      <p class="muted">
        Images uploaded to this state, newest first. Copy an image's Markdown to show it elsewhere in the state. Images are
        never deleted automatically; delete one only if it was uploaded by mistake.
      </p>
      {rows.length === 0 && <p class="muted">No images yet.</p>}
      <ul class="image-list">
        {rows.map((image) => (
          <li class="card" id={`image-${image.id}`}>
            <a href={imagePath(id, image.id)}>
              <img src={imagePath(id, image.id)} alt={`Image ${image.id}`} loading="lazy" />
            </a>
            <div class="image-meta">
              <div class="muted">
                {image.id} · {image.contentType} · {formatSize(image.size)} · {image.createdBy} · <Time iso={image.createdAt} />
              </div>
              <code class="secret">{imageMarkdown(image)}</code>
              {images && (
                <details>
                  <summary class="muted">Delete…</summary>
                  <form method="post" action={`/s/${encodeURIComponent(id)}/images/${encodeURIComponent(image.id)}/delete`}>
                    <p>
                      Sections, journal entries and earlier versions that show this image will show a broken image. Browsers that
                      have already shown it may keep showing it from their cache. This cannot be undone.
                    </p>
                    <button class="danger" type="submit">
                      Delete this image
                    </button>
                  </form>
                </details>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>,
  );
});

ui.post("/s/:id/images/:imageId/delete", async (c) => {
  const { db, images } = c.get("deps");
  const { id, imageId } = c.req.param();
  const { bytesRemoved } = await deleteImage(db, images, id, imageId);
  return c.redirect(`/s/${encodeURIComponent(id)}/images?deleted=${bytesRemoved ? "1" : "bytes-left"}`);
});

// ---------------------------------------------------------------------------
// Connections

const connectionsUrl = (id: string, query = "") => `/s/${encodeURIComponent(id)}/connections${query}`;

/** The connected states on a state's page: a link to each, with what it is to this state. */
function ConnectionList(props: { connections: Connection[] }) {
  return (
    <ul class="connection-list">
      {props.connections.map((conn) => (
        <li>
          <div class="row">
            <StatusBadge status={conn.other.status} />
            <a href={stateUrl(conn.other.id)} class="title">
              {conn.other.title}
            </a>
            <span class="muted">{conn.other.id}</span>
          </div>
          <div class="description">{conn.description}</div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The two descriptions of a connection, each asked as seen from one state, with both titles in the labels so the human
 * writes each one from the right side.
 */
function DescriptionFields(props: { self: { title: string }; other: { title: string }; conn?: Connection }) {
  const { self, other, conn } = props;
  return (
    <>
      <label>
        Seen from “{self.title}”, what is “{other.title}”?
        <textarea name="description" class="short" required maxlength={CONNECTION_LIMITS.description} placeholder="e.g. The previous phase: the history of the API design">
          {conn?.description ?? ""}
        </textarea>
      </label>
      <label>
        Seen from “{other.title}”, what is “{self.title}”?
        <textarea name="otherDescription" class="short" required maxlength={CONNECTION_LIMITS.description} placeholder="e.g. The next phase">
          {conn?.otherDescription ?? ""}
        </textarea>
      </label>
    </>
  );
}

const CONNECTION_FLASH: Record<string, string> = {
  created: "Connected the states.",
  saved: "Saved the descriptions.",
  deleted: "Removed the connection.",
};
const CONNECTION_ERRORS: Record<string, string> = {
  "connect-failed": "Created the state, but could not connect it, and the descriptions you wrote were not saved. Try connecting it again below.",
};

ui.get("/s/:id/connections", async (c) => {
  const { db } = c.get("deps");
  const id = c.req.param("id");
  const state = await getState(db, id);
  const [connections, states] = await Promise.all([listConnections(db, id), listStates(db)]);
  const connected = new Set(connections.map((conn) => conn.other.id));
  const candidates = states.filter((s) => s.id !== id && !connected.has(s.id)).sort((a, b) => a.title.localeCompare(b.title));
  // Connecting is two steps, so that the description fields can name the other state in their labels without JS.
  const otherId = c.req.query("other");
  const other = otherId ? candidates.find((s) => s.id === otherId) : undefined;
  const flash = CONNECTION_FLASH[c.req.query("done") ?? ""];
  const failure = CONNECTION_ERRORS[c.req.query("done") ?? ""];
  return page(
    c,
    `Connections of ${state.title}`,
    <>
      <p>
        <a href={stateUrl(id)}>← {state.title}</a>
      </p>
      <h1>Connections</h1>
      {flash && <Flash kind="ok">{flash}</Flash>}
      {failure && <Flash kind="error">{failure}</Flash>}
      {otherId && !other && (
        <Flash kind="error">
          “{otherId}” cannot be connected: it does not exist, is this state, or is already connected. Choose another state below.
        </Flash>
      )}
      <p class="muted">
        A connection links two states, such as phases of the same work, so that humans and agents can follow one to the other.
        Each state shows what the other state is to it.
      </p>
      {connections.length === 0 && <p class="muted">No connections yet.</p>}
      {connections.map((conn) => {
        const base = connectionsUrl(id, `/${encodeURIComponent(conn.other.id)}`);
        return (
          <div class="card" id={`connection-${conn.other.id}`}>
            <div class="row">
              <StatusBadge status={conn.other.status} />
              <a href={stateUrl(conn.other.id)} class="title">
                {conn.other.title}
              </a>
              <span class="muted">
                {conn.other.id} · {conn.updatedBy} · <Time iso={conn.updatedAt} />
              </span>
            </div>
            <form class="stack spaced" method="post" action={base}>
              <input type="hidden" name="descriptionWas" value={conn.description} />
              <input type="hidden" name="otherDescriptionWas" value={conn.otherDescription} />
              <DescriptionFields self={state} other={conn.other} conn={conn} />
              <div>
                <button type="submit">Save</button>
              </div>
            </form>
            <details class="spaced">
              <summary class="muted">Remove…</summary>
              <form method="post" action={`${base}/delete`}>
                <p>
                  Both states stop showing this connection, and its descriptions are lost. The states themselves are not changed.
                </p>
                <button class="danger" type="submit">
                  Remove this connection
                </button>
              </form>
            </details>
          </div>
        );
      })}

      <h2 id="connect">Connect a state</h2>
      <p class="muted">
        Starting the next phase? <a href={`/?connect=${encodeURIComponent(id)}#new`}>Create a new state connected to this one</a>.
      </p>
      {other ? (
        <form class="card stack" method="post" action={connectionsUrl(id)}>
          <input type="hidden" name="other" value={other.id} />
          <p>
            Connect “{state.title}” and “{other.title}” <span class="muted">({other.id})</span>.{" "}
            <a href={connectionsUrl(id, "#connect")}>Choose another state</a>
          </p>
          <DescriptionFields self={state} other={other} />
          <div>
            <button type="submit">Connect</button>
          </div>
        </form>
      ) : candidates.length === 0 ? (
        <p class="muted">Every other state is already connected, or there is no other state.</p>
      ) : (
        <form class="card stack" method="get" action={connectionsUrl(id)}>
          <label>
            State to connect
            <select name="other" required>
              {candidates.map((s) => (
                <option value={s.id}>
                  {s.title} ({s.id})
                </option>
              ))}
            </select>
          </label>
          <div>
            <button type="submit">Continue</button>
          </div>
        </form>
      )}
    </>,
  );
});

// A description that is only whitespace passes the browser's required check (a textarea takes no pattern) and gets the
// server's error page, whose back link returns to the form with the text kept, as on the other forms here. Keeping the
// form on the error page would need a re-rendered form with the posted values, which no form here does yet.
ui.post("/s/:id/connections", async (c) => {
  const id = c.req.param("id");
  const f = await form(c);
  const conn = await createConnection(
    c.get("deps").db,
    id,
    { other: f.other ?? "", description: crlfToLf(f.description ?? ""), otherDescription: crlfToLf(f.otherDescription ?? "") },
    HUMAN_ACTOR,
  );
  return c.redirect(connectionsUrl(id, `?done=created#connection-${encodeURIComponent(conn.other.id)}`));
});

ui.post("/s/:id/connections/:other", async (c) => {
  const { id, other } = c.req.param();
  const f = await form(c);
  // Only the descriptions the human changed are saved, so a description an agent changed while the page was open is
  // kept unless the human edited that same one (edits are last-write-wins, as in the API).
  const patch: { description?: string; otherDescription?: string } = {};
  for (const name of ["description", "otherDescription"] as const) {
    const value = crlfToLf(f[name] ?? "");
    const was = f[`${name}Was`];
    if (was === undefined || value.trim() !== crlfToLf(was).trim()) patch[name] = value;
  }
  // Nothing changed: still a 404 for a connection that is gone, as a save would give.
  if (Object.keys(patch).length === 0) await getConnection(c.get("deps").db, id, other);
  else await updateConnection(c.get("deps").db, id, other, patch, HUMAN_ACTOR);
  return c.redirect(connectionsUrl(id, `?done=saved#connection-${encodeURIComponent(other)}`));
});

ui.post("/s/:id/connections/:other/delete", async (c) => {
  const { id, other } = c.req.param();
  await deleteConnection(c.get("deps").db, id, other);
  return c.redirect(connectionsUrl(id, "?done=deleted"));
});

// ---------------------------------------------------------------------------
// Section editing

ui.get("/s/:id/new-section", async (c) => {
  const state = await getState(c.get("deps").db, c.req.param("id"));
  return page(
    c,
    "New section",
    <>
      <p>
        <a href={stateUrl(state.id)}>← {state.title}</a>
      </p>
      <h1>New section</h1>
      <form class="card stack" method="get" action={`/s/${encodeURIComponent(state.id)}/sections/_/edit`}>
        <label for="name">Name</label>
        <input id="name" name="name" type="text" required pattern={SECTION_NAME_PATTERN_SOURCE} placeholder="goal, plan, design, tasks, findings…" />
        <div>
          <button type="submit">Continue</button>
        </div>
      </form>
    </>,
  );
});

function EditPage(props: {
  state: State;
  name: string;
  content: string;
  version: number;
  conflict?: { current: Section; mine: string };
}) {
  const { state, name, conflict } = props;
  return (
    <>
      <p>
        <a href={stateUrl(state.id, name)}>← {state.title}</a>
      </p>
      <h1>
        {props.version === 0 ? "New section" : "Edit"}: {name}
      </h1>
      {conflict && (
        <Flash kind="error">
          <p>
            <strong>
              Someone else saved version {conflict.current.version} ({conflict.current.updatedBy},{" "}
              <Time iso={conflict.current.updatedAt} />) while you were editing.
            </strong>{" "}
            Your text is kept below. Review what changed between the latest version and your text, then save again.
          </p>
          <Diff before={conflict.current.content} after={conflict.mine} />
        </Flash>
      )}
      <form class="stack" method="post" action={sectionUrl(state.id, name)}>
        <input type="hidden" name="version" value={String(props.version)} />
        <textarea id="content" name="content" autofocus data-images={state.id}>
          {props.content}
        </textarea>
        <div class="row">
          <button type="submit">Save</button>
          <button type="button" class="secondary" data-action="preview" data-source="content" data-target="preview">
            Preview
          </button>
          <a href={stateUrl(state.id, name)}>Cancel</a>
        </div>
        <p id="error" class="flash error" hidden></p>
      </form>
      <div id="preview" class="card markdown" hidden></div>
    </>
  );
}

ui.get("/s/:id/sections/:name/edit", async (c) => {
  const { db } = c.get("deps");
  const { id, name } = c.req.param();
  // The "new section" form submits the name as a query parameter.
  if (name === "_") return c.redirect(sectionUrl(id, c.req.query("name")?.trim() ?? "", "/edit"));
  assertSectionName(name);
  const state = await getState(db, id);
  const section = await findSection(db, id, name);
  return page(
    c,
    `Edit ${name}`,
    <EditPage state={state} name={name} content={section?.content ?? ""} version={section?.version ?? 0} />,
  );
});

ui.post("/s/:id/sections/:name", async (c) => {
  const { db } = c.get("deps");
  const { id, name } = c.req.param();
  const f = await form(c);
  const content = crlfToLf(f.content ?? "");
  const version = Number(f.version ?? 0);
  try {
    await putSection(db, id, name, content, version, HUMAN_ACTOR);
  } catch (err) {
    if (err instanceof ApiError && err.code === "version_conflict") {
      const [state, current] = await Promise.all([getState(db, id), getSection(db, id, name)]);
      return page(
        c,
        `Edit ${name}`,
        <EditPage state={state} name={name} content={content} version={current.version} conflict={{ current, mine: content }} />,
        409,
      );
    }
    throw err;
  }
  return c.redirect(stateUrl(id, name));
});

ui.get("/s/:id/sections/:name/history", async (c) => {
  const { db } = c.get("deps");
  const { id, name } = c.req.param();
  const state = await getState(db, id);
  const before = Number.parseInt(c.req.query("before") ?? "", 10);
  const paged = Number.isSafeInteger(before) && before > 0;
  // One version more than the page: the diff of the oldest version shown needs the one before it,
  // and its presence says that an older page exists.
  const { revisions: rows } = await listRevisions(db, id, name, {
    before: paged ? before : undefined,
    limit: HISTORY_PAGE + 1,
  });
  const revisions = rows.slice(0, HISTORY_PAGE);
  const older = rows.length > HISTORY_PAGE ? revisions.at(-1)!.version : null;
  const historyUrl = (b?: number) => sectionUrl(id, name, `/history${b === undefined ? "" : `?before=${b}`}`);
  return page(
    c,
    `History of ${name}`,
    <>
      <p>
        <a href={stateUrl(id, name)}>← {state.title}</a>
      </p>
      <h1>History: {name}</h1>
      {revisions.map((r, i) => (
        <div class="card">
          <div class="row">
            <strong>v{r.version}</strong>
            <span class="muted">
              {r.updatedBy} · <Time iso={r.createdAt} />
            </span>
          </div>
          <Diff before={rows[i + 1]?.content ?? ""} after={r.content} />
          <details>
            <summary class="muted">Full text of v{r.version}</summary>
            <Markdown source={r.content} />
          </details>
        </div>
      ))}
      {(paged || older !== null) && (
        <nav class="pager">
          {paged ? <a href={historyUrl()}>← Newest</a> : <span />}
          {older !== null ? <a href={historyUrl(older)}>Older →</a> : <span />}
        </nav>
      )}
    </>,
  );
});

ui.post("/preview", async (c) => c.html(renderMarkdown(await c.req.text())));

// ---------------------------------------------------------------------------
// Settings: tokens, passkeys, notifications

ui.get("/settings", (c) => settingsPage(c));

async function settingsPage(c: Context<AppEnv>, flash?: { kind: "ok" | "error"; text: string; secret?: string }) {
  const { db } = c.get("deps");
  const [tokenRows, keys, subs, hooks, states] = await Promise.all([
    listTokens(db),
    db.select().from(passkeys),
    db.select().from(pushSubscriptions),
    db.select().from(webhooks),
    listStates(db),
  ]);
  return page(
    c,
    "Settings",
    <>
      <h1>Settings</h1>
      {flash && (
        <Flash kind={flash.kind}>
          <p>{flash.text}</p>
          {flash.secret && <p class="secret">{flash.secret}</p>}
        </Flash>
      )}

      <h2>Agent tokens</h2>
      <p class="muted">
        Agents authenticate with <code>Authorization: Bearer &lt;token&gt;</code>. The token name is recorded as the author
        of everything the agent writes. Point agents at <code>{publicOrigin(c)}/api/guide</code> for usage.
      </p>
      <TokenTable tokens={tokenRows} />
      <form class="card stack" method="post" action="/settings/tokens">
        <div class="grid2">
          <div>
            <label for="token-name">Name</label>
            <input id="token-name" name="name" type="text" required placeholder="claude-orchestrator" />
          </div>
          <div>
            <label for="token-scope">Access</label>
            <select id="token-scope" name="scope">
              <option value="write">read & write</option>
              <option value="read">read only</option>
            </select>
          </div>
        </div>
        <label for="token-states">Limit to states (optional, comma separated)</label>
        <input id="token-states" name="stateIds" type="text" list="state-ids" placeholder="all states" />
        <datalist id="state-ids">
          {states.map((s) => (
            <option value={s.id} />
          ))}
        </datalist>
        <div>
          <button type="submit">Issue token</button>
        </div>
      </form>

      <h2>Notifications</h2>
      <p class="muted">You are notified when a state becomes waiting or completed.</p>
      <div class="card">
        <div class="row">
          <button type="button" data-action="enable-push" data-error="push-error">
            Enable push on this device
          </button>
          <span id="push-status" class="muted">
            {subs.length} device{subs.length === 1 ? "" : "s"} subscribed
          </span>
        </div>
        <p id="push-error" class="flash error" hidden></p>
        {subs.length > 0 && (
          <table class="list">
            {subs.map((s) => (
              <tr>
                <td>
                  {new URL(s.endpoint).host}
                  <div class="muted">{s.label}</div>
                </td>
                <td class="row">
                  <form method="post" action="/settings/push/test">
                    <input type="hidden" name="endpoint" value={s.endpoint} />
                    <button class="secondary" type="submit">
                      Test
                    </button>
                  </form>
                  <form method="post" action="/settings/push/delete">
                    <input type="hidden" name="endpoint" value={s.endpoint} />
                    <button class="danger" type="submit">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </table>
        )}
      </div>
      <div class="card">
        <strong>Webhooks</strong>
        {hooks.length > 0 && (
          <table class="list">
            {hooks.map((h) => (
              <tr>
                <td>
                  {h.name} <span class="muted">({h.kind})</span>
                  <div class="muted break-all">{h.url}</div>
                </td>
                <td class="row">
                  <form method="post" action={`/settings/webhooks/${h.id}/test`}>
                    <button class="secondary" type="submit">
                      Test
                    </button>
                  </form>
                  <form method="post" action={`/settings/webhooks/${h.id}/delete`}>
                    <button class="danger" type="submit">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </table>
        )}
        <form class="stack spaced" method="post" action="/settings/webhooks">
          <div class="grid2">
            <div>
              <label for="hook-name">Name</label>
              <input id="hook-name" name="name" type="text" required placeholder="phone" />
            </div>
            <div>
              <label for="hook-kind">Format</label>
              <select id="hook-kind" name="kind">
                <option value="ntfy">ntfy</option>
                <option value="slack">Slack</option>
                <option value="discord">Discord</option>
                <option value="json">Generic JSON</option>
              </select>
            </div>
          </div>
          <label for="hook-url">URL</label>
          <input id="hook-url" name="url" type="url" required placeholder="https://ntfy.sh/your-topic" />
          <div>
            <button type="submit">Add webhook</button>
          </div>
        </form>
      </div>

      <h2>Passkeys</h2>
      <table class="list">
        {keys.map((k) => (
          <tr>
            <td>
              {k.name}
              <div class="muted">
                added <Time iso={k.createdAt} />
                {k.lastUsedAt && (
                  <>
                    , last used <Time iso={k.lastUsedAt} />
                  </>
                )}
              </div>
            </td>
            <td>
              {keys.length > 1 && (
                <form method="post" action={`/settings/passkeys/${encodeURIComponent(k.id)}/delete`}>
                  <button class="danger" type="submit">
                    Remove
                  </button>
                </form>
              )}
            </td>
          </tr>
        ))}
      </table>
      <div class="card row">
        <input id="passkey-name" type="text" value="Another device" class="narrow" />
        <button type="button" data-action="add-passkey" data-error="passkey-error">
          Add passkey
        </button>
        <p id="passkey-error" class="flash error" hidden></p>
      </div>
    </>,
    flash?.kind === "error" ? 400 : 200,
  );
}

function TokenTable(props: { tokens: Token[] }) {
  if (props.tokens.length === 0) return <p class="muted">No tokens yet.</p>;
  return (
    <table class="list">
      <tr>
        <th>Name</th>
        <th>Access</th>
        <th>Last used</th>
        <th></th>
      </tr>
      {props.tokens.map((t) => (
        <tr>
          <td>{t.name}</td>
          <td>
            {t.scope === "write" ? "read & write" : "read only"}
            <div class="muted">{t.stateIds ? t.stateIds.join(", ") : "all states"}</div>
          </td>
          <td>{t.lastUsedAt ? <Time iso={t.lastUsedAt} /> : <span class="muted">never</span>}</td>
          <td>
            <form method="post" action={`/settings/tokens/${t.id}/revoke`}>
              <button class="danger" type="submit">
                Revoke
              </button>
            </form>
          </td>
        </tr>
      ))}
    </table>
  );
}

ui.post("/settings/tokens", async (c) => {
  const f = await form(c);
  const stateIds = (f.stateIds ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const { db } = c.get("deps");
  // The form lists the states that exist, so a name that matches none is most likely a typo. (The token itself may
  // name a state that does not exist yet; see createToken.)
  // Compared in memory: an `IN (...)` with one bind per typed ID would fail past D1's 100 binds.
  const known = new Set(stateIds.length > 0 ? (await listStates(db)).map((s) => s.id) : []);
  const unknown = [...new Set(stateIds.filter((s) => !known.has(s)))];
  if (unknown.length > 0) {
    return settingsPage(c, {
      kind: "error",
      text: `No token was issued. No such state: ${unknown.join(", ")}. Create the state first, or check the ID.`,
    });
  }
  let issued: Awaited<ReturnType<typeof createToken>>;
  try {
    issued = await createToken(db, {
      name: f.name ?? "",
      scope: f.scope === "read" ? "read" : "write",
      stateIds: stateIds.length ? stateIds : null,
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      return settingsPage(c, { kind: "error", text: `No token was issued. ${err.message}` });
    }
    throw err;
  }
  const { token, secret } = issued;
  return settingsPage(c, {
    kind: "ok",
    text: `Token "${token.name}" was issued. Copy it now; it will not be shown again.`,
    secret,
  });
});

ui.post("/settings/tokens/:id/revoke", async (c) => {
  await revokeToken(c.get("deps").db, c.req.param("id"));
  return c.redirect("/settings");
});

ui.post("/settings/passkeys/:id/delete", async (c) => {
  const { db } = c.get("deps");
  const [row] = await db.select({ n: count() }).from(passkeys);
  if ((row?.n ?? 0) <= 1) return settingsPage(c, { kind: "error", text: "You cannot remove your only passkey." });
  await db.delete(passkeys).where(eq(passkeys.id, c.req.param("id")));
  return c.redirect("/settings");
});

ui.post("/settings/webhooks", async (c) => {
  const f = await form(c);
  const kind = f.kind as WebhookKind;
  let url: URL;
  try {
    url = new URL(f.url ?? "");
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
  } catch {
    return settingsPage(c, { kind: "error", text: "Webhook URL must be an http(s) URL." });
  }
  if (!WEBHOOK_KINDS.includes(kind)) return settingsPage(c, { kind: "error", text: "Unknown webhook format." });
  await c
    .get("deps")
    .db.insert(webhooks)
    .values({ id: randomToken(9), name: f.name?.trim() || url.host, kind, url: url.toString(), createdAt: nowIso() });
  return c.redirect("/settings");
});

ui.post("/settings/webhooks/:id/delete", async (c) => {
  await c.get("deps").db.delete(webhooks).where(eq(webhooks.id, c.req.param("id")));
  return c.redirect("/settings");
});

/** "Could not reach" only when the request got no response; other errors happened before sending. */
function testFailure(target: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof UnreachableError
    ? `Could not reach ${target}: ${message}`
    : `Could not send a test to ${target}: ${message}`;
}

ui.post("/settings/webhooks/:id/test", async (c) => {
  const deps = c.get("deps");
  const [hook] = await deps.db.select().from(webhooks).where(eq(webhooks.id, c.req.param("id")));
  if (!hook) return c.redirect("/settings");
  try {
    const res = await reachFetch(deps.fetch ?? fetch)(webhookRequest(hook.kind, hook.url, testNotification(publicOrigin(c), HUMAN_ACTOR)));
    return settingsPage(c, {
      kind: res.ok ? "ok" : "error",
      text: res.ok ? `Sent a test to "${hook.name}".` : `"${hook.name}" responded with HTTP ${res.status}.`,
    });
  } catch (err) {
    return settingsPage(c, { kind: "error", text: testFailure(`"${hook.name}"`, err) });
  }
});

ui.post("/settings/push/delete", async (c) => {
  const f = await form(c);
  await c.get("deps").db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, f.endpoint ?? ""));
  return c.redirect("/settings");
});

ui.post("/settings/push/test", async (c) => {
  const f = await form(c);
  const deps = c.get("deps");
  const [sub] = await deps.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, f.endpoint ?? ""));
  if (!sub) return c.redirect("/settings");
  const host = new URL(sub.endpoint).host;
  try {
    const status = await pushTo(deps, sub, testNotification(publicOrigin(c), HUMAN_ACTOR));
    if (status === 404 || status === 410) {
      return settingsPage(c, {
        kind: "error",
        text: `${host} says this subscription has expired, so it was removed. Enable push on that device again.`,
      });
    }
    return settingsPage(c, {
      kind: status < 400 ? "ok" : "error",
      text: status < 400 ? `Sent a test to ${host}.` : `${host} responded with HTTP ${status}.`,
    });
  } catch (err) {
    return settingsPage(c, { kind: "error", text: testFailure(host, err) });
  }
});

ui.get("/push/key", async (c) => c.json({ publicKey: (await getVapidKeys(c.get("deps").db)).publicKey }));

ui.post("/push/subscribe", async (c) => {
  const body = await c.req.json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string }; label?: string }>();
  if (!body.endpoint?.startsWith("https://") || !body.keys?.p256dh || !body.keys.auth) {
    throw new ApiError(400, "bad_request", "Invalid push subscription.");
  }
  const values = { p256dh: body.keys.p256dh, auth: body.keys.auth, label: body.label?.slice(0, 200) ?? null };
  await c
    .get("deps")
    .db.insert(pushSubscriptions)
    .values({ endpoint: body.endpoint, ...values, createdAt: nowIso() })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values });
  return c.json({ ok: true });
});
