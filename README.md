# dura

A server that keeps the shared working state of AI agent loops (an orchestrator and its sub-agents) outside of any single session.
The REST API is the source of truth, with the Web UI and CLI built on top as official clients.

## Concepts

A unit of work is called a **State**, and its contents are split into two kinds:

| Kind | Purpose | How it is written |
| --- | --- | --- |
| **Sections** | Arbitrarily named Markdown documents such as `goal`, `plan`, `design`, and `tasks` | Overwritten. Uses optimistic locking by version, keeping a full-text snapshot as a revision on every update |
| **Journal** | Append-only entries such as `report`, `decision`, and `note` | Append-only. The server assigns `seq`, so concurrent writes never conflict |

When the journal grows long, the orchestrator writes a **resume summary** (one per state). The summary stores both the text and how far through the journal it reflects (`coveredThroughSeq`) as a single version, with optimistic locking by version just like sections. A new session only needs to read the summary and the journal entries after it to resume work.

A new session resumes work by reading in the following order (the canonical procedure is under `Reading` in `/api/guide`):

1. Read the summary and check its covered seq (`C`, or `0` if there is no summary)
2. Read the sections and every journal entry after `C` (paging through about 100 entries at up to 2000 characters per body until no unread entries remain)
3. Look back at history before `C` only when needed, using search or `before`

Always start from the summary, not from a seq remembered from an earlier session. For a state with no summary yet or many unread entries, the orchestrator updates the summary after each page so that work is not lost if the session is interrupted and the entire history does not have to be loaded at once.

**Images** (PNG, JPEG, WebP, or GIF, up to 10 MB each) belong to a state and are embedded in Markdown across sections, journal entries, the summary, and status notes as `![alt](/api/states/:id/images/:imageId)`. Agents upload images with the `dura image put` CLI command or the `upload_image` MCP tool; humans upload them in the Web UI by pasting, dragging and dropping into the input field, or using the "Add image" button below it (which also offers the camera on smartphones). The button is shown only when JavaScript is enabled, and everything else continues to work without JavaScript. From the state's "Images" page, you can browse the state's images and copy their Markdown references. Images are never deleted automatically (earlier revisions and journal entries may still reference them), and only a human can delete an image uploaded by mistake from that list.

**Connections** are undirected links connecting states split by development phase or major feature, with at most one connection per pair of states. Each connection holds two required descriptions—what B is to A, and what A is to B—and each state's page and API response shows only its own side. `GET /api/states/:id` (`show_state`) includes the list of connections (each connected state's ID, title, status, and description from this state's perspective) in both JSON and Markdown, placing it right after status and before sections in Markdown. The connected state's goal is not included, so agents read the other state only when relevant to their work. Humans see links and descriptions on the state page in the Web UI and can create, edit, and delete them on the "Connections" page (where input labels include both state titles). You can also pick an existing state to connect directly from the new-state form; the default descriptions are `"The previous state"` (existing state as seen from the new state) and `"The next state"` (new state as seen from the existing state), with a button to swap them (shown only when JavaScript is enabled). Opening the form via "Create a new state connected to this one" on the "Connections" page pre-selects that state. Agents create, edit, and delete connections via the CLI (`dura connect` / `dura connection edit` / `dura disconnect`, listed with `dura connections`) or MCP (`create_connection` / `update_connection` / `delete_connection`, listed with `list_connections`), requiring a token with write access to both states. Connections to states the token cannot read are omitted from listings so descriptions do not leak information about inaccessible states.

Sub-agents only append `report` entries to the journal, while the orchestrator handles section updates.
Because appends never conflict with each other, no locking or claim mechanism is needed.

A state's status is one of `active`, `waiting`, `completed`, or `abandoned`.
When it changes to `waiting` (awaiting a human decision) or `completed`, dura sends notifications via Web Push and Webhooks.
When setting `waiting`, you can pass multiple questions (`questions`, each with body text and options having a short label and an optional description) in addition to the status note. Each question takes one answer—either one of the options or free text ("Other")—and all questions are answered at once. Every transition into `waiting` records a question with an ID and returns it in `question` on the response and in `GET /api/states/:id` (if no `questions` are provided, the status note acts as the question).
Humans reply on the state page in the Web UI by selecting an option or entering "Other" (free text, with image upload support). The reply is appended to the journal as a `decision` summarizing the questions and answers, status returns to `active`, and the status note is cleared.
Agents wait for a reply using the question ID. The CLI `dura wait <questionId>` polls the server every 10 seconds and prints the answers before exiting with code 0 (exit code 3 on expired or closed; transient network, 5xx, or 429 errors are retried on the next interval and exit with error code 1 or 2 after 30 consecutive failures, roughly 5 minutes; run it in the background so waiting consumes no model turns). Over MCP, `wait_for_answer` waits up to 50 seconds on the server per call and instructs the agent to call again if still unanswered. The server enforces the wait deadline from the question's creation time: 12 hours for the CLI and 60 minutes for MCP (shorter because every MCP call uses a model turn). Once past the deadline, it returns `expired` instructing the agent to end the session, and appends a note in English to the status note explaining that the agent stopped waiting (of the form `(The agent waiting with the CLI stopped waiting for an answer to question <id> at <timestamp>. ...)`, when using a writable token). On `closed` (the human changed status or a newer question replaced it), the agent re-reads the state. Because status stays `waiting`, if the human replies later it returns to `active` and the next session resumes by reading the `decision` entry in the journal. `dura question <questionId>` and `get_question` return the question and its answers immediately.

## API

```
GET     /api/states                                   List states (?status=)
POST    /api/states                                   Create a state {id?, title, status?, statusNote?, sections?}
GET     /api/states/:id                               State, summary, all sections, and journal (?after=, ?limit=, ?maxChars=)
PATCH   /api/states/:id                               {title?, status?, statusNote?, questions?} (questions only when waiting)
GET     /api/states/:id/questions/:questionId         Question and answers (?wait=<seconds> up to 50 s, ?waiter=cli|mcp for deadline; X-Question-Status: open / answered / closed / expired)
GET     /api/states/:id/connections                   List connections (descriptions from this state's perspective)
POST    /api/states/:id/connections                   Create a connection {other, description, otherDescription} (requires write access to both states)
PATCH   /api/states/:id/connections/:other            Edit descriptions {description?, otherDescription?} (from this state's perspective)
DELETE  /api/states/:id/connections/:other            Delete a connection
GET     /api/states/:id/sections/:name                Get a section (ETag contains its version)
PUT     /api/states/:id/sections/:name                Write a whole section (If-Match: version)
POST    /api/states/:id/sections/:name/replace        Replace part of a section with old/new (If-Match required)
GET     /api/states/:id/sections/:name/revisions      Section revisions (newest first, ?before=&limit=)
GET     /api/states/:id/summary                       Resume summary (ETag: version, X-Covered-Through-Seq: covered seq)
PUT     /api/states/:id/summary                       Write the summary {content, coveredThroughSeq} (If-Match: version)
GET     /api/states/:id/summary/revisions             Summary revisions (newest first, ?before=&limit=)
GET     /api/states/:id/journal                       Journal entries (?after=<seq> or ?before=<seq>, ?limit=, ?maxChars=)
GET     /api/states/:id/journal/:seq                  One whole journal entry
GET     /api/states/:id/journal/search                Search the journal (?q=, ?kind=, ?before=, ?limit=, ?maxChars=)
POST    /api/states/:id/journal                       Append an entry {kind, body}, or raw Markdown body + ?kind=
POST    /api/states/:id/images                        Upload an image (raw image bytes in body, ?alt= for returned Markdown; PNG / JPEG / WebP / GIF, up to 10 MB)
GET     /api/states/:id/images/:imageId               Download an image (binary)
GET     /api/guide                                    Usage guide for agents (Markdown)
POST    /mcp                                          MCP (Streamable HTTP; see "MCP" below)
```

- With `Accept: text/markdown`, `GET /api/states/:id` returns all sections and the journal from the specified position onward as a single Markdown document, letting an agent load its working context in one request.
- Section writes send the version you read in `If-Match`. Writing with a stale version returns `409 version_conflict` with a message explaining what to do next.
- Journal entries are returned oldest first. `after=<seq>` returns entries after that seq, while `before=<seq>` returns the newest `limit` entries before that seq (passing a large value for `before` returns the latest `limit` entries). If older entries remain, JSON includes the next `before` value in `olderBefore`, and Markdown states that older entries before `#X` are not shown and have not been read. JSON includes `latestSeq`, the newest seq in the state (returned for `after`, `before`, and `GET /api/states/:id`), and if newer entries exist beyond the returned range, Markdown states that newer entries after `#N` are not shown and can be read with `after=N`. `after` and `before` cannot be combined.
- With `maxChars=<n>`, bodies longer than `n` characters (Unicode code points) are truncated to the first `n` characters, noting that they were truncated and giving the full length (`truncated` and `totalChars` in JSON). Read the full entry with `GET /api/states/:id/journal/:seq`.
- `GET /api/states/:id/journal/search` searches journal entries in a state, newest first. `q` takes whitespace-separated keywords that must all appear in the body (`"..."` preserves a phrase, an unclosed `"` runs to the end, and ASCII letters are matched case-insensitively). `kind` filters by entry kind, and at least one of `q` or `kind` is required. `limit` defaults to 20 and is capped at 100. If more matches remain, JSON includes the next `before` value in `nextBefore`. Search is for finding past history and does not replace reading unread entries after the summary.
- `coveredThroughSeq` on the summary is the last seq the writer actually read and reflected. The server never advances it, and passing a value beyond the latest seq returns `422 seq_out_of_range`. Entries appended while the summary is being written remain unread for the next session.
- Section and summary revisions are returned newest first, 20 per page by default (`limit` up to 100). `before=<version>` returns versions before that one; if older versions remain, JSON includes the next `before` value in `nextBefore` (otherwise `null`), and Markdown ends with `Continue with before=X.`.
- `replace` uses the same `old`/`new` approach as the edit tools in Claude Code and Codex. `old` must match exactly once unless `replaceAll: true` is set.
- Sections and entry bodies can be sent either as raw `Content-Type: text/markdown` or as JSON.
- Errors are returned as JSON `{"error": {"code": "...", "message": "..."}}`. When Markdown is requested (`Accept: text/markdown` or `text/plain`, or `?format=md`), errors are returned as plain text starting with `Error (<code>): <message>`, followed by one `<key>: <JSON value>` line for each additional field on the error object (e.g., `currentVersion: 7` for `version_conflict`).
- `GET /api/guide` is public and ignores the `Authorization` header (so it remains readable even if a stale token is sent).
- Parameters are validated against `src/ops/spec.ts`, and invalid values return `400 bad_request` (e.g., an unknown `?status=`, `limit=0`, `/journal/0`, or a wrong JSON type). Writes that require `If-Match` check `If-Match` before validating the body and return `428 precondition_required` if it is missing.

Pointing an agent at the public `GET /api/guide` endpoint teaches it how to use both the CLI and the REST API. For example, you can add a one-line instruction to `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```
Manage work state with dura. First read $DURA_URL/api/guide, then follow its Reading procedure to review the summary and unread journal entries before choosing work.
```

## CLI

A zero-dependency CLI lives in `cli/` and is published on npm as [`@umigame-tech/dura`](https://www.npmjs.com/package/@umigame-tech/dura) (Node.js 20 or later). The command name is `dura`.

```bash
npm install -g @umigame-tech/dura
```

To use it from this repository, build it first:

```bash
npm run cli:build
```

If you need a standalone binary that runs without Node.js, you can compile it with [Bun](https://bun.sh). This produces `cli/dist/dura` for the current platform, which you can place on your `PATH`:

```bash
npm run cli:compile
```

To build for another platform, pass `--target`, such as `bun build cli/src/main.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-darwin-arm64 --outfile dura`. The `--no-compile-autoload-*` flags stop the compiled binary from loading `.env` or `bunfig.toml` from the working directory (preventing files in a project repository from overriding the token or server URL, or executing arbitrary code).

After `npm run cli:build`, you can invoke the CLI from any directory by absolute path, e.g. `node /absolute/path/to/dura/cli/dist/dura.js guide`. To make the local build available as `dura` on your `PATH`, run `npm link ./cli` from the repository root.

```bash
export DURA_URL=https://dura.example.com DURA_STATE=search-rewrite
```

`dura guide` reads a public endpoint, so it works with only `DURA_URL` and sends no token. Every other command also requires `DURA_TOKEN`. Even before installing the CLI, you can read the public guide with `curl -fsS "$DURA_URL/api/guide"`.

To keep tokens out of shell history, the CLI never accepts a token as a flag value. Set `DURA_TOKEN`, or read it with `--token-file <path>` or `--token-stdin` (when using `--token-stdin`, pass the body of `log` or `section put` via `--file`). `--url <url>` overrides `DURA_URL`, and `--state <id>` overrides `DURA_STATE`.

```
dura show                                   Every section and the journal (Markdown; --json for JSON)
dura list                                   States you can read
dura section get tasks                      Body to stdout, version to stderr
dura section put plan --version 3 < plan.md Write a whole section (omit --version to create one)
dura section replace tasks --version 7 --old "- [ ] CI" --new "- [x] CI"
dura log --kind report "Added CI"           Append to the journal (argument, stdin, or --file)
dura journal --after 41                     Journal entries after a seq
dura journal --before 1000000000 --limit 20 The latest 20 entries (--max-chars 500 cuts long bodies)
dura journal 37                             One whole journal entry
dura search SQLite --kind decision          Search the journal, newest first (every keyword must occur; --before for more)
dura summary get                            Summary to stdout, version and covered seq to stderr
dura summary put --covered 41 --version 3 < summary.md  Write the summary (omit --version to create it)
dura status waiting --note "Which name?"
dura status waiting --note "Two things" --questions q.json  Questions with choices (JSON file, - for stdin)
dura wait <questionId>                      Wait for the reply (polls every 10 s, expires 12 h after the question; exit 0 answered, 3 expired or closed, 1 or 2 on errors; run in the background)
dura question <questionId>                  Print a question and its answers at once
dura title "Rewrite search (phase 2)"       Change the title of the state
dura connections                            List connections (each connected state and what it is to this one)
dura connect dura-ph2 --description "The previous state" --other-description "The next state"  Create a connection (one description per side)
dura connection edit dura-ph2 --description "Phase 2: API design rationale"  Change descriptions (--description and/or --other-description)
dura disconnect dura-ph2                    Remove a connection
dura image put shot.png --alt "Settings"    Upload an image; prints the Markdown that shows it
dura image get <imageId> -o shot.png        Save an image (-o - for stdout)
dura create --id search --title "Rewrite search" --section goal=goal.md  Create a state (--section repeats)
dura section revisions tasks                Section versions, newest first (20 by default; --before for older ones)
dura summary revisions                      Summary versions, newest first, with each covered seq (--before for older ones)
dura guide                                  Print /api/guide
```

When a write is rejected, the CLI prints both the server error and a hint for what to run next (such as re-reading with `dura section get tasks` and retrying with `--version 8`).

### Publishing the CLI

After bumping `version` in `cli/package.json` and merging to `main`, tag the commit on `main` as `cli-v<version>` and push it. GitHub Actions (`.github/workflows/publish-cli.yml`) runs typecheck, tests, and the build, then stages the release on npm (`npm stage publish`). Tags on commits not on `main` are not published. `dura -V` reports the `version` from `cli/package.json`.

```bash
git switch main && git pull
```

```bash
git tag cli-v0.1.1 && git push origin cli-v0.1.1
```

A staged version is not published until a maintainer approves it with 2FA. Using npm 11.15 or later, check the stage ID and approve it:

```bash
npm stage list @umigame-tech/dura
```

```bash
npm stage approve <stage-id>
```

Authentication to npm uses Trusted Publishing. Register GitHub Actions (`umigame-tech/dura` and `publish-cli.yml`) as a Trusted Publisher in the npm package settings—no token is needed. npm automatically attaches provenance only when the repository is public (it cannot be attached from a private repository). Do not enable `npm publish` under Allowed actions (staging alone is sufficient).

## MCP

The server also exposes an MCP server (Streamable HTTP) at `POST /mcp`. No installation is required: connect with an agent Bearer token in the `Authorization` header.
It is a thin layer over the REST API, so permissions, optimistic locking, and notifications behave identically.

```bash
claude mcp add --transport http dura https://dura.example.com/mcp --header "Authorization: Bearer $DURA_TOKEN"
```

| Tool | CLI equivalent |
| --- | --- |
| `get_guide` | `dura guide` |
| `list_states` | `dura list` |
| `create_state` | `dura create` (`title`, `id`, `status`, `note`, `sections`) |
| `show_state` | `dura show` |
| `read_journal` | `dura journal` (`after` or `before`, `limit`, `maxChars`) |
| `get_journal_entry` | `dura journal <seq>` |
| `search_journal` | `dura search` (`q`, `kind`, `before`, `limit`, `maxChars`) |
| `get_section` | `dura section get` (prefixed with `<!-- version: N -->`) |
| `put_section` | `dura section put` |
| `replace_in_section` | `dura section replace` |
| `list_section_revisions` | `dura section revisions` |
| `get_summary` | `dura summary get` (prefixed with version and covered seq) |
| `put_summary` | `dura summary put` |
| `list_summary_revisions` | `dura summary revisions` |
| `append_journal` | `dura log` |
| `upload_image` | `dura image put` (`data` as base64; prefer the CLI when available) |
| `get_image` | `dura image get` (returns MCP image content) |
| `get_question` | `dura question` (returns immediately) |
| `wait_for_answer` | `dura wait` (waits up to 50 s on the server; call again if unanswered; expires 60 min after the question) |
| `list_connections` | `dura connections` |
| `create_connection` | `dura connect` (`other`, `description`, `otherDescription`) |
| `update_connection` | `dura connection edit` |
| `delete_connection` | `dura disconnect` |
| `set_status` | `dura status` |
| `set_title` | `dura title` |

- Pass the state ID in each tool's `state` argument. The `create_state` tool description asks the agent to confirm with the user before creating a state.
- Every REST API operation is also available via both the CLI and MCP (verified by `test/ops.test.ts`).
- The MCP endpoint is stateless and responds with JSON only (no SSE or session IDs). OAuth is not supported, so use a client that lets you configure custom headers.
- `initialize` returns a concise summary of the reading and writing procedure in `instructions`.

## Authentication

- **Human (Web UI)**: Logs in with passkeys (WebAuthn). Each instance has a single owner, and multiple passkeys can be registered.
- **Agents**: Issue named Bearer tokens from Settings in the Web UI. Tokens can be scoped to read-only or read-write, restricted to specific states, and revoked at any time. The token name is recorded as `updatedBy` on sections and `actor` on journal entries.

`DURA_SETUP_TOKEN` (configured on the server) is required only when registering the very first passkey.

## Notifications

Two notification channels can be configured in Settings:

- **Web Push**: The Web UI is a PWA. Click "Enable push on this device" to receive notifications on that device (on iPhone, add the app to the Home Screen first). VAPID keys are generated automatically on first use and stored in the database.
- **Webhook**: Supports ntfy, Slack, Discord, and generic JSON formats. For generic JSON, `event` is `state.status_changed` on status transitions and `test` for the Test button in Settings (the test payload uses a non-existent sample `stateId` of `example` and a `url` pointing to the Settings page).

Passing new `questions` while staying `waiting` (when an agent asks again) also triggers notifications just like a status change (for generic JSON, `event` is `state.status_changed` and `previousStatus` is also `waiting`). Because notifications are sent only for `waiting` and `completed`, returning to `active` when a human replies does not send a notification.

## Running

### Node + SQLite

```bash
npm install
```

```bash
DURA_SETUP_TOKEN=choose-a-secret npm run dev
```

Open http://localhost:8787 and register a passkey on the setup page. For production, build and run with:

```bash
npm run build && DURA_SETUP_TOKEN=... node dist/node.js
```

With Docker:

```bash
docker build -t dura .
```

```bash
docker run -p 8787:8787 -v dura-data:/data -e DURA_SETUP_TOKEN=... -e DURA_ORIGIN=https://dura.example.com dura
```

### Cloudflare Workers + D1

`wrangler.toml` omits `database_id` and looks up the D1 database by `database_name = "dura"`, so you do not need to commit a database ID to the repository.

First, create the D1 database (you do not need to copy the printed ID):

```bash
npx wrangler d1 create dura
```

Images are stored in the R2 bucket `dura-images` (binding name `IMAGES`). If the bucket does not exist yet, Wrangler creates it on the first deploy. To create it ahead of time:

```bash
npx wrangler r2 bucket create dura-images
```

Accounts without R2 enabled (enabling R2 requires a payment method on file) cannot create the bucket and deployment will fail. If you do not need images, remove `[[r2_buckets]]` from `wrangler.toml`: without the binding, image upload and retrieval return `501 images_not_configured`, while everything else works normally.

`npm run worker:deploy` applies database migrations and deploys the Worker:

```bash
npm run worker:deploy
```

#### Deploying with Workers Builds (GitHub integration)

Connect this repository to a Worker in the Cloudflare dashboard and set the deploy command in the build settings to:

```bash
npm run worker:deploy
```

Disable builds for non-production branches (such as PRs). Workers Builds runs `wrangler preview` on non-production branches, and previews do not inherit the production D1 binding, causing the build to fail under this configuration.

#### Registering the first passkey

Right before registering, set the setup token secret (no redeploy required):

```bash
npx wrangler secret put DURA_SETUP_TOKEN
```

Open `https://dura.<account-subdomain>.workers.dev/setup` and register your passkey. Once done, you can delete the secret; additional passkeys can be added from Settings while logged in.

```bash
npx wrangler secret delete DURA_SETUP_TOKEN
```

### Environment variables

| Name | Description |
| --- | --- |
| `DURA_SETUP_TOKEN` | Secret string used to register the first passkey. Initial setup is disabled when unset |
| `DURA_ORIGIN` | Browser-visible origin URL (e.g. `https://dura.example.com`). Set this when running behind a reverse proxy; used for passkeys and notification links |
| `DURA_NAME` | Relying party display name shown during passkey registration (default: `dura`) |
| `DURA_VAPID_SUBJECT` | Contact URI for Web Push (`mailto:` or `https:`). Defaults to the origin |
| `DURA_DB_PATH` | Path to the SQLite database file in the Node build (default: `./data/dura.db`) |
| `DURA_IMAGES_DIR` | Directory for storing images in the Node build (default: `images/` next to `DURA_DB_PATH`, so a single Docker volume backs up both DB and images) |
| `PORT` / `HOST` | Listen port and host for the Node build (default: `8787` / `0.0.0.0`) |

## Development

```bash
npm test
```

```bash
npm run typecheck
```

On npm 12 and later, install scripts run only for dependencies explicitly listed in `allowScripts` in `package.json` (`better-sqlite3`, `esbuild`, `workerd`). When adding a dependency with install scripts, inspect it with `npm install-scripts ls` and approve it if needed via `npm install-scripts approve <pkg> --no-allow-scripts-pin`.

After modifying the schema (`src/db/schema.ts`), generate a migration with `npm run db:generate`.

### Adding an operation

Every REST API, CLI, and MCP operation is defined once in `OPERATIONS` in `src/ops/spec.ts`. Defining the HTTP method and path, parameter types and descriptions, CLI command and flags, and MCP tool name and description automatically wires up API routing and input validation, CLI commands and help text, MCP tools and input schemas, and the endpoint/tool tables in `/api/guide`.

1. Add the operation (or a new parameter on an existing one) in `src/ops/spec.ts`
2. Implement the handler in `handlers` in `src/routes/api.ts` (omitting it causes a type error)
3. Only if you want custom formatting, add formatters to `OUTPUT` in `cli/src/cli.ts` and `src/mcp.ts` (otherwise the API response is printed as-is)
4. Document the command and tool in `README.md`, `cli/README.md`, and the dura skill

`test/ops.test.ts` verifies that every API route is in the spec, every operation and parameter is exposed in both the CLI and MCP, and the documentation mentions every command and tool. Because `src/ops/spec.ts` is bundled into the CLI, do not add imports to it.

### Project layout

```
src/
  app.ts            Hono app assembly (shared between Node and Workers)
  node.ts           Node + better-sqlite3 entrypoint
  worker.ts         Cloudflare Workers + D1 entrypoint
  store.ts          State / section / journal operations
  connections.ts    Connections between states (undirected, per-side descriptions)
  questions.ts      Waiting questions (multiple-choice items), reply recording, and wait deadlines
  images.ts         Image validation and storage (R2 or local files; image-files.ts handles Node file storage)
  auth.ts           Bearer tokens and sessions
  notify.ts         Notification delivery (Web Push / Webhook)
  guide.ts          /api/guide content
  db/schema.ts      Drizzle schema
  lib/webpush.ts    Web Push using WebCrypto (RFC 8291 / RFC 8292)
  ops/spec.ts       REST API, CLI, and MCP operation definitions (no imports; bundled into the CLI)
  ops/http.ts       Route registration and input validation from the spec
  routes/api.ts     REST API operation handlers
  mcp.ts            MCP server (tools generated from the spec)
  routes/webauthn.ts Passkey registration and login
  ui/               Server-rendered Web UI with Hono JSX
cli/src/            dura CLI (cli.ts is the core, main.ts is the Node entrypoint)
drizzle/            SQL migrations (shared between Node and D1)
```

## License

[MIT](LICENSE)
