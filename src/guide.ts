import { cliCommands, IMAGE_MAX_BYTES, QUESTION_LIMITS, JOURNAL_LIMIT, mcpTools, operations, RESUME, REVISION_LIMIT, SEARCH_LIMIT, WAIT } from "./ops/spec";

/** Usage guide for agents, served at GET /api/guide as Markdown. */
export function guideMarkdown(origin: string): string {
  return `# dura: shared state for agent loops

dura keeps the state of a long-running task (goal, plan, design, tasks, findings...)
outside of any single agent session, so an orchestrator and its sub-agents can pick up
where the last one stopped.

Server: ${origin}

## Setup

You receive these from your prompt or environment:

- \`DURA_URL\` - the server above
- \`DURA_TOKEN\` - your bearer token. Its name is recorded as the author of everything you write.
- \`DURA_STATE\` - the id of the state you work on

The examples below use the \`dura\` CLI, which sends the bearer token for you.
Keep the token in the environment; never print it or put it in source control.
State commands use \`DURA_STATE\`; pass \`--state <id>\` to select another state.
Pass \`--url <url>\` to use another server than \`DURA_URL\`. The token is never taken as a
flag value, so it stays out of shell history: use \`DURA_TOKEN\`, or read it with
\`--token-file <path>\` or \`--token-stdin\` (then pass a body with \`--file\`).
If a required variable is missing, ask for configuration rather than guessing a state.

\`dura guide\` needs only the URL; every other command also needs \`DURA_TOKEN\`.
If the CLI is unavailable, read this public endpoint:

    curl -fsS "$DURA_URL/api/guide"

Install the CLI from npm (Node 20 or later):

    npm install -g @umigame-tech/dura

To use a locally built CLI instead, run \`npm run cli:build\` in the dura repository, then use
\`node /absolute/path/to/dura/cli/dist/dura.js\` in place of \`dura\` from any directory,
or run \`npm link ./cli\` there to make \`dura\` available on PATH.
A one-line instruction in your agent configuration can be:

    Manage work state with dura. First read $DURA_URL/api/guide, then follow its Reading procedure (summary and sections, then every journal entry after the summary) before choosing work.

If your client is connected to dura over MCP (\`POST ${origin}/mcp\` with the same bearer token),
the tools map to the CLI commands below: ${toolMap()}. Pass the state id as \`state\` and
follow the same procedure.

## Model

A **state** has a status and two kinds of content:

- **Sections** (named Markdown documents such as \`goal\`, \`plan\`, \`design\`, \`tasks\`).
  They are overwritten and versioned. Every write needs the version you based it on,
  so a stale write is rejected instead of silently losing someone else's change.
  Usually only the orchestrator edits sections.
- **Journal** (append-only Markdown entries with a \`kind\` such as \`report\`, \`decision\`, \`note\`).
  Appends never conflict, so sub-agents running in parallel report here.
- **Journal summary** (optional, one per state): a Markdown summary of the journal for resuming,
  saved together with \`coveredThroughSeq\`, the last journal seq it reflects. It is versioned
  like a section. A new session reads the summary and only the journal entries after that seq.
- **Images** (PNG, JPEG, WebP or GIF, at most ${IMAGE_MAX_BYTES / 1024 / 1024} MB each) belong to a state. Markdown anywhere
  in the state shows one as \`![alt](/api/states/<state>/images/<imageId>)\`. Images are never deleted
  automatically, since earlier versions and journal entries may still show them. The human can add images
  in the web UI to the status note, journal entries and sections, and only the human can delete an image
  uploaded by mistake (from the state's Images page); agents cannot delete images.

- **Connections** link two states, e.g. the phases of a long project, with no direction and at most one per pair.
  Each has two descriptions, one for each side: what the other state is to this one, and what this one is to it.
  A state shows only its own side, and \`dura show\` lists the connections right after the status, before the sections.
  A connection to a state your token cannot read is not shown. Only a token that can write both states can create,
  change or remove one.

Status is one of \`active\`, \`waiting\`, \`completed\`, \`abandoned\`.
Changing it to \`waiting\` or \`completed\` notifies the human, and so does passing new \`questions\` while it stays \`waiting\` (changing only the note does not).

## Reading

A new session restores its context in three steps: the summary and the sections, then every
journal entry after the summary, then past entries only as needed.

1. Read the journal summary:

       dura summary get

   Its covered seq is printed on stderr (\`covers journal through #41\`): call it C. The summary
   stands in for the entries up to C. If there is none (\`summary_not_found\`), C is 0.

2. Read the sections and the first page of the entries after C:

       dura show --after C --limit ${RESUME.page} --max-chars ${RESUME.maxChars}

   The document ends with the last journal seq. If it says entries after it \`are not shown and
   have not been read\`, read on with the journal command until it no longer says so:

       dura journal --after <last seq> --limit ${RESUME.page} --max-chars ${RESUME.maxChars}

   Read every entry after C before choosing work: the latest page alone can miss a decision or an
   open question. If there are many (more than one page), see "Many unread entries" below.

3. To find something the summary covers (why a decision was made, an earlier report), search,
   or look back from it (\`--before\` excludes the seq it is given; with C = 41, pass 42):

       dura search sqlite migration --kind decision --limit 20 --max-chars 500
       dura journal --before 42 --limit 20 --max-chars 500

Read the goal, plan and tasks before choosing work. If status is \`waiting\`, read the status
note and the open question, and obtain the human's decision before resuming.
Read a connected state (\`dura show --state <id>\`) only when it matters to your work: the list
tells what each one is to this state, so you need not read them all.

Start every new session from the summary's covered seq (or 0), not from a seq you remember from
an earlier session: the context of that session is gone, and only the summary carries it forward.
Within one session, \`--after <last seq you read>\` picks up entries appended since.

### Many unread entries, or no summary yet

A state that has no summary yet, or whose summary is far behind, can have more unread entries than
fit in one page. Read them a page at a time and keep the progress in the summary, so nothing is
skipped and nothing has to be read twice:

1. Read a page as in step 2 above.
2. Orchestrator (or an agent working alone): write the summary with what you have read so far:
   the current situation, decisions, open questions and next steps, keeping what the previous
   summary said that still holds. Pass the last seq of the page with \`--covered\`, and the
   version you read (no \`--version\` when creating the first summary):

       dura summary put --covered <last seq of the page> --version <version> < summary.md

3. Continue with the next page, and repeat until no unread entries are left.

If your session ends partway, the next one starts from the summary and loses nothing.
A sub-agent reads what its task needs and does not write the summary.

\`--max-chars\` cuts longer bodies and marks each cut with the full length. An entry you saw only
cut is not fully read: before the summary covers it, read the whole entry when the rest may matter
(a decision, a question, a result), by its seq:

    dura journal 37

Journal entries are always returned oldest first. \`--limit\` defaults to ${JOURNAL_LIMIT.default} and
is at most ${JOURNAL_LIMIT.max}; \`--after\` and \`--before\` cannot be combined.
\`--before <seq>\` returns the newest entries before that seq (a large value gives the latest):

    dura journal --before 1000000000 --limit 20

If older entries remain, the output ends with
\`Older entries before #X are not shown and have not been read. Continue with before=X.\`
If you started below the latest entry, it also says which newer entries are not shown.
Entries you skipped this way are unread: do not treat them as read.

The search above returns matches newest first. Every keyword must occur in the body (ASCII letters ignore
case; quote a phrase as one argument), and \`--kind\` filters by kind. If more matches remain,
the output gives the next \`--before\`. Search does not replace reading the entries after C.

One section (raw Markdown on stdout; its version on stderr):

    dura section get plan
    dura section get plan --json

Every API command except \`guide\` supports \`--json\`, including \`log\`, \`status\`,
\`section put\` and \`section replace\`. Section write responses include the new
\`section.version\`; without \`--json\`, the CLI reports that version on stderr.
\`guide\` is Markdown only. List accessible states with \`dura list\`.

## Writing

Report your work at each milestone (sub-agents should do this when they finish):

    dura log --kind report < report.md

Include what changed, the result, relevant links and the next step.

Edit part of a section: prefer this over rewriting the whole section, so nothing gets dropped.
Read the section first and use the version reported by \`section get\` (or the version
comment in \`show\`). The example assumes you read version 7:

    dura section get tasks
    dura section replace tasks --version 7 --old "- [ ] write tests" --new "- [x] write tests"

\`--old\` must match exactly once; use \`--all\` only when you intend to replace every
occurrence. The CLI sends \`--version\` as the HTTP \`If-Match\` header.

Replace a whole section (omit \`--version\` only when creating a new section):

    dura section put plan --version 7 < plan.md

Update the journal summary when about ${RESUME.summaryAfter} entries have accumulated after it (the orchestrator does this).
Write the current situation, key decisions, open questions and next steps, and pass with
\`--covered\` the last seq you actually read and reflected. Never pass a newer seq: entries
appended while you were writing must stay unread for the next session. Pass the summary
version you read (omit \`--version\` only when creating the summary):

    dura summary get
    dura summary put --covered 41 --version 3 < summary.md

Change the status. Use \`waiting\` when you need a human decision and put the question
in \`--note\`; use \`completed\` with a short summary when all goal criteria are met:

    dura status waiting --note "Should the API keep v1 compatibility?"
    dura status active --note "Resuming after the human decision."
    dura status completed --note "All goal criteria are met."

To offer choices, pass the questions as a JSON file (\`-\` reads stdin). Each question has its text and
options (a short label and an optional description); each question takes one answer, a choice or the
human's own words, and all of them are answered at once. Setting \`waiting\` opens a question and prints its id
(without \`--questions\`, the status note is the question). The human replies on the state's page in the Web UI;
the reply is appended to the journal as a \`decision\` and the status goes back to \`active\`:

    dura status waiting --note "Two things to decide." --questions - <<'JSON'
    [{"text": "Which name?", "options": [{"label": "dura"}, {"label": "agent-state", "description": "longer"}]},
     {"text": "Ship it this week?", "options": [{"label": "Yes"}, {"label": "No"}]}]
    JSON

Wait for the reply with the question id. \`dura wait\` asks the server every ${WAIT.cliIntervalSeconds} seconds and exits
when the question is answered (printing the answers, exit 0), closed (the status changed or a newer question replaced it)
or expired (exit 3 for both; an unreachable server, a 5xx or a 429 is tried again, and after ${WAIT.cliFailures} failures in a row it exits with an error (1 or 2) while the question stays open,
so check it with \`dura question\` and wait again). On closed, stop waiting for it and read the state again: wait for a newer question if one is open. Run it in the background, so waiting costs no model turns. The server judges the deadline:
${WAIT.cliHours} hours after the question was asked, the wait expires and the status note tells the human that you stopped.
Then end the session; the status stays \`waiting\`, and the next session finds a later reply in the journal as a \`decision\`.
Over MCP, \`wait_for_answer\` holds each call up to ${WAIT.maxSeconds} seconds; call it again while the question is open
(it expires ${WAIT.mcpMinutes} minutes after the question, since every call costs a model turn).
\`dura question\` prints a question and its answers at once:

    dura wait <questionId>
    dura question <questionId>

Change the title of the state:

    dura title "Rewrite search (phase 2)"

Attach an image, e.g. a screenshot for a report. The command prints the Markdown that shows it
(on stdout, so it can be appended to a file); put that in a journal entry, a section or the summary:

    dura image put screenshot.png --alt "Settings page after the fix"

To look at an image that Markdown shows as \`![...](/api/states/<state>/images/<imageId>)\`,
save it by its id (\`-o -\` writes it to stdout):

    dura image get <imageId> -o image.png

Connect the state to a related one (after asking the human), with a description for each side, and list,
change or remove connections. \`connection edit\` takes \`--description\` and/or \`--other-description\`,
both seen from the state given by \`--state\` / \`DURA_STATE\`:

    dura connect search-v1 --description "The previous phase: why the index is built this way" \\
      --other-description "The next phase: the rewrite"
    dura connections
    dura connection edit search-v1 --description "Phase 1: the original index design"
    dura disconnect search-v1

If the state does not exist, confirm its title and goal with the human, then create it
(with a token permitted to create states; \`--section\` repeats and reads each file):

    dura create --id search-rewrite --title "Rewrite search" --section goal=goal.md

Every earlier version of a section or of the summary stays readable, newest first, in pages
(${REVISION_LIMIT.default} versions by default, \`--limit\` up to ${REVISION_LIMIT.max}). When older versions
remain, the output says so; pass the version it gives as \`--before\` (JSON has \`nextBefore\`, or null):

    dura section revisions plan
    dura section revisions plan --before 12
    dura summary revisions

## When a write is rejected

- \`409 version_conflict\`: someone changed the section after you read it. Read it again,
  re-apply your change to the new content, and retry with \`--version <new version>\`.
- \`422 old_not_found\` / \`old_not_unique\`: copy the text to replace exactly from a fresh read,
  with enough context to be unique.
- \`428 precondition_required\`: the section exists; read it and pass \`--version\`.
- \`422 seq_out_of_range\` (summary): \`--covered\` is beyond the last journal entry.
- \`413 too_large\` / \`415 unsupported_image_type\`: images must be PNG, JPEG, WebP or GIF
  (not SVG) and at most ${IMAGE_MAX_BYTES / 1024 / 1024} MB.

The same version rules apply to the journal summary: on a conflict, read it again with
\`dura summary get\`, read the journal after its covered seq, merge, and retry.

For a section error, run \`dura section get <name>\` to read the current content
and version before retrying. The CLI prints a next-step hint when a request fails.
\`401 unauthorized\` means the token is missing, invalid or revoked;
\`403 forbidden\` means it lacks permission for the operation or state.

REST error responses are JSON: \`{"error": {"code": "...", "message": "..."}}\`. The message says what to do next.
When Markdown is asked for (\`Accept: text/markdown\` or \`text/plain\`, or \`?format=md\`), errors are text instead:
the line \`Error (<code>): <message>\`, then one \`<key>: <JSON value>\` line for each extra field of the JSON form
(such as \`currentVersion: 7\` on \`version_conflict\`).

## Suggested loop

1. Orchestrator: follow Reading: \`dura summary get\`, then \`dura show --after C --limit ${RESUME.page} --max-chars ${RESUME.maxChars}\`
   and \`dura journal --after <last seq>\` until no unread entries are left. With many unread entries,
   update the summary page by page as described there.
2. Pick the next task and hand it to a sub-agent together with \`DURA_STATE\`.
3. Sub-agent: do the work, then append a report with \`dura log --kind report\`.
4. Orchestrator: read new reports, update \`tasks\` / \`design\` with targeted replacements, repeat.
   When about ${RESUME.summaryAfter} entries have accumulated after the summary, update it with \`dura summary put --covered <seq>\`.
5. When the done-criteria in \`goal\` are met, set status \`completed\` with a summary.
   If you are blocked on a human decision, set \`waiting\` with the question, then wait for the answer
   (\`dura wait <questionId>\` in the background) or stop.

## API reference

The CLI is a client of this REST API. Direct HTTP requests use
\`Authorization: Bearer $DURA_TOKEN\`. The guide endpoint is public: it ignores the Authorization header.

### Read with HTTP

The journal summary (raw Markdown; its version is in \`ETag\` and the covered seq C in
\`X-Covered-Through-Seq\`; \`404 summary_not_found\` if there is none, then C is 0):

    curl -sS -i -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/summary"

The summary, the sections and the first page of the journal after C (follow Reading above):

    curl -sS -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE?after=C&limit=${RESUME.page}&maxChars=${RESUME.maxChars}"

The document ends with the last returned journal seq, and says when newer entries are not shown
(JSON has \`latestSeq\`, the newest seq in the state). Then read on with the journal endpoint
using that seq as after, until no unread entries are left.

One section (raw Markdown; its version is in the \`ETag\` header):

    curl -sS -i -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/sections/plan"

New journal entries only (JSON has \`latestSeq\` too):

    curl -sS -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/journal?after=41&limit=${RESUME.page}&maxChars=${RESUME.maxChars}"

The newest entries before a seq (oldest first; JSON has \`olderBefore\`, the next \`before\` or null, and
\`latestSeq\`, the newest seq in the state),
bodies cut to 500 characters, and one whole entry:

    curl -sS -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/journal?before=1000000000&limit=20&maxChars=500"
    curl -sS -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/journal/37"

Search the journal, newest first (\`q\`: keywords that must all occur, \`"..."\` keeps a phrase; \`kind\`;
at least one of them; \`limit\` defaults to ${SEARCH_LIMIT.default}, at most ${SEARCH_LIMIT.max}; JSON has \`nextBefore\`, the next \`before\` or null):

    curl -sS -G -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      --data-urlencode "q=sqlite migration" -d kind=decision \\
      "$DURA_URL/api/states/$DURA_STATE/journal/search"

### Write with HTTP

Report your work (sub-agents should do this when they finish):

    curl -sS -X POST -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: text/markdown" \\
      --data-binary @report.md "$DURA_URL/api/states/$DURA_STATE/journal?kind=report"

Edit part of a section: prefer this over rewriting the whole section, so nothing gets dropped.
\`old\` must match exactly once (or set \`"replaceAll": true\`). \`If-Match\` is the version you read.

    curl -sS -X POST -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
      -H "If-Match: 7" -d '{"old": "- [ ] write tests", "new": "- [x] write tests"}' \\
      "$DURA_URL/api/states/$DURA_STATE/sections/tasks/replace"

Replace a whole section (omit \`If-Match\` only when creating a new section):

    curl -sS -X PUT -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: text/markdown" \\
      -H "If-Match: 7" --data-binary @plan.md "$DURA_URL/api/states/$DURA_STATE/sections/plan"

Write the journal summary with the last journal seq it reflects (omit \`If-Match\` only when creating it):

    jq -n --rawfile content summary.md '{content: $content, coveredThroughSeq: 41}' |
      curl -sS -X PUT -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
        -H "If-Match: 3" --data-binary @- "$DURA_URL/api/states/$DURA_STATE/summary"

Change the status. Use \`waiting\` when you need a human decision and put the question in \`statusNote\`;
use \`completed\` with a short summary when the goal's done-criteria are met:

    curl -sS -X PATCH -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
      -d '{"status": "waiting", "statusNote": "Should the API keep v1 compatibility?"}' \\
      "$DURA_URL/api/states/$DURA_STATE"

With \`status: waiting\`, \`questions\` offers choices: \`[{"text": "...", "options": [{"label": "...", "description": "..."}]}]\`
(at most ${QUESTION_LIMITS.items} questions of ${QUESTION_LIMITS.options} options; each takes a choice or the human's own words).
Every change into \`waiting\` opens a question; the response has it as \`question\` (its \`id\` and \`items\`),
and \`GET /api/states/:id\` shows the open one.

Read a question and, once answered, the answers. \`wait\` holds the request up to ${WAIT.maxSeconds} seconds while it is
open; \`waiter\` (\`cli\` or \`mcp\`) makes it expire ${WAIT.cliHours} hours or ${WAIT.mcpMinutes} minutes after it was asked.
The \`X-Question-Status\` header (and \`question.status\` in JSON) is \`open\`, \`answered\`, \`closed\` or \`expired\`;
on \`expired\`, stop waiting and end the session; on \`closed\`, read the state again (a newer question may be open):

    curl -sS -i -H "Authorization: Bearer $DURA_TOKEN" -H "Accept: text/markdown" \\
      "$DURA_URL/api/states/$DURA_STATE/questions/<questionId>?wait=${WAIT.maxSeconds}&waiter=cli"

Upload an image as the raw request body (the format is told from its bytes; \`alt\` is only used in the
returned \`image.markdown\`), and download one by its id:

    curl -sS -X POST -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: image/png" \\
      --data-binary @screenshot.png "$DURA_URL/api/states/$DURA_STATE/images?alt=Settings%20page"
    curl -sS -H "Authorization: Bearer $DURA_TOKEN" -o image.png \\
      "$DURA_URL/api/states/$DURA_STATE/images/<imageId>"

Connect two states (the token must be able to write both). \`description\` is what the other state is to the
one in the path, \`otherDescription\` what that one is to the other; PATCH changes either, DELETE removes it:

    curl -sS -X POST -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
      -d '{"other": "search-v1", "description": "The previous phase", "otherDescription": "The next phase"}' \\
      "$DURA_URL/api/states/$DURA_STATE/connections"
    curl -sS -X PATCH -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
      -d '{"description": "Phase 1: the original index design"}' "$DURA_URL/api/states/$DURA_STATE/connections/search-v1"
    curl -sS -X DELETE -H "Authorization: Bearer $DURA_TOKEN" "$DURA_URL/api/states/$DURA_STATE/connections/search-v1"

After confirming the title and goal with the human, create a new state
(only with a token that is not limited to specific states):

    curl -sS -X POST -H "Authorization: Bearer $DURA_TOKEN" -H "Content-Type: application/json" \\
      -d '{"id": "search-rewrite", "title": "Rewrite search", "sections": {"goal": "..."}}' \\
      "$DURA_URL/api/states"

### Endpoints

${endpointList()}
    POST   /mcp                                          MCP (Streamable HTTP, stateless, bearer token)

Send \`Accept: text/markdown\` to get Markdown instead of JSON where it makes sense.
`;
}

/** "`list_states` (list), `show_state` (show), ..." from the spec, so the guide lists every tool. */
function toolMap(): string {
  const items = operations().flatMap(([, op]) => {
    const commands = cliCommands(op);
    // An operation offered as several commands and tools lists them in the same order.
    return mcpTools(op).map((tool, i) => {
      const cmd = commands[i];
      const words = cmd ? [cmd.command, ...cmd.params.filter((p) => p.cli?.positional === true).map((p) => p.cli?.label ?? p.name)] : [];
      return `\`${tool.tool}\`${cmd ? ` (${words.join(" ")})` : ""}`;
    });
  });
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** One line per operation, from the spec. */
function endpointList(): string {
  return operations()
    .map(([, op]) => {
      const query = op.params.filter((p) => p.in === "query").map((p) => `?${p.name}=`);
      const body = op.params.filter((p) => p.in === "body").map((p) => `${p.name}${p.required ? "" : "?"}`);
      const version = op.params.find((p) => p.in === "ifMatch");
      const rawQuery = op.params.filter((p) => p.in === "body" && op.rawBody !== undefined && p.name !== op.rawBody).map((p) => `?${p.name}=`);
      const bytes = op.params.some((p) => p.type === "bytes");
      const notes = [
        bytes ? "" : body.length ? `{${body.join(", ")}}${op.rawBody ? ` or a Markdown body${rawQuery.length ? ` with ${rawQuery.join(", ")}` : ""}` : ""}` : "",
        query.length ? `(${query.join(", ")})` : "",
        op.response === "bytes" ? "(binary response)" : "",
        version ? (version.required ? "(If-Match required)" : "(If-Match: version)") : "",
      ].filter(Boolean);
      return `    ${op.method.padEnd(6)} ${`/api${op.path}`.padEnd(45)} ${[op.doc, ...notes].join(" ")}`;
    })
    .join("\n");
}
