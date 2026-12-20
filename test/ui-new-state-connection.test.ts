import { describe, expect, it, vi } from "vitest";
import { passkeys } from "../src/db/schema";
import { ApiError } from "../src/lib/errors";
import { ORIGIN, setup } from "./helpers";

// The new-state form checks the connection before it makes the state, so connecting fails afterwards only in a race
// (the chosen state deleted in between). This stands in for that race by failing createConnection on request.
const fail = vi.hoisted(() => ({ next: false }));
vi.mock("../src/connections", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/connections")>();
  return {
    ...original,
    createConnection: (...args: Parameters<typeof original.createConnection>) => {
      if (fail.next) throw new ApiError(404, "not_found", "State not found.");
      return original.createConnection(...args);
    },
  };
});

describe("new-state form", () => {
  it("keeps the new state and sends the human to connect again when connecting fails after it is made", async () => {
    const ctx = await setup();
    await ctx.db.insert(passkeys).values({ id: "cred", name: "laptop", publicKey: "x" });
    const cookie = await ctx.ownerCookie();
    const post = (path: string, fields: Record<string, string>) =>
      ctx.app.request(path, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    await post("/states", { title: "Phase 1", id: "p1" });

    fail.next = true;
    const res = await post("/states", { title: "Phase 2", id: "p2", connectTo: "p1", description: "a", otherDescription: "b" });
    fail.next = false;
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/s/p2/connections?done=connect-failed&other=p1#connect");
    const page = await (await ctx.app.request("/s/p2/connections?done=connect-failed&other=p1", { headers: { Cookie: cookie } })).text();
    expect(page).toContain("Created the state, but could not connect it, and the descriptions you wrote were not saved.");
    expect(page).toContain('<input type="hidden" name="other" value="p1"');
  });
});
