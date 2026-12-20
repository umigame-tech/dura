import { and, eq, or } from "drizzle-orm";
import type { DB } from "./db";
import { connections, states, type StateStatus } from "./db/schema";
import { ApiError, badRequest, isUniqueViolation, notFound } from "./lib/errors";
import { ID_PATTERN, nowIso } from "./lib/util";
import { CONNECTION_LIMITS } from "./ops/spec";

type Row = typeof connections.$inferSelect;

/**
 * A connection as one state sees it: the other state, what the other state is to this one (description),
 * and what this state is to the other one (otherDescription).
 */
export interface Connection {
  stateId: string;
  other: { id: string; title: string; status: StateStatus };
  description: string;
  otherDescription: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** The row of a pair: the smaller id is state A. */
const pair = (x: string, y: string) => (x < y ? { a: x, b: y } : { a: y, b: x });

const whereOf = (x: string, y: string) => {
  const { a, b } = pair(x, y);
  return and(eq(connections.stateA, a), eq(connections.stateB, b));
};

function view(stateId: string, row: Row, other: { id: string; title: string; status: StateStatus }): Connection {
  const fromA = row.stateA === stateId;
  return {
    stateId,
    other,
    description: fromA ? row.descriptionFromA : row.descriptionFromB,
    otherDescription: fromA ? row.descriptionFromB : row.descriptionFromA,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

const what = (x: string, y: string) => `Connection between "${x}" and "${y}"`;

/** A description, trimmed; a 400 when it is blank or too long. */
function checkConnectionDescription(name: string, value: string): string {
  const text = value.trim();
  if (!text) throw badRequest(`${name} must not be blank.`);
  if ([...text].length > CONNECTION_LIMITS.description) {
    throw badRequest(`${name} must be at most ${CONNECTION_LIMITS.description} characters.`);
  }
  return text;
}

async function stateSummary(db: DB, id: string) {
  const [row] = await db.select({ id: states.id, title: states.title, status: states.status }).from(states).where(eq(states.id, id));
  if (!row) throw notFound(`State "${id}"`);
  return row;
}

/**
 * The connections of a state, each as the state sees it, ordered by the other state's id.
 * `visible` filters the other states (a token sees no connection to a state it cannot read).
 */
export async function listConnections(db: DB, stateId: string, visible: (otherId: string) => boolean = () => true): Promise<Connection[]> {
  const rows = await db
    .select({ connection: connections, other: { id: states.id, title: states.title, status: states.status } })
    .from(connections)
    .innerJoin(
      states,
      or(
        and(eq(connections.stateA, stateId), eq(states.id, connections.stateB)),
        and(eq(connections.stateB, stateId), eq(states.id, connections.stateA)),
      ),
    )
    .where(or(eq(connections.stateA, stateId), eq(connections.stateB, stateId)));
  return rows
    .filter((r) => visible(r.other.id))
    .map((r) => view(stateId, r.connection, r.other))
    .sort((x, y) => (x.other.id < y.other.id ? -1 : x.other.id > y.other.id ? 1 : 0));
}

/**
 * Checks a new connection's input apart from the state it starts from: the other state's id and existence, and both
 * descriptions. Returns them trimmed. The new-state form calls it before making the state, then createConnection.
 */
export async function checkConnectionInput(db: DB, input: { other: string; description: string; otherDescription: string }) {
  const otherId = input.other.trim();
  if (!ID_PATTERN.test(otherId)) throw badRequest(`Invalid state id "${otherId}" for other.`);
  const fromThis = checkConnectionDescription("description", input.description);
  const fromOther = checkConnectionDescription("otherDescription", input.otherDescription);
  await stateSummary(db, otherId);
  return { otherId, fromThis, fromOther };
}

export async function createConnection(
  db: DB,
  stateId: string,
  input: { other: string; description: string; otherDescription: string },
  actor: string,
): Promise<Connection> {
  if (input.other.trim() === stateId) throw badRequest("A state cannot be connected to itself.");
  const { otherId, fromThis, fromOther } = await checkConnectionInput(db, input);
  await stateSummary(db, stateId);
  const { a } = pair(stateId, otherId);
  const ts = nowIso();
  try {
    await db.insert(connections).values({
      ...(a === stateId ? { stateA: stateId, stateB: otherId } : { stateA: otherId, stateB: stateId }),
      descriptionFromA: a === stateId ? fromThis : fromOther,
      descriptionFromB: a === stateId ? fromOther : fromThis,
      createdBy: actor,
      createdAt: ts,
      updatedBy: actor,
      updatedAt: ts,
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(
        409,
        "already_exists",
        `${what(stateId, otherId)} already exists (there is at most one per pair). Change its descriptions with update_connection.`,
      );
    }
    throw err;
  }
  return getConnection(db, stateId, otherId);
}

export async function getConnection(db: DB, stateId: string, otherId: string): Promise<Connection> {
  const [row] = await db.select().from(connections).where(whereOf(stateId, otherId));
  if (!row) throw notFound(what(stateId, otherId));
  return view(stateId, row, await stateSummary(db, otherId));
}

/** Changes either description, or both, as the state sees them. */
export async function updateConnection(
  db: DB,
  stateId: string,
  otherId: string,
  patch: { description?: string; otherDescription?: string },
  actor: string,
): Promise<Connection> {
  const fromThis = patch.description !== undefined ? checkConnectionDescription("description", patch.description) : undefined;
  const fromOther = patch.otherDescription !== undefined ? checkConnectionDescription("otherDescription", patch.otherDescription) : undefined;
  if (fromThis === undefined && fromOther === undefined) throw badRequest("Pass description and/or otherDescription.");
  const thisIsA = pair(stateId, otherId).a === stateId;
  const fromA = thisIsA ? fromThis : fromOther;
  const fromB = thisIsA ? fromOther : fromThis;
  const updated = await db
    .update(connections)
    .set({
      ...(fromA !== undefined ? { descriptionFromA: fromA } : {}),
      ...(fromB !== undefined ? { descriptionFromB: fromB } : {}),
      updatedBy: actor,
      updatedAt: nowIso(),
    })
    .where(whereOf(stateId, otherId))
    .returning({ a: connections.stateA });
  if (updated.length === 0) throw notFound(what(stateId, otherId));
  return getConnection(db, stateId, otherId);
}

export async function deleteConnection(db: DB, stateId: string, otherId: string): Promise<void> {
  const deleted = await db.delete(connections).where(whereOf(stateId, otherId)).returning({ a: connections.stateA });
  if (deleted.length === 0) throw notFound(what(stateId, otherId));
}

/** The connections in the Markdown of a state: each other state with what it is to this one. */
export function connectionsMarkdown(list: Connection[]): string {
  if (list.length === 0) return "";
  const items = list.map((c) => {
    const body = c.description
      .trim()
      .split("\n")
      .map((l) => (l.trim() ? `  ${l}` : ""))
      .join("\n");
    return `- **${c.other.id}** [${c.other.status}] ${c.other.title}\n${body}`;
  });
  return `${items.join("\n")}\n\n_Read a connected state (show_state with its id) only when it matters to your work._\n`;
}
