/**
 * What the CLI and MCP say after a successful write, from the API's JSON response. Shared so both
 * interfaces word it the same way. No imports: the CLI bundles this file.
 */

export const versionFromEtag = (etag: string | null) => /(\d+)/.exec(etag ?? "")?.[1] ?? "?";

const WRITTEN: Record<string, (json: any, input: Record<string, unknown>) => string> = {
  createState: ({ state }) => `Created state ${state.id} (${state.status}).`,
  putSection: ({ section }) => `Wrote section ${section.name} (version ${section.version}).`,
  replaceInSection: ({ section }) => `Wrote section ${section.name} (version ${section.version}).`,
  putSummary: ({ summary }) =>
    `Wrote the journal summary (version ${summary.version}, covers the journal through #${summary.coveredThroughSeq}).`,
  appendJournal: ({ entry }) => `Appended ${entry.kind} #${entry.seq}.`,
  uploadImage: ({ image }) =>
    `Uploaded image ${image.id} (${image.contentType}, ${image.size} bytes). Show it in Markdown with: ${image.markdown}`,
  createConnection: ({ connection }) => `Connected ${connection.stateId} and ${connection.other.id}.`,
  updateConnection: ({ connection }) => `Updated the connection between ${connection.stateId} and ${connection.other.id}.`,
  deleteConnection: ({ deleted }) => `Removed the connection between ${deleted.stateId} and ${deleted.other}.`,
  updateState: ({ state, question }, input) =>
    input.status === undefined && input.title !== undefined
      ? `Title of ${state.id} is now ${JSON.stringify(state.title)}.`
      : `Status of ${state.id} is now ${state.status}.` +
        (question
          ? ` Opened question ${question.id}` +
            (question.items.length > 0 ? ` (${question.items.length} question${question.items.length === 1 ? "" : "s"}).` : " (the status note is the question).")
          : ""),
};

/** The operations that have a one-line report (test/ops.test.ts checks that they exist). */
export const WRITTEN_OPERATIONS = Object.keys(WRITTEN);

/** The one-line report of a write, or undefined when the response is best shown as it is. */
export function writtenMessage(operation: string, text: string, input: Record<string, unknown>): string | undefined {
  const message = WRITTEN[operation];
  return message ? message(JSON.parse(text), input) : undefined;
}

/**
 * `Error (<code>): <message>` on the first line, then one `<key>: <JSON value>` line per detail (such as
 * currentVersion), so a client reading text keeps what the JSON form carries. The message is kept to one line.
 */
export function markdownError(code: string, message: string, details: Record<string, unknown> = {}): string {
  const lines = [`Error (${code}): ${message.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim()}`];
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined) lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Reads what markdownError writes. Unknown detail lines are ignored; the version hints need only currentVersion. */
export function parseMarkdownError(text: string): { code: string; message: string; currentVersion?: number } | undefined {
  const [first = "", ...rest] = text.trim().split(/\r?\n/);
  const md = /^Error \(([a-z_]+)\): ([\s\S]*)$/.exec(first);
  if (!md) return undefined;
  const error: { code: string; message: string; currentVersion?: number } = { code: md[1]!, message: md[2]! };
  for (const line of rest) {
    const detail = /^currentVersion: (\d+)$/.exec(line.trim());
    if (detail) error.currentVersion = Number(detail[1]);
  }
  return error;
}
