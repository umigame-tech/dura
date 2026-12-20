import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

export const STATE_STATUSES = ["active", "waiting", "completed", "abandoned"] as const;
export type StateStatus = (typeof STATE_STATUSES)[number];

export const states = sqliteTable(
  "states",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    status: text("status", { enum: STATE_STATUSES }).notNull().default("active"),
    statusNote: text("status_note"),
    // The open question while the status is waiting (questions.id), else null.
    questionId: text("question_id"),
    createdAt: text("created_at").notNull().default(now),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [index("states_status_idx").on(t.status, t.updatedAt)],
);

// The latest content of each section. Every write also lands in sectionRevisions.
export const sections = sqliteTable(
  "sections",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    content: text("content").notNull(),
    version: integer("version").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.name] })],
);

// Full snapshot per version. The primary key doubles as the optimistic lock:
// only one writer can claim version N+1.
export const sectionRevisions = sqliteTable(
  "section_revisions",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.name, t.version] })],
);

export const journalEntries = sqliteTable(
  "journal_entries",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    actor: text("actor").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.seq] })],
);

// The resume summary of a state's journal: one per state. coveredThroughSeq is the last journal seq
// whose content the summary reflects, so a new session reads the summary and then only entries after it.
// The content and coveredThroughSeq are always written together as one version.
export const journalSummaries = sqliteTable("journal_summaries", {
  stateId: text("state_id")
    .primaryKey()
    .references(() => states.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  coveredThroughSeq: integer("covered_through_seq").notNull(),
  version: integer("version").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull().default(now),
});

// Full snapshot per summary version. As with sectionRevisions, the primary key is the optimistic lock.
export const journalSummaryRevisions = sqliteTable(
  "journal_summary_revisions",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    coveredThroughSeq: integer("covered_through_seq").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.version] })],
);

// The images of a state. The bytes are kept outside the database (an R2 bucket on Workers, files on Node);
// a row says which images exist. Images are never deleted automatically, since old section versions and
// journal entries may still show them.
export const images = sqliteTable(
  "images",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.id] })],
);

// What an agent asked the human when it set the status to waiting: the items (each a question with its options),
// and once the human replied, the answers and the seq of the journal entry that records them.
export const questions = sqliteTable(
  "questions",
  {
    stateId: text("state_id")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    items: text("items", { mode: "json" }).$type<QuestionItem[]>().notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
    answers: text("answers", { mode: "json" }).$type<QuestionAnswer[] | null>(),
    answeredBy: text("answered_by"),
    answeredAt: text("answered_at"),
    answerSeq: integer("answer_seq"),
    // When an agent's wait first expired (the status note then told the human), else null.
    waitExpiredAt: text("wait_expired_at"),
  },
  (t) => [primaryKey({ columns: [t.stateId, t.id] })],
);

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  text: string;
  options: QuestionOption[];
}

/** The option chosen (its index and label), or the free text given as "Other". */
export type QuestionAnswer = { choice: number; label: string } | { other: string };

// An undirected link between two states, at most one per pair. stateA < stateB (by id), so the pair has one row.
// Each side has its own description: descriptionFromA says what B is to A, descriptionFromB what A is to B,
// and each state shows only its own side.
export const connections = sqliteTable(
  "connections",
  {
    stateA: text("state_a")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    stateB: text("state_b")
      .notNull()
      .references(() => states.id, { onDelete: "cascade" }),
    descriptionFromA: text("description_from_a").notNull(),
    descriptionFromB: text("description_from_b").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().default(now),
    updatedBy: text("updated_by").notNull(),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.stateA, t.stateB] }), index("connections_state_b_idx").on(t.stateB)],
);

// Named bearer tokens for agents. Only the SHA-256 hash of the secret is stored.
export const tokens = sqliteTable(
  "tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    // "read" or "write" (write implies read)
    scope: text("scope", { enum: ["read", "write"] }).notNull(),
    // JSON array of state ids, or null for every state
    stateIds: text("state_ids", { mode: "json" }).$type<string[] | null>(),
    createdAt: text("created_at").notNull().default(now),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [uniqueIndex("tokens_hash_idx").on(t.tokenHash)],
);

// Passkeys of the (single) owner of this instance.
export const passkeys = sqliteTable("passkeys", {
  id: text("id").primaryKey(), // credential id, base64url
  name: text("name").notNull(),
  publicKey: text("public_key").notNull(), // base64url
  counter: integer("counter").notNull().default(0),
  transports: text("transports", { mode: "json" }).$type<string[] | null>(),
  createdAt: text("created_at").notNull().default(now),
  lastUsedAt: text("last_used_at"),
});

export const sessions = sqliteTable("sessions", {
  idHash: text("id_hash").primaryKey(),
  createdAt: text("created_at").notNull().default(now),
  expiresAt: text("expires_at").notNull(),
});

export const webauthnChallenges = sqliteTable("webauthn_challenges", {
  id: text("id").primaryKey(),
  challenge: text("challenge").notNull(),
  expiresAt: text("expires_at").notNull(),
});

export const pushSubscriptions = sqliteTable("push_subscriptions", {
  endpoint: text("endpoint").primaryKey(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  label: text("label"),
  createdAt: text("created_at").notNull().default(now),
});

export const WEBHOOK_KINDS = ["json", "ntfy", "slack", "discord"] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind", { enum: WEBHOOK_KINDS }).notNull(),
  url: text("url").notNull(),
  createdAt: text("created_at").notNull().default(now),
});

// Instance-level key/value settings (e.g. generated VAPID keys).
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
