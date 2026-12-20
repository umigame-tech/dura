import { eq } from "drizzle-orm";
import type { DB } from "./db";
import { pushSubscriptions, settings, webhooks, type StateStatus, type WebhookKind } from "./db/schema";
import type { Deps } from "./env";
import { nowIso } from "./lib/util";
import { generateVapidKeys, sendPush, type PushTarget, type VapidKeys } from "./lib/webpush";
import type { State } from "./store";

/** Status changes that wake up the human. */
export const NOTIFY_STATUSES: StateStatus[] = ["completed", "waiting"];

export type Notification = {
  title: string;
  body: string;
  url: string;
  stateId: string;
  status: StateStatus;
  previousStatus: StateStatus;
  actor: string;
  /** Set on the sample sent by the settings' Test buttons; no state changed. */
  test?: true;
};

/** The request never got a response (DNS, TLS, refused connection...), as opposed to a failure on our side. */
export class UnreachableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UnreachableError";
  }
}

/** fetch whose network failures are UnreachableError, so callers can tell them from other errors. */
export function reachFetch(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await fetchImpl(input, init);
    } catch (err) {
      throw new UnreachableError(err);
    }
  }) as typeof fetch;
}

export function buildNotification(state: State, previousStatus: StateStatus, actor: string, origin: string): Notification {
  const verb = state.status === "completed" ? "Completed" : "Waiting for you";
  return {
    title: `${verb}: ${state.title}`,
    body: state.statusNote?.trim() || `${actor} set the status to ${state.status}.`,
    url: `${origin}/s/${encodeURIComponent(state.id)}`,
    stateId: state.id,
    status: state.status,
    previousStatus,
    actor,
  };
}

export async function getVapidKeys(db: DB): Promise<VapidKeys> {
  const rows = await db.select().from(settings).where(eq(settings.key, "vapid"));
  if (rows[0]) return JSON.parse(rows[0].value) as VapidKeys;
  const keys = await generateVapidKeys();
  // If another request raced us, keep whichever was stored first.
  await db.insert(settings).values({ key: "vapid", value: JSON.stringify(keys) }).onConflictDoNothing();
  const [stored] = await db.select().from(settings).where(eq(settings.key, "vapid"));
  return JSON.parse(stored!.value) as VapidKeys;
}

export function webhookRequest(kind: WebhookKind, url: string, n: Notification): Request {
  const json = (body: unknown) =>
    new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  switch (kind) {
    case "ntfy":
      return new Request(url, {
        method: "POST",
        headers: {
          Title: encodeHeader(n.title),
          Click: n.url,
          Tags: n.status === "completed" ? "white_check_mark" : "raising_hand",
          Priority: n.status === "waiting" ? "high" : "default",
        },
        body: n.body,
      });
    case "slack":
      return json({ text: `*${n.title}*\n${n.body}\n<${n.url}|Open in dura>` });
    case "discord":
      return json({ content: `**${n.title}**\n${n.body}\n${n.url}`.slice(0, 2000) });
    default: {
      // A test is not a status change of the sample state, so it carries its own event name.
      const { test, ...rest } = n;
      return json({ event: test ? "test" : "state.status_changed", ...rest });
    }
  }
}

// HTTP header values must be ISO-8859-1; ntfy accepts RFC 2047 encoded words for anything else.
function encodeHeader(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  return `=?UTF-8?B?${b64}?=`;
}

/**
 * Send one push and return the push service's HTTP status.
 * A subscription the service reports as gone (404 / 410) is removed.
 * A network failure throws UnreachableError; other errors (such as a malformed subscription key) are thrown as they are.
 * Other failed statuses are left to the caller to report.
 */
export async function pushTo(deps: Deps, sub: PushTarget, n: Notification, keys?: VapidKeys): Promise<number> {
  const { db } = deps;
  const subject = deps.config.vapidSubject || new URL(n.url).origin;
  const status = await sendPush(sub, n, keys ?? (await getVapidKeys(db)), subject, reachFetch(deps.fetch ?? fetch));
  if (status === 404 || status === 410) {
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint));
  }
  return status;
}

/** A sample notification for the Test buttons in the settings. */
export function testNotification(origin: string, actor: string): Notification {
  const sample: State = {
    id: "example",
    title: "Test notification",
    status: "waiting",
    statusNote: "This is a test notification from dura.",
    questionId: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  // Tapping it opens the settings, where the Test button was pressed; the sample state does not exist.
  return { ...buildNotification(sample, "active", actor, origin), url: `${origin}/settings`, test: true };
}

/** Fan out to every push subscription and webhook. Never throws; failures are logged. */
export async function deliver(deps: Deps, n: Notification): Promise<void> {
  const { db } = deps;
  const fetchImpl = reachFetch(deps.fetch ?? fetch);
  const jobs: Promise<unknown>[] = [];

  const subs = await db.select().from(pushSubscriptions);
  if (subs.length > 0) {
    const keys = await getVapidKeys(db);
    for (const sub of subs) {
      jobs.push(
        pushTo(deps, sub, n, keys).then((status) => {
          if (status >= 400 && status !== 404 && status !== 410) {
            console.warn(`dura: push to ${new URL(sub.endpoint).host} failed with HTTP ${status}`);
          }
        }),
      );
    }
  }

  for (const hook of await db.select().from(webhooks)) {
    jobs.push(
      fetchImpl(webhookRequest(hook.kind, hook.url, n)).then((res) => {
        if (!res.ok) console.warn(`dura: webhook "${hook.name}" failed with HTTP ${res.status}`);
      }),
    );
  }

  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === "rejected") console.warn("dura: notification failed:", r.reason);
  }
}

export function runInBackground(deps: Deps, work: Promise<unknown>) {
  const guarded = work.catch((err) => console.error("dura: background task failed:", err));
  if (deps.waitUntil) deps.waitUntil(guarded);
}

/**
 * Called after any status change, from the API or the web UI. `openedQuestion` is true when the change opened a new
 * question, which is notified even while the state stays waiting (the agent asked again).
 */
export function notifyStatusChange(deps: Deps, state: State, previous: State, actor: string, origin: string, openedQuestion = false) {
  const changed = state.status !== previous.status || (openedQuestion && state.status === "waiting");
  if (!changed || !NOTIFY_STATUSES.includes(state.status)) return;
  runInBackground(deps, deliver(deps, buildNotification(state, previous.status, actor, origin)));
}
