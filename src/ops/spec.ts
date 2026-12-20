/**
 * Every operation of dura, described once. The REST API registers its routes from this list, and the
 * CLI and the MCP server build their commands and tools from it, so a new operation or parameter
 * reaches all three by being added here (test/ops.test.ts checks that nothing is left out).
 *
 * This file must stay free of imports: the CLI is bundled on its own and must not pull in server code.
 */

export const STATUSES = ["active", "waiting", "completed", "abandoned"] as const;

/** Page sizes of the journal. The store applies them; the spec tells clients. */
export const JOURNAL_LIMIT = { default: 200, max: 1000 } as const;
export const SEARCH_LIMIT = { default: 20, max: 100 } as const;
/** Page size of the version history of a section or of the summary, newest first. */
export const REVISION_LIMIT = { default: 20, max: 100 } as const;
/**
 * The resume procedure the guide, the MCP instructions and the CLI hints describe: read the entries after the
 * summary in pages of RESUME.page entries with bodies cut at RESUME.maxChars, and update the summary when about
 * RESUME.summaryAfter entries have accumulated after it.
 */
export const RESUME = { page: 100, maxChars: 2000, summaryAfter: 20 } as const;

/** The largest image accepted, in bytes (10 MB). */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** The limits of the questions an agent asks when it sets the status to waiting, checked by the server. */
export const QUESTION_LIMITS = { items: 10, options: 10, text: 2000, label: 200, description: 1000, other: 10000 } as const;

/**
 * How agents wait for the human's reply. The server judges the deadline from when the question was asked:
 * `dura wait` (waiter cli) polls every cliIntervalSeconds for up to cliHours, and MCP's wait_for_answer (waiter mcp)
 * holds each call for up to maxSeconds, for up to mcpMinutes in all, since every call makes the model read its context again.
 * `dura wait` gives up after cliFailures transient failures in a row (an unreachable server, a 5xx or a 429).
 */
export const WAIT = { maxSeconds: 50, cliIntervalSeconds: 10, cliHours: 12, mcpMinutes: 60, cliFailures: 30 } as const;

/** The limit of each description of a connection, checked by the server. */
export const CONNECTION_LIMITS = { description: 2000 } as const;

/** Where a question stands, in the X-Question-Status header and the JSON of get_question. */
export const QUESTION_STATUSES = ["open", "answered", "closed", "expired"] as const;

/** The JSON Schema of the questions, told to MCP clients. */
export const QUESTIONS_SCHEMA = {
  type: "array",
  maxItems: QUESTION_LIMITS.items,
  items: {
    type: "object",
    properties: {
      text: { type: "string", description: "The question" },
      options: {
        type: "array",
        maxItems: QUESTION_LIMITS.options,
        description: "The choices; each question takes one answer, a choice or the human's own words (Other)",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Short label of the choice" },
            description: { type: "string", description: "Optional explanation of the choice" },
          },
          required: ["label"],
          additionalProperties: false,
        },
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
} as const;

/** "bytes" is binary data: the raw request body over REST, a file path in the CLI, base64 over MCP. */
export type ParamType = "string" | "integer" | "boolean" | "record" | "bytes" | "json";

export interface CliParam {
  /** Flag name without the dashes. Default: the param name in kebab case. */
  readonly flag?: string;
  /** Take the value from the positional arguments after the command; "rest" joins all of them. */
  readonly positional?: true | "rest";
  /** How "rest" joins the words: with spaces, or quoting a word that has spaces so it stays a phrase. */
  readonly join?: "words" | "phrases";
  /** Read the value from --file or stdin (after positional arguments, if any). */
  readonly stdin?: true;
  /** The value is the state id from --state / $DURA_STATE. */
  readonly state?: true;
  /** Placeholder in the help, e.g. "<seq>". */
  readonly label?: string;
  /** Help for the flag. Default: the param description. */
  readonly help?: string;
  /** Overrides `required` for the CLI. */
  readonly required?: boolean;
  /** A record flag: repeatable `--flag name=<file>`, each file read into the record. */
  readonly files?: true;
  /** A bytes param: the positional value is the path of a file whose bytes are sent. */
  readonly path?: true;
  /** A json param: the flag value is the path of a JSON file (- for stdin) whose value is sent. */
  readonly jsonFile?: true;
}

export interface McpParam {
  /** Argument name. Default: the param name. */
  readonly name?: string;
  /** Overrides `required` for MCP. */
  readonly required?: boolean;
}

/** Values a command or tool always sends for some params, which it then does not take from the user. */
export type Fixed = Readonly<Record<string, string | number>>;

export interface Param {
  /** The name in the HTTP request: path segment, query parameter or JSON field. */
  readonly name: string;
  readonly type: ParamType;
  /** "ifMatch" is the version sent as If-Match. */
  readonly in: "path" | "query" | "body" | "ifMatch";
  readonly required?: boolean;
  /** JSON null is accepted (and passed on as null). */
  readonly nullable?: boolean;
  readonly default?: string | number | boolean;
  readonly enum?: readonly string[];
  /** Checked by the server. */
  readonly minimum?: number;
  /** Told to clients; the server clamps larger values. */
  readonly maximum?: number;
  /** A bytes param: the server stops reading a larger body and rejects it with 413 too_large. */
  readonly maxBytes?: number;
  /** A json param: the JSON Schema told to MCP clients (the server checks the value itself). */
  readonly schema?: object;
  /** A blank string counts as not given. */
  readonly omitBlank?: boolean;
  /** Clients reject a blank value before sending. */
  readonly nonBlank?: boolean;
  readonly description: string;
  readonly cli?: CliParam;
  readonly mcp?: McpParam;
}

export interface Operation {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path under /api. Path params are `:name`. */
  readonly path: string;
  /** public: no token. token: any valid token. read / write: the state in the path. create: write without a state. */
  readonly auth: "public" | "token" | "read" | "write" | "create";
  /** Whether `Accept: text/markdown` gives Markdown ("only": nothing else). */
  readonly markdown: "yes" | "no" | "only";
  /** One line for the endpoint list of the guide. */
  readonly doc: string;
  readonly params: readonly Param[];
  /**
   * When the request body is not JSON, the whole body is this param; the other body params come from the query.
   * A bytes param is always the raw body.
   */
  readonly rawBody?: string;
  /** The successful response is binary (e.g. an image) rather than JSON or Markdown; its Content-Type says what. */
  readonly response?: "bytes";
  /** At most one of these params may be given. */
  readonly exclusive?: readonly string[];
  /** At least one of these params must be given. */
  readonly anyOf?: readonly string[];
  /** The server's message when none of `anyOf` is given. */
  readonly anyOfMessage?: string;
  /**
   * How the CLI and MCP offer the operation: one command and one tool, or several that each take some
   * of the params (e.g. PATCH /states/:id as `dura status` and `dura title`). Together they take every param.
   */
  readonly cli: CliCommand | readonly CliCommand[];
  readonly mcp: McpTool | readonly McpTool[];
}

export interface CliCommand {
  readonly command: string;
  readonly summary: string;
  /** The params this command takes (default: all). */
  readonly params?: readonly string[];
  /** Params this command always sends with these values. */
  readonly fixed?: Fixed;
  /** Repeat the request every WAIT.cliIntervalSeconds while the X-Question-Status header says open (`dura wait`). */
  readonly poll?: true;
}

export interface McpTool {
  readonly tool: string;
  readonly description: string;
  /** The params this tool takes (default: all). */
  readonly params?: readonly string[];
  /** Params this tool always sends with these values. */
  readonly fixed?: Fixed;
}

const list = <T extends object>(v: T | readonly T[]): readonly T[] => (Array.isArray(v) ? (v as readonly T[]) : [v as T]);

/** The params a command or tool takes from the user: those it names (default: all), except the fixed ones. */
const takes = (op: Operation, v: { params?: readonly string[]; fixed?: Fixed }) =>
  op.params.filter((p) => (!v.params || v.params.includes(p.name)) && !(v.fixed && p.name in v.fixed));

/** The CLI commands of an operation, each with its params and the values it always sends. */
export const cliCommands = (op: Operation) => list(op.cli).map((c) => ({ ...c, params: takes(op, c), fixed: c.fixed ?? {} }));

/** The MCP tools of an operation, each with its params and the values it always sends. */
export const mcpTools = (op: Operation) => list(op.mcp).map((t) => ({ ...t, params: takes(op, t), fixed: t.fixed ?? {} }));

const stateId = {
  name: "id",
  type: "string",
  in: "path",
  required: true,
  description: "State id",
  cli: { state: true },
  mcp: { name: "state" },
} as const satisfies Param;

const sectionName = {
  name: "name",
  type: "string",
  in: "path",
  required: true,
  description: "Section name, e.g. goal, plan, design, tasks",
  cli: { positional: true, label: "<name>" },
} as const satisfies Param;

const after = {
  name: "after",
  type: "integer",
  in: "query",
  description: "Only journal entries after this seq (default 0). Omit it when you pass before",
  cli: { label: "<seq>", help: "only entries after this seq" },
} as const satisfies Param;

const before = {
  name: "before",
  type: "integer",
  in: "query",
  description: "Only the newest journal entries before this seq (a large value gives the latest). Not with after",
  cli: { label: "<seq>", help: "the newest entries before this seq (a large value gives the latest)" },
} as const satisfies Param;

const limit = {
  name: "limit",
  type: "integer",
  in: "query",
  minimum: 1,
  maximum: JOURNAL_LIMIT.max,
  description: `At most this many journal entries (default ${JOURNAL_LIMIT.default})`,
  cli: { label: "<n>", help: "at most n entries" },
} as const satisfies Param;

const maxChars = {
  name: "maxChars",
  type: "integer",
  in: "query",
  minimum: 1,
  description:
    "Cut journal bodies longer than this many characters; the cut is marked with the length and get_journal_entry reads the whole entry",
  cli: { label: "<n>", help: "cut longer entry bodies to n characters (the cut is marked)" },
} as const satisfies Param;

const revisionChars = {
  name: "maxChars",
  type: "integer",
  in: "query",
  minimum: 1,
  description: "In Markdown, cut each version longer than this many characters; the cut is marked (JSON always has the whole text)",
  cli: { label: "<n>", help: "cut each version to n characters (the cut is marked)" },
} as const satisfies Param;

const revisionBefore = {
  name: "before",
  type: "integer",
  in: "query",
  minimum: 1,
  description: "Only versions below this one (the next page, from nextBefore)",
  cli: { label: "<version>", help: "only versions below this one (the next page)" },
} as const satisfies Param;

const revisionLimit = {
  name: "limit",
  type: "integer",
  in: "query",
  minimum: 1,
  maximum: REVISION_LIMIT.max,
  description: `At most this many versions (default ${REVISION_LIMIT.default})`,
  cli: { label: "<n>", help: "at most n versions" },
} as const satisfies Param;

const version = (what: string, required = false) =>
  ({
    name: "version",
    type: "integer",
    in: "ifMatch",
    required,
    description: `The ${what} version you read`,
    cli: { label: "<n>", help: "the version you read" },
  }) as const satisfies Param;

const otherState = {
  name: "other",
  type: "string",
  in: "path",
  required: true,
  description: "The id of the other state of the connection",
  cli: { positional: true, label: "<other>" },
} as const satisfies Param;

const connectionDescription = {
  name: "description",
  type: "string",
  in: "body",
  description: `Seen from this state: what the other state is to it, e.g. "The previous phase: the history of the API design" (at most ${CONNECTION_LIMITS.description} characters)`,
  cli: { label: "<text>", help: "seen from this state: what the other state is to it" },
} as const satisfies Param;

const otherDescription = {
  name: "otherDescription",
  type: "string",
  in: "body",
  description: `Seen from the other state: what this state is to it, e.g. "The next phase: continues the API work" (at most ${CONNECTION_LIMITS.description} characters)`,
  cli: { label: "<text>", help: "seen from the other state: what this state is to it" },
} as const satisfies Param;

const status = {
  name: "status",
  type: "string",
  in: "body",
  enum: STATUSES,
  description: "The new status",
} as const satisfies Param;

export const OPERATIONS = {
  guide: {
    method: "GET",
    path: "/guide",
    auth: "public",
    markdown: "only",
    doc: "this document",
    params: [],
    cli: { command: "guide", summary: "Print the usage guide served by the server (no token needed)" },
    mcp: {
      tool: "get_guide",
      description: "Read the usage guide served by this dura server: the model, the reading procedure, the CLI, the REST API and every endpoint.",
    },
  },
  listStates: {
    method: "GET",
    path: "/states",
    auth: "token",
    markdown: "yes",
    doc: "list states",
    params: [
      {
        name: "status",
        type: "string",
        in: "query",
        enum: STATUSES,
        omitBlank: true,
        description: "Only states with this status",
        cli: { label: "<status>", help: "only states with this status" },
      },
    ],
    cli: { command: "list", summary: "List the states the token can read" },
    mcp: { tool: "list_states", description: "List the states this token can read, with their status and status note." },
  },
  createState: {
    method: "POST",
    path: "/states",
    auth: "create",
    markdown: "no",
    doc: "create a state",
    params: [
      {
        name: "id",
        type: "string",
        in: "body",
        description: "State id: lowercase letters, digits, - and _ (default: made from the title)",
        cli: { label: "<id>", help: "the new state id (default: made from the title)" },
      },
      { name: "title", type: "string", in: "body", required: true, description: "Title", cli: { label: "<text>", help: "the title" } },
      { ...status, description: "Initial status (default: active)", cli: { label: "<status>", help: "the initial status (default: active)" } },
      {
        name: "statusNote",
        type: "string",
        in: "body",
        nullable: true,
        description: "Status note",
        cli: { flag: "note", label: "<text>", help: "the status note" },
        mcp: { name: "note" },
      },
      {
        name: "sections",
        type: "record",
        in: "body",
        description: "Initial sections: section name to Markdown, e.g. {\"goal\": \"...\"}",
        cli: { flag: "section", files: true, label: "<name>=<file>", help: "an initial section read from a file (repeatable)" },
      },
    ],
    cli: { command: "create", summary: "Create a state (--title, optionally --id, --status, --note, --section)" },
    mcp: {
      tool: "create_state",
      description:
        "Create a state with a title and, optionally, an id, status, status note and initial sections (e.g. goal). Ask the user before creating one.",
    },
  },
  showState: {
    method: "GET",
    path: "/states/:id",
    auth: "read",
    markdown: "yes",
    doc: "state, summary, sections and journal",
    params: [stateId, after, limit, maxChars],
    cli: { command: "show", summary: "Print the state: every section and the journal (Markdown)" },
    mcp: {
      tool: "show_state",
      description:
        "Read a state as Markdown: status, every section with its version, and journal entries after `after` (oldest first). Start a new session with `after` = the summary's coveredThroughSeq (get_summary; 0 without one). The output ends with the last journal seq and says when newer entries are not shown and have not been read; then continue with read_journal from that seq.",
    },
  },
  readJournal: {
    method: "GET",
    path: "/states/:id/journal",
    auth: "read",
    markdown: "yes",
    doc: "journal entries",
    params: [stateId, after, before, limit, maxChars],
    exclusive: ["after", "before"],
    cli: { command: "journal", summary: "Print journal entries after --after, or the newest before --before" },
    mcp: {
      tool: "read_journal",
      description:
        "Read journal entries after `after`, oldest first. While the output says newer entries are not shown and have not been read, call again with the last seq shown. " +
        "With `before` instead, read the newest `limit` entries before that seq (still oldest first); if older entries remain, the output says so and gives the next `before`.",
    },
  },
  getJournalEntry: {
    method: "GET",
    path: "/states/:id/journal/:seq",
    auth: "read",
    markdown: "yes",
    doc: "one whole entry",
    params: [
      stateId,
      { name: "seq", type: "integer", in: "path", required: true, minimum: 1, description: "Journal seq", cli: { positional: true, label: "<seq>" } },
    ],
    cli: { command: "journal", summary: "Print one whole journal entry" },
    mcp: { tool: "get_journal_entry", description: "Read one whole journal entry by its seq, e.g. one that read_journal or show_state cut with maxChars." },
  },
  searchJournal: {
    method: "GET",
    path: "/states/:id/journal/search",
    auth: "read",
    markdown: "yes",
    doc: "search the journal, newest first",
    params: [
      stateId,
      {
        name: "q",
        type: "string",
        in: "query",
        omitBlank: true,
        description: "Keywords separated by spaces; all must occur",
        cli: { positional: "rest", join: "phrases", label: "[keywords...]" },
      },
      {
        name: "kind",
        type: "string",
        in: "query",
        omitBlank: true,
        description: "Only entries of this kind, e.g. decision",
        cli: { label: "<kind>", help: "only entries of this kind" },
      },
      { ...before, description: "Only matches with seq below this (the next page)" },
      { ...limit, maximum: SEARCH_LIMIT.max, description: `At most this many matches (default ${SEARCH_LIMIT.default})` },
      maxChars,
    ],
    anyOf: ["q", "kind"],
    anyOfMessage: "Pass q (keywords) and/or kind to search the journal.",
    cli: { command: "search", summary: "Search the journal, newest first (every keyword must occur; --kind filters)" },
    mcp: {
      tool: "search_journal",
      description:
        "Search past journal entries of a state, newest first: every keyword in `q` must occur in the body (\"double quotes\" keep a phrase; ASCII letters ignore case), and `kind` filters by kind. " +
        "If more matches remain, the output gives the next `before`. Search finds past decisions; it does not replace reading the journal after the summary's covered seq.",
    },
  },
  getSection: {
    method: "GET",
    path: "/states/:id/sections/:name",
    auth: "read",
    markdown: "yes",
    doc: "one section",
    params: [stateId, sectionName],
    cli: { command: "section get", summary: "Print a section (its version goes to stderr)" },
    mcp: { tool: "get_section", description: "Read one section as Markdown, with the version to pass when you write it." },
  },
  putSection: {
    method: "PUT",
    path: "/states/:id/sections/:name",
    auth: "write",
    markdown: "no",
    doc: "write a whole section",
    params: [
      stateId,
      sectionName,
      { name: "content", type: "string", in: "body", required: true, description: "Markdown", cli: { stdin: true } },
      version("section"),
    ],
    rawBody: "content",
    cli: { command: "section put", summary: "Write a whole section from stdin or --file" },
    mcp: {
      tool: "put_section",
      description:
        "Write a whole section. Omit `version` only to create a new section; to overwrite, pass the version you read. Prefer replace_in_section for partial edits so nothing gets dropped.",
    },
  },
  replaceInSection: {
    method: "POST",
    path: "/states/:id/sections/:name/replace",
    auth: "write",
    markdown: "no",
    doc: "replace text in a section",
    params: [
      stateId,
      sectionName,
      version("section", true),
      { name: "old", type: "string", in: "body", required: true, description: "Exact text to replace", cli: { label: "<text>", help: "text to replace (must occur once)" } },
      { name: "new", type: "string", in: "body", required: true, description: "Replacement text", cli: { label: "<text>", help: "replacement text" } },
      { name: "replaceAll", type: "boolean", in: "body", description: "Replace every occurrence", cli: { flag: "all", help: "replace every occurrence" } },
    ],
    cli: { command: "section replace", summary: "Replace --old with --new in a section" },
    mcp: {
      tool: "replace_in_section",
      description: "Replace `old` with `new` in a section. `old` must occur exactly once unless replaceAll is true. Pass the version you read.",
    },
  },
  listSectionRevisions: {
    method: "GET",
    path: "/states/:id/sections/:name/revisions",
    auth: "read",
    markdown: "yes",
    doc: "versions of a section, newest first",
    params: [stateId, sectionName, revisionBefore, revisionLimit, revisionChars],
    cli: { command: "section revisions", summary: "Print the versions of a section, newest first (--before for older ones)" },
    mcp: {
      tool: "list_section_revisions",
      description:
        "Read the versions of a section, newest first, with who wrote each and when. Use it to see what changed or to recover dropped text. " +
        "If older versions remain, the output says so and gives the next `before`.",
    },
  },
  getSummary: {
    method: "GET",
    path: "/states/:id/summary",
    auth: "read",
    markdown: "yes",
    doc: "journal summary and its coveredThroughSeq",
    params: [stateId],
    cli: { command: "summary get", summary: "Print the journal summary (its version and covered seq go to stderr)" },
    mcp: {
      tool: "get_summary",
      description:
        "Read the journal summary: what the journal says so far, condensed for resuming, with the journal seq it covers through. Read it, then only the journal entries after that seq.",
    },
  },
  putSummary: {
    method: "PUT",
    path: "/states/:id/summary",
    auth: "write",
    markdown: "no",
    doc: "write the journal summary",
    params: [
      stateId,
      {
        name: "content",
        type: "string",
        in: "body",
        required: true,
        description: "Markdown: current situation, key decisions, open questions, next steps",
        cli: { stdin: true },
      },
      {
        name: "coveredThroughSeq",
        type: "integer",
        in: "body",
        required: true,
        description: "The last journal seq reflected in content",
        cli: { flag: "covered", label: "<seq>", help: "the last journal seq the summary reflects" },
      },
      version("summary"),
    ],
    cli: { command: "summary put", summary: "Write the journal summary from stdin or --file, with --covered" },
    mcp: {
      tool: "put_summary",
      description:
        "Write the whole journal summary together with coveredThroughSeq, the last journal seq the summary reflects. Never set it beyond the entries you actually read. Omit `version` only to create the summary; to overwrite, pass the version you read.",
    },
  },
  listSummaryRevisions: {
    method: "GET",
    path: "/states/:id/summary/revisions",
    auth: "read",
    markdown: "yes",
    doc: "versions of the summary, newest first",
    params: [stateId, revisionBefore, revisionLimit, revisionChars],
    cli: { command: "summary revisions", summary: "Print the versions of the journal summary, newest first (--before for older ones)" },
    mcp: {
      tool: "list_summary_revisions",
      description:
        "Read the versions of the journal summary, newest first, each with the journal seq it covered through. " +
        "If older versions remain, the output says so and gives the next `before`.",
    },
  },
  appendJournal: {
    method: "POST",
    path: "/states/:id/journal",
    auth: "write",
    markdown: "no",
    doc: "append to the journal",
    params: [
      stateId,
      {
        name: "kind",
        type: "string",
        in: "body",
        default: "note",
        description: "report | decision | note | ... (default: note)",
        cli: { label: "<kind>", help: "report | decision | note | ... (default: note)" },
      },
      {
        name: "body",
        type: "string",
        in: "body",
        required: true,
        nonBlank: true,
        description: "Markdown",
        cli: { positional: "rest", join: "words", stdin: true, label: "[message...]" },
      },
    ],
    rawBody: "body",
    cli: { command: "log", summary: "Append to the journal (message from args, stdin or --file)" },
    mcp: {
      tool: "append_journal",
      description:
        "Append an entry to the journal. Use kind report for work reports (what changed, the result, links, the next step) and decision for decisions.",
    },
  },
  uploadImage: {
    method: "POST",
    path: "/states/:id/images",
    auth: "write",
    markdown: "no",
    doc: "upload an image (PNG, JPEG, WebP or GIF, at most 10 MB) sent as the raw request body",
    params: [
      stateId,
      {
        name: "data",
        type: "bytes",
        in: "body",
        required: true,
        maxBytes: IMAGE_MAX_BYTES,
        description: "The image: PNG, JPEG, WebP or GIF (not SVG), at most 10 MB",
        cli: { positional: true, path: true, label: "<file>" },
      },
      {
        name: "alt",
        type: "string",
        in: "query",
        omitBlank: true,
        description: "Alt text for the Markdown reference in the response (default: image)",
        cli: { label: "<text>", help: "alt text for the Markdown reference (default: image)" },
      },
    ],
    rawBody: "data",
    cli: { command: "image put", summary: "Upload an image file and print the Markdown that shows it" },
    mcp: {
      tool: "upload_image",
      description:
        "Upload an image (PNG, JPEG, WebP or GIF, at most 10 MB; base64 in `data`), e.g. a screenshot for a work report. " +
        "Returns the Markdown that shows it, to put in a journal entry, section or summary. " +
        "If you can run the dura CLI, use `dura image put <file>` instead: base64 in a tool call takes much of the context.",
    },
  },
  getImage: {
    method: "GET",
    path: "/states/:id/images/:imageId",
    auth: "read",
    markdown: "no",
    response: "bytes",
    doc: "the bytes of an image, with its Content-Type",
    params: [
      stateId,
      {
        name: "imageId",
        type: "string",
        in: "path",
        required: true,
        description: "Image id: the last segment of the image URL /api/states/<state>/images/<imageId>",
        cli: { positional: true, label: "<imageId>" },
      },
    ],
    cli: { command: "image get", summary: "Save an image to the file given with -o (- for stdout)" },
    mcp: {
      tool: "get_image",
      description:
        "Read an image of the state, e.g. one shown in Markdown as ![...](/api/states/<state>/images/<imageId>); pass the last segment of that URL as imageId.",
    },
  },
  getQuestion: {
    method: "GET",
    path: "/states/:id/questions/:questionId",
    auth: "read",
    markdown: "yes",
    doc: "a question and, once answered, the human's answers; `wait` holds the request until it is answered",
    params: [
      stateId,
      {
        name: "questionId",
        type: "string",
        in: "path",
        required: true,
        description: "Question id, from set_status (waiting) or the open question of show_state",
        cli: { positional: true, label: "<questionId>" },
      },
      {
        name: "wait",
        type: "integer",
        in: "query",
        maximum: WAIT.maxSeconds,
        description: `Hold the request up to this many seconds (at most ${WAIT.maxSeconds}) while the question is open`,
        cli: { label: "<seconds>", help: `hold the request up to this many seconds (at most ${WAIT.maxSeconds}) while the question is open` },
      },
      {
        name: "waiter",
        type: "string",
        in: "query",
        enum: ["cli", "mcp"],
        description:
          `Who is waiting: the question counts as expired ${WAIT.cliHours} hours (cli) or ${WAIT.mcpMinutes} minutes (mcp) after it was asked, ` +
          "and the server then tells the human in the status note that the agent stopped waiting",
        cli: { label: "<cli|mcp>", help: `who is waiting: expired ${WAIT.cliHours} h (cli) or ${WAIT.mcpMinutes} min (mcp) after the question` },
      },
    ],
    cli: [
      { command: "question", summary: "Print a question and, once answered, the answers" },
      {
        command: "wait",
        summary: `Wait for the answer to a question (polls every ${WAIT.cliIntervalSeconds} s, gives up ${WAIT.cliHours} h after it was asked; exit 0 answered, 3 expired or closed, 1 or 2 on errors); run it in the background`,
        params: ["id", "questionId"],
        fixed: { waiter: "cli" },
        poll: true,
      },
    ],
    mcp: [
      {
        tool: "get_question",
        description: "Read a question you asked with set_status (waiting): whether it is open, answered or closed, and the human's answers. Returns at once.",
        params: ["id", "questionId"],
      },
      {
        tool: "wait_for_answer",
        description:
          `Wait up to ${WAIT.maxSeconds} seconds for the human's answer to a question you asked with set_status (waiting). ` +
          "If it is still open, call it again; once it is answered, resume work with the answers. " +
          `After ${WAIT.mcpMinutes} minutes from the question it says expired: stop waiting and end the session (the next session reads the answer in the journal). ` +
          "If you can run the dura CLI in the background, prefer `dura wait <questionId>`: each call of this tool costs a model turn.",
        params: ["id", "questionId"],
        fixed: { wait: WAIT.maxSeconds, waiter: "mcp" },
      },
    ],
  },
  listConnections: {
    method: "GET",
    path: "/states/:id/connections",
    auth: "read",
    markdown: "yes",
    doc: "the connections of a state, each with what the other state is to this one",
    params: [stateId],
    cli: { command: "connections", summary: "List the connections of the state: each other state and what it is to this one" },
    mcp: {
      tool: "list_connections",
      description:
        "List the connections of a state: each connected state (id, title, status) and, seen from this state, what it is to this one. " +
        "show_state lists them too. Read a connected state only when it matters to your work.",
    },
  },
  createConnection: {
    method: "POST",
    path: "/states/:id/connections",
    auth: "write",
    markdown: "no",
    doc: "connect the state to another state (the token must be able to write both)",
    params: [
      stateId,
      { ...otherState, in: "body" },
      { ...connectionDescription, required: true },
      { ...otherDescription, required: true },
    ],
    cli: { command: "connect", summary: "Connect the state to another state (--description and --other-description, one for each side)" },
    mcp: {
      tool: "create_connection",
      description:
        "Connect a state to another state, e.g. the previous phase of the work. A connection has no direction and there is at most one per pair. " +
        "It takes two descriptions, one for each side: `description` (seen from this state, what the other state is) and `otherDescription` " +
        "(seen from the other state, what this state is). Each state shows only its own side. The token must be able to write both states. Ask the user before connecting states.",
    },
  },
  updateConnection: {
    method: "PATCH",
    path: "/states/:id/connections/:other",
    auth: "write",
    markdown: "no",
    doc: "change either description of a connection, as this state sees them",
    params: [stateId, otherState, connectionDescription, otherDescription],
    anyOf: ["description", "otherDescription"],
    anyOfMessage: "Pass description and/or otherDescription.",
    cli: { command: "connection edit", summary: "Change the descriptions of a connection (--description and/or --other-description)" },
    mcp: {
      tool: "update_connection",
      description:
        "Change the descriptions of a connection: `description` (seen from this state, what the other state is) and/or `otherDescription` " +
        "(seen from the other state, what this state is). The token must be able to write both states.",
    },
  },
  deleteConnection: {
    method: "DELETE",
    path: "/states/:id/connections/:other",
    auth: "write",
    markdown: "no",
    doc: "remove a connection",
    params: [stateId, otherState],
    cli: { command: "disconnect", summary: "Remove the connection between the state and another state" },
    mcp: {
      tool: "delete_connection",
      description: "Remove the connection between a state and another state. The token must be able to write both states. Ask the user before removing one.",
    },
  },
  updateState: {
    method: "PATCH",
    path: "/states/:id",
    auth: "write",
    markdown: "no",
    doc: "change the title, status or status note",
    params: [
      stateId,
      {
        name: "title",
        type: "string",
        in: "body",
        description: "New title",
        cli: { positional: true, required: true, label: "<title>" },
        mcp: { required: true },
      },
      { ...status, cli: { positional: true, required: true, label: "<status>" }, mcp: { required: true } },
      {
        name: "statusNote",
        type: "string",
        in: "body",
        nullable: true,
        description: "What the human should know or decide",
        cli: { flag: "note", label: "<text>", help: "what the human should know or decide" },
        mcp: { name: "note" },
      },
      {
        name: "questions",
        type: "json",
        in: "body",
        schema: QUESTIONS_SCHEMA,
        description:
          `Only with status waiting: the questions for the human, each with its text and choices (options: label and optional description), e.g. ` +
          `[{"text": "Which name?", "options": [{"label": "dura"}, {"label": "agent-state", "description": "longer"}]}]. ` +
          `Each question takes one answer: a choice, or the human's own words (Other). At most ${QUESTION_LIMITS.items} questions of ${QUESTION_LIMITS.options} options`,
        cli: { jsonFile: true, label: "<file>", help: "with waiting: a JSON file (- for stdin) of the questions for the human, e.g. [{\"text\": \"Which name?\", \"options\": [{\"label\": \"dura\"}]}]" },
      },
    ],
    cli: [
      { command: "status", summary: `Set the status: ${STATUSES.join(" | ")}`, params: ["id", "status", "statusNote", "questions"] },
      { command: "title", summary: "Change the title of the state", params: ["id", "title"] },
    ],
    mcp: [
      {
        tool: "set_status",
        description:
          "Set the status. waiting (with what the human should know in `note`, and optionally `questions` with choices) and completed (with a summary) notify the human; while already waiting, only new `questions` notify again (a new note alone does not). " +
          "Setting waiting opens a question whose id the result gives.",
        params: ["id", "status", "statusNote", "questions"],
      },
      { tool: "set_title", description: "Change the title of the state.", params: ["id", "title"] },
    ],
  },
} as const satisfies Record<string, Operation>;

export type OperationId = keyof typeof OPERATIONS;

export const operations = (): [OperationId, Operation][] => Object.entries(OPERATIONS) as [OperationId, Operation][];

/** Whether an operation is about the journal summary (its errors get summary hints in the CLI and MCP). */
export const isSummaryOperation = (op: Operation) => op.path.includes("/summary");

/** The CLI flag of a param. */
export const flagOf = (p: Param) => p.cli?.flag ?? p.name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The MCP argument name of a param. */
export const argOf = (p: Param) => p.mcp?.name ?? p.name;

/** Path with its params filled in (each value is encoded as one segment). */
export function fillPath(op: Operation, values: Record<string, string | number>): string {
  return op.path.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(String(values[name])));
}

/** The query string of the given params, in the order the operation lists them. */
export function queryString(op: Operation, values: Record<string, unknown>): string {
  const pairs = op.params
    .filter((p) => p.in === "query" && values[p.name] !== undefined)
    .map((p) => [p.name, String(values[p.name])] as [string, string]);
  return pairs.length ? `?${new URLSearchParams(pairs)}` : "";
}

const TYPE_NAMES = {
  string: "a string",
  integer: "a non-negative integer",
  boolean: "a boolean",
  record: "an object of strings",
  bytes: "binary data",
  json: "JSON",
};

/** "a string", "a non-negative integer or null", ... */
export const typeName = (p: Param) => `${TYPE_NAMES[p.type]}${p.nullable ? " or null" : ""}`;

/** Whether a JSON value has the param's type (null is checked by the caller). */
export function hasType(p: Param, v: unknown): boolean {
  switch (p.type) {
    case "string":
      return typeof v === "string";
    case "integer":
      return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    case "boolean":
      return typeof v === "boolean";
    case "record":
      return typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
    case "bytes":
      return v instanceof Uint8Array;
    case "json":
      return v !== undefined;
  }
}

/** The If-Match header for the version param, if one was given. */
export function ifMatchHeader(op: Operation, values: Record<string, unknown>): Record<string, string> {
  const p = op.params.find((x) => x.in === "ifMatch");
  return p && values[p.name] !== undefined ? { "If-Match": String(values[p.name]) } : {};
}

/**
 * The request body of the given params with its Content-Type, or undefined when the operation has none:
 * the bytes of a bytes param as they are, else JSON. An operation with a bytes param takes its other params in the
 * path or the query, since the body holds only the bytes.
 */
export function requestBody(op: Operation, values: Record<string, unknown>): { body: string | Uint8Array; contentType: string } | undefined {
  const fields = op.params.filter((p) => p.in === "body");
  if (fields.length === 0) return undefined;
  const bytes = fields.find((p) => p.type === "bytes");
  if (bytes) return { body: values[bytes.name] as Uint8Array, contentType: "application/octet-stream" };
  const json = Object.fromEntries(fields.filter((p) => values[p.name] !== undefined).map((p) => [p.name, values[p.name]]));
  return { body: JSON.stringify(json), contentType: "application/json" };
}
