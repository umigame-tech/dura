import { describe, expect, it } from "vitest";
import { passkeys } from "../src/db/schema";
import { REVISION_LIMIT } from "../src/ops/spec";
import { setup } from "./helpers";

/** The version history is read in pages instead of every version at once (journal #5, item 12). */

/** A state whose section `plan` and summary each have `n` versions (version k holds "v<k>"). */
async function withVersions(n: number) {
  const ctx = await setup();
  const t = await ctx.tokenFor("agent");
  await ctx.call(t, "POST", "/api/states", { id: "s", title: "S" });
  for (let v = 1; v <= n; v++) {
    const ifMatch: Record<string, string> = v === 1 ? {} : { "If-Match": String(v - 1) };
    expect((await ctx.call(t, "PUT", "/api/states/s/sections/plan", `v${v}`, { "Content-Type": "text/markdown", ...ifMatch })).status).toBe(200);
    expect((await ctx.call(t, "PUT", "/api/states/s/summary", { content: `v${v}`, coveredThroughSeq: 0 }, ifMatch)).status).toBe(200);
  }
  return { ...ctx, t };
}

const versions = (json: { revisions: { version: number }[] }) => json.revisions.map((r) => r.version);
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

describe("revisions in pages", () => {
  for (const path of ["/api/states/s/sections/plan/revisions", "/api/states/s/summary/revisions"]) {
    it(`pages ${path} with before and limit`, async () => {
      const { call, t } = await withVersions(REVISION_LIMIT.default + 5);
      const first = await (await call(t, "GET", path)).json();
      expect(versions(first)).toEqual(range(25, 6));
      expect(first.nextBefore).toBe(6);

      const rest = await (await call(t, "GET", `${path}?before=${first.nextBefore}`)).json();
      expect(versions(rest)).toEqual(range(5, 1));
      expect(rest.nextBefore).toBeNull();

      const small = await (await call(t, "GET", `${path}?before=10&limit=3`)).json();
      expect(versions(small)).toEqual([9, 8, 7]);
      expect(small.nextBefore).toBe(7);

      // A page that ends exactly at the oldest version has no next page.
      const exact = await (await call(t, "GET", `${path}?before=4&limit=3`)).json();
      expect(versions(exact)).toEqual([3, 2, 1]);
      expect(exact.nextBefore).toBeNull();

      expect(versions(await (await call(t, "GET", `${path}?before=1`)).json())).toEqual([]);
      expect((await call(t, "GET", `${path}?before=0`)).status).toBe(400);
      expect((await call(t, "GET", `${path}?limit=0`)).status).toBe(400);
    });
  }

  it("clamps the limit to the maximum", async () => {
    const { call, t } = await withVersions(REVISION_LIMIT.max + 1);
    const json = await (await call(t, "GET", `/api/states/s/sections/plan/revisions?limit=${REVISION_LIMIT.max + 50}`)).json();
    expect(json.revisions).toHaveLength(REVISION_LIMIT.max);
    expect(json.nextBefore).toBe(2);
  });

  it("says in Markdown where the next page starts, and nothing on the last page", async () => {
    const { call, t } = await withVersions(4);
    const md = { Accept: "text/markdown" };
    const first = await (await call(t, "GET", "/api/states/s/summary/revisions?limit=2", undefined, md)).text();
    expect(first).toContain("# Journal summary: 2 versions, newest first");
    expect(first).toContain("Older versions before 3 are not shown. Continue with before=3.");
    const last = await (await call(t, "GET", "/api/states/s/sections/plan/revisions?before=3", undefined, md)).text();
    expect(last).toContain("# Section plan: 2 versions, newest first");
    expect(last).not.toContain("Older versions");
  });
});

describe("the history page", () => {
  it("shows ten versions a page, each diffed against the version before it", async () => {
    const ctx = await withVersions(12);
    await ctx.db.insert(passkeys).values({ id: "cred", name: "laptop", publicKey: "x" });
    const cookie = await ctx.ownerCookie();
    const get = async (path: string) => (await ctx.app.request(path, { headers: { Cookie: cookie } })).text();

    const first = await get("/s/s/sections/plan/history");
    expect(first.match(/<strong>v\d+<\/strong>/g)).toEqual(range(12, 3).map((v) => `<strong>v${v}</strong>`));
    // v3, the oldest on the page, is still diffed against v2, which is not shown.
    expect(first).toMatch(/class="del"[^>]*>[^<]*v2/);
    expect(first).toContain('href="/s/s/sections/plan/history?before=3"');
    expect(first).not.toContain("← Newest");

    const second = await get("/s/s/sections/plan/history?before=3");
    expect(second.match(/<strong>v\d+<\/strong>/g)).toEqual(["<strong>v2</strong>", "<strong>v1</strong>"]);
    expect(second).toContain('href="/s/s/sections/plan/history">← Newest');
    expect(second).not.toContain("Older →");

    // Exactly one page of versions left: no link to an older page.
    const tenLeft = await get("/s/s/sections/plan/history?before=11");
    expect(tenLeft.match(/<strong>v\d+<\/strong>/g)).toHaveLength(10);
    expect(tenLeft).not.toContain("Older →");

    // A cursor that is not a positive integer shows the newest page.
    expect((await get("/s/s/sections/plan/history?before=abc")).match(/<strong>v\d+<\/strong>/g)?.[0]).toBe("<strong>v12</strong>");
  });
});
