import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { images as imagesTable, journalEntries, passkeys, pushSubscriptions, states, webhooks } from "../src/db/schema";
import { memoryImageStore, uploadImage } from "../src/images";
import type { Deps } from "../src/env";
import { ASSET_VERSION, contentVersion, ICON } from "../src/routes/assets";
import { IMAGE_MAX_BYTES } from "../src/ops/spec";
import { INLINE_SCRIPT, INLINE_SCRIPT_SHA256 } from "../src/ui/layout";
import { SOURCE_ICON_SHA256 } from "../src/routes/icons";
import { base64urlEncode, ID_PATTERN, SECTION_NAME_PATTERN } from "../src/lib/util";
import { createToken, HUMAN_ACTOR, listTokens } from "../src/auth";
import { getQuestion } from "../src/questions";
import { getState, updateState } from "../src/store";
import { ORIGIN, setup } from "./helpers";

async function loggedIn(overrides: Partial<Deps> = {}) {
  const ctx = await setup(overrides);
  await ctx.db.insert(passkeys).values({ id: "cred", name: "laptop", publicKey: "x" });
  const cookie = await ctx.ownerCookie();
  const get = (path: string, extraCookie?: string) =>
    ctx.app.request(path, { headers: { Cookie: extraCookie ? `${cookie}; ${extraCookie}` : cookie } });
  const post = (path: string, fields: Record<string, string>, origin = ORIGIN) =>
    ctx.app.request(path, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  return { ...ctx, cookie, get, post };
}

describe("web UI", () => {
  it("sends visitors to setup, then login", async () => {
    const { app, db } = await setup();
    // A browser asks for HTML when it opens a page.
    const page = (path: string) => app.request(path, { headers: { Accept: "text/html" } });
    expect((await page("/")).headers.get("Location")).toBe("/login");
    expect((await app.request("/login")).headers.get("Location")).toBe("/setup");
    const setupPage = await (await app.request("/setup")).text();
    expect(setupPage).toContain("setup-token");

    await db.insert(passkeys).values({ id: "cred", name: "laptop", publicKey: "x" });
    expect((await app.request("/setup")).headers.get("Location")).toBe("/login");
    expect((await page("/s/x")).headers.get("Location")).toBe("/login?next=%2Fs%2Fx");
  });

  it("rejects the first passkey registration without the setup token", async () => {
    const { app } = await setup();
    const res = await app.request("/auth/register/options", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ setupToken: "wrong" }),
    });
    expect(res.status).toBe(403);
    const ok = await app.request("/auth/register/options", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ setupToken: "setup-secret" }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).rp.id).toBe("localhost");
  });

  it("creates a state and shows waiting states first", async () => {
    const { get, post } = await loggedIn();
    const created = await post("/states", { title: "First", goal: "Ship it" });
    expect(created.headers.get("Location")).toBe("/s/first");
    await post("/states", { title: "Second" });
    await post("/s/second/status", { status: "waiting", statusNote: "Need input" });

    const html = await (await get("/")).text();
    expect(html.indexOf("Second")).toBeLessThan(html.indexOf("First"));
    expect(html).toContain("Need input");

    const state = await (await get("/s/first")).text();
    expect(state).toContain("Ship it");
    expect(state).toContain("v1 · human");
  });

  it("escapes HTML written by agents", async () => {
    const { get, post, call, tokenFor } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const t = await tokenFor("agent");
    await call(t, "POST", "/api/states/x/journal", {
      body: '<script>alert(1)</script> [click](javascript:alert(2)) <img src=x onerror=alert(3)>',
    });
    const html = await (await get("/s/x")).text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<img src=x");

    // Browsers drop tabs and newlines inside a URL and control characters at its ends.
    for (const href of ["<java\tscript:alert(4)>", "<java\nscript:alert(5)>", "\x01javascript:alert(6)"]) {
      await call(t, "POST", "/api/states/x/journal", { body: `[bad](${href}) [ok](https://example.com/a?b=1)` });
      const page = await (await get("/s/x")).text();
      expect(page).not.toMatch(/href="[^"]*script:/i);
      expect(page).toContain('href="https://example.com/a?b=1"');
    }
  });

  it("only follows a same-site next after login", async () => {
    const { app } = await setup();
    const js = await (await app.request("/static/app.js")).text();
    expect(js).toContain("location.href = sameSitePath(");
    const source = /function sameSitePath[\s\S]*?\n}\n/.exec(js)![0];
    const sameSitePath = new Function(`${source}; return sameSitePath;`)() as (next: string | null, origin: string) => string;
    const origin = "https://dura.example";
    expect(sameSitePath(null, origin)).toBe("/");
    expect(sameSitePath("/s/x?section=goal#j3", origin)).toBe(`${origin}/s/x?section=goal#j3`);
    expect(sameSitePath("/settings", origin)).toBe(`${origin}/settings`);
    const outside = ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/\r/evil.example"];
    for (const bad of [...outside, "javascript:alert(1)", "https://evil.example", "https://dura.example@evil.example"]) {
      expect(sameSitePath(bad, origin)).toBe("/");
    }
    // Same origin, but the path normalizes to "//host", which location.href would read as another host.
    for (const tricky of ["/.//evil.example", "/./\\evil.example", "/a/..//evil.example", "/%2e//evil.example", `${origin}//evil.example`]) {
      expect(new URL(sameSitePath(tricky, origin), origin).origin).toBe(origin);
    }
  });

  it("stores LF for CRLF form submissions", async () => {
    const { db, post } = await loggedIn();
    await post("/states", { title: "X", id: "x", goal: "Ship it" });
    await post("/s/x/journal", { kind: "note", body: "a\r\nb" });
    await post("/s/x/status", { status: "waiting", statusNote: "q1\r\nq2" });
    const bodies = (await db.select().from(journalEntries).where(eq(journalEntries.stateId, "x"))).map((e) => e.body);
    expect(bodies).toContain("a\nb");
    expect(bodies.some((b) => b.includes("\r"))).toBe(false);
    const row = (await db.select().from(states).where(eq(states.id, "x")))[0];
    expect(row?.statusNote).toBe("q1\nq2");
  });

  it("pages the journal newest first", async () => {
    const { get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x", goal: "Ship it" });
    for (let i = 1; i <= 23; i++) await post("/s/x/journal", { kind: "note", body: `entry-${i}-end` });
    const entries = (html: string) => [...html.matchAll(/entry-(\d+)-end/g)].map((m) => Number(m[1]));
    const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

    const first = await (await get("/s/x?section=goal")).text();
    expect(entries(first)).toEqual(range(23, 14));
    expect(first).toContain("#23–#14 · 23 entries");
    expect(first).toContain('href="/s/x?section=goal&amp;jbefore=14#journal"');
    expect(first).not.toContain("← Newer");

    const second = await (await get("/s/x?jbefore=14")).text();
    expect(entries(second)).toEqual(range(13, 4));
    // Section tabs keep the page.
    expect(second).toContain('href="/s/x?section=goal&amp;jbefore=14"');
    expect(second).toContain('href="/s/x?jafter=13#journal"');

    const last = await (await get("/s/x?jbefore=4")).text();
    expect(entries(last)).toEqual(range(3, 1));
    expect(last).toContain('href="/s/x?jafter=3#journal"');
    expect(last).not.toContain("Older →");

    // Newer from the last page: the 10 entries above it, with more still newer.
    const back = await (await get("/s/x?jafter=3")).text();
    expect(entries(back)).toEqual(range(13, 4));
    expect(back).toContain('href="/s/x?jafter=13#journal"');
    expect(back).toContain('href="/s/x?jbefore=4#journal"');
    // No more than a page above the cursor: the newest page, without a cursor in its links.
    const newest = await (await get("/s/x?section=goal&jafter=13")).text();
    expect(entries(newest)).toEqual(range(23, 14));
    expect(newest).not.toContain("← Newer");
    expect(newest).toContain('href="/s/x?section=goal"');

    // Entries appended while paging do not shift an older page.
    await post("/s/x/journal", { kind: "note", body: "entry-24-end" });
    expect(entries(await (await get("/s/x?jbefore=14")).text())).toEqual(range(13, 4));

    // A cursor that is not a positive integer, or whose page is empty, shows the newest page.
    for (const q of ["jbefore=abc", "jbefore=0", "jbefore=1", "jafter=-1", "jafter=99", "jpage=2"]) {
      expect(entries(await (await get(`/s/x?${q}`)).text()), q).toEqual(range(24, 15));
    }
    // A cursor above the newest entry shows the newest page, and its links do not keep the cursor.
    const above = await (await get("/s/x?section=goal&jbefore=99")).text();
    expect(entries(above)).toEqual(range(24, 15));
    expect(above).not.toContain("jbefore=99");
    expect(above).not.toContain("← Newer");

    const added = await post("/s/x/journal", { kind: "note", body: "entry-25-end" });
    expect(added.headers.get("Location")).toBe("/s/x#j25");
    expect(await (await get("/s/x")).text()).toContain('id="j25"');
  });

  it("puts the menu in a side nav that can stay collapsed", async () => {
    const { app, get } = await loggedIn();
    const home = await (await get("/")).text();
    expect(home).toContain('<nav id="sidenav" class="side" aria-label="Main"><a href="/" aria-current="page">States</a>');
    expect(home).toContain('<a href="/settings">Settings</a>');
    expect(home).toContain('action="/logout"');
    expect(home).toContain('aria-controls="sidenav"');
    expect(home).not.toContain("nav-collapsed");
    expect(await (await get("/", "dura_nav=open")).text()).not.toContain("nav-collapsed");

    const settings = await (await get("/settings")).text();
    expect(settings).toContain('<a href="/">States</a>');
    expect(settings).toContain('<a href="/settings" aria-current="page">Settings</a>');

    const collapsed = await (await get("/", "dura_nav=collapsed")).text();
    expect(collapsed).toContain('<body class="nav-collapsed">');

    const login = await (await app.request("/login", { headers: { Cookie: "dura_nav=collapsed" } })).text();
    expect(login).not.toContain("sidenav");
    expect(login).not.toContain("nav-collapsed");

    const js = await (await app.request("/static/app.js")).text();
    expect(js).toContain('document.querySelector("[data-nav-toggle]")');
    // app.js marks the menu as working only once its handlers are attached.
    expect(js.indexOf("window.duraNavReady = true")).toBeGreaterThan(js.indexOf('addEventListener("keydown"'));
    // On a narrow screen the toggle stays above the overlay and the page does not scroll under it,
    // so Shift+Tab never focuses a hidden control.
    const css = await (await app.request("/static/app.css")).text();
    expect(css).toContain("html.js header.top .nav-toggle { position: relative; z-index: 30; }");
    expect(css).toContain("html.js body.nav-open { overflow: hidden; }");
  });

  it("falls back to the menu without JS when app.js has not set it up by the load event", () => {
    // Runs the inline script against a stand-in for the page; returns whether <html> keeps the "js" class after load.
    const afterLoad = (appJsReady: boolean) => {
      const classes = new Set<string>();
      const document = { documentElement: { classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } } };
      let onLoad = () => {};
      const addEventListener = (type: string, fn: () => void) => {
        if (type === "load") onLoad = fn;
      };
      const window: { duraNavReady?: boolean } = {};
      new Function("document", "addEventListener", "window", INLINE_SCRIPT)(document, addEventListener, window);
      expect(classes.has("js")).toBe(true); // before the first paint
      if (appJsReady) window.duraNavReady = true; // what app.js does
      onLoad();
      return classes.has("js");
    };
    expect(afterLoad(true)).toBe(true);
    expect(afterLoad(false)).toBe(false);
  });

  it("versions the CSS and JS URLs so a cached copy is not paired with newer HTML", async () => {
    const { app, get } = await loggedIn();
    const home = await (await get("/")).text();
    const css = /href="(\/static\/app\.css\?v=\w+)"/.exec(home)?.[1];
    const js = /src="(\/static\/app\.js\?v=\w+)"/.exec(home)?.[1];
    expect(css).toBeDefined();
    expect(js).toBeDefined();
    expect(css).toBe(`/static/app.css?v=${ASSET_VERSION}`);
    expect(js).toBe(`/static/app.js?v=${ASSET_VERSION}`);
    const cssBody = await (await app.request(css!)).text();
    const jsBody = await (await app.request(js!)).text();
    expect(cssBody).toContain(".nav-toggle");
    expect(jsBody).toContain("[data-nav-toggle]");
    expect(ASSET_VERSION).toBe(contentVersion(cssBody, jsBody));
    // A change to either file gives a new version.
    expect(contentVersion(cssBody + " ", jsBody)).not.toBe(ASSET_VERSION);
    expect(contentVersion(cssBody, jsBody + " ")).not.toBe(ASSET_VERSION);
    expect(contentVersion("ab", "c")).not.toBe(contentVersion("a", "bc"));
    expect(contentVersion("😀")).not.toBe(contentVersion("😁"));
  });

  it("sends a Content-Security-Policy that the pages keep to", async () => {
    const { app, get, post, call } = await loggedIn();
    const fresh = await setup();
    const setupPage = await fresh.app.request("/setup");
    const csp = setupPage.headers.get("Content-Security-Policy") ?? "";
    for (const directive of [
      "default-src 'self'",
      `script-src 'self' 'sha256-${INLINE_SCRIPT_SHA256}'`,
      "style-src 'self'",
      "img-src *",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp.split("; ")).toContain(directive);
    }
    expect(csp).not.toContain("unsafe-inline");
    expect(setupPage.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(setupPage.headers.get("X-Frame-Options")).toBe("DENY");
    expect(setupPage.headers.get("Strict-Transport-Security")).toBe("max-age=15552000");
    expect(setupPage.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
    // no-referrer would make browsers send "Origin: null" on form posts, which the CSRF checks reject.
    expect(setupPage.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(createHash("sha256").update(INLINE_SCRIPT).digest("base64")).toBe(INLINE_SCRIPT_SHA256);

    const setupHtml = await setupPage.text();
    // Without an inline onsubmit to stop it, Enter in a field would submit a form, so the setup fields are not in one.
    expect(setupHtml).toContain('id="setup-token"');
    expect(setupHtml).not.toContain("<form");

    await fresh.db.insert(passkeys).values({ id: "cred", name: "laptop", publicKey: "x" });
    const pages = [setupHtml, await (await fresh.app.request("/login")).text()];
    expect(pages.at(-1)).toContain('data-action="login"');

    // Text that only looks like an attribute must not trip the checks below.
    await post("/states", { title: "X", id: "x", goal: '<div style="color:red" onclick="x">' });
    await post("/s/x/journal", { kind: "note", body: "hello" });
    await post("/settings/webhooks", { name: "phone", kind: "json", url: "https://hooks.example/x" });
    for (const path of ["/", "/s/x", "/s/x/new-section", "/s/x/sections/goal/edit", "/s/x/sections/goal/history", "/settings"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      pages.push(await res.text());
    }
    expect(pages.at(-1)).toContain("hooks.example");
    await post("/s/x/sections/plan", { content: "a", version: "0" });
    const conflict = await post("/s/x/sections/plan", { content: "b", version: "0" });
    expect(conflict.status).toBe(409);
    pages.push(await conflict.text());
    for (const html of pages) {
      // Inline style attributes and event handlers in tags would be blocked by the policy.
      expect(html).not.toMatch(/<[a-z][^>]*\s(style|on[a-z]+)=/i);
      const inline = [...html.matchAll(/<script\b(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
      expect(inline).toEqual([INLINE_SCRIPT]);
    }
    expect(pages.join("")).toContain("&#60;div style=");

    const preview = await app.request("/preview", {
      method: "POST",
      headers: { Cookie: "dura_session=test-session", Origin: ORIGIN, "Content-Type": "text/plain" },
      body: "|a|b|\n|:-:|-:|\n|1|2|\n\n![i](https://example.com/i.png)",
    });
    expect(preview.status).toBe(200);
    expect(await preview.text()).not.toMatch(/<[a-z][^>]*\s(style|on[a-z]+)=/i);

    // API responses, errors, static files and 404s carry the headers too.
    expect((await call(null, "GET", "/api/states")).headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await app.request("/static/app.css")).headers.get("Content-Security-Policy")).toBe(csp);
    const missing = await get("/no-such-page");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Security-Policy")).toBe(csp);
  });

  it("shows a diff instead of overwriting on conflict", async () => {
    const { get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    expect((await post("/s/x/sections/plan", { content: "line one\nline two", version: "0" })).status).toBe(302);
    await post("/s/x/sections/plan", { content: "line one\nline 2 by agent", version: "1" });

    const res = await post("/s/x/sections/plan", { content: "line one\nmy edit", version: "1" });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("Someone else saved version 2");
    expect(html).toContain('name="version" value="2"');
    expect(html).toContain("my edit");

    const history = await (await get("/s/x/sections/plan/history")).text();
    expect(history).toContain("v2");
    expect(history).toContain('class="del"');
  });

  it("issues tokens that work against the API", async () => {
    const { post, call } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const html = await (await post("/settings/tokens", { name: "codex", scope: "write", stateIds: "x" })).text();
    const secret = /dura_[A-Za-z0-9_-]+/.exec(html)![0];
    const res = await call(secret, "POST", "/api/states/x/journal", { kind: "report", body: "done" });
    expect((await res.json()).entry.actor).toBe("codex");
  });

  it("refuses to issue a token limited to a state that does not exist", async () => {
    const { db, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const res = await post("/settings/tokens", { name: "codex", scope: "write", stateIds: "x, y-typo" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("No token was issued. No such state: y-typo.");
    expect(html).not.toMatch(/dura_[A-Za-z0-9_-]{20,}/);
    expect(await listTokens(db)).toHaveLength(0);
  });

  // On D1 an `IN (...)` with one bind per ID failed past 100 binds. These tests run on SQLite, whose limit is far
  // higher, so this checks the answer for a long limit, not the number of binds.
  it("reports every missing state in a long state limit", async () => {
    const { db, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const ids = ["x", ...Array.from({ length: 150 }, (_, i) => `missing-${i}`)];
    const res = await post("/settings/tokens", { name: "codex", scope: "write", stateIds: ids.join(",") });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("No such state: missing-0, missing-1,");
    expect(await listTokens(db)).toHaveLength(0);
  });

  it("stores a token's state limit without duplicates", async () => {
    const { db, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    await post("/settings/tokens", { name: "codex", scope: "read", stateIds: "x, x ,x" });
    const [token] = await listTokens(db);
    expect(token!.stateIds).toEqual(["x"]);
  });

  it("rejects a token state limit that is not a state ID, even for a state not created yet", async () => {
    const { db } = await loggedIn();
    await expect(createToken(db, { name: "t", scope: "read", stateIds: ["ok", "Bad ID"] })).rejects.toThrow(
      'Not a valid state ID: "Bad ID".',
    );
    expect((await createToken(db, { name: "t", scope: "read", stateIds: [" later "] })).token.stateIds).toEqual(["later"]);
  });

  it("shows an invalid token name as an error on the page", async () => {
    const { db, post } = await loggedIn();
    const res = await post("/settings/tokens", { name: "  ", scope: "write", stateIds: "" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("No token was issued. Token name is required.");
    expect(await listTokens(db)).toHaveLength(0);
  });

  it("sends a test push to one device", async () => {
    const requests: Request[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      requests.push(req);
      return new Response(null, { status: req.url.includes("gone") ? 410 : 201 });
    }) as typeof fetch;
    const { db, post, get } = await loggedIn({ fetch: fakeFetch });
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const keys = {
      p256dh: base64urlEncode((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
      auth: base64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
    };
    await db.insert(pushSubscriptions).values([
      { endpoint: "https://push.example.com/live", ...keys },
      { endpoint: "https://push.example.com/gone", ...keys },
    ]);
    expect(await (await get("/settings")).text()).toContain('action="/settings/push/test"');

    const ok = await (await post("/settings/push/test", { endpoint: "https://push.example.com/live" })).text();
    expect(ok).toContain("Sent a test to push.example.com.");
    expect(requests.map((r) => r.url)).toEqual(["https://push.example.com/live"]);
    expect(requests[0]!.headers.get("Content-Encoding")).toBe("aes128gcm");

    const gone = await post("/settings/push/test", { endpoint: "https://push.example.com/gone" });
    expect(gone.status).toBe(400);
    expect(await gone.text()).toContain("subscription has expired, so it was removed");
    const subs = await db.select().from(pushSubscriptions);
    expect(subs.map((s) => s.endpoint)).toEqual(["https://push.example.com/live"]);

    expect((await post("/settings/push/test", { endpoint: "https://push.example.com/unknown" })).headers.get("Location")).toBe("/settings");
  });

  it("reports a failed test push without logging it twice", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fakeFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("down")) throw new TypeError("fetch failed");
        return new Response(null, { status: 500 });
      }) as typeof fetch;
      const { db, post } = await loggedIn({ fetch: fakeFetch });
      const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
      const keys = {
        p256dh: base64urlEncode((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
        auth: base64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
      };
      await db.insert(pushSubscriptions).values([
        { endpoint: "https://push.example.com/error", ...keys },
        { endpoint: "https://down.example.com/x", ...keys },
        { endpoint: "https://push.example.com/bad-key", p256dh: "not-a-key", auth: keys.auth },
      ]);

      const error = await (await post("/settings/push/test", { endpoint: "https://push.example.com/error" })).text();
      expect(error).toContain("push.example.com responded with HTTP 500.");

      const down = await (await post("/settings/push/test", { endpoint: "https://down.example.com/x" })).text();
      expect(down).toContain("Could not reach down.example.com: fetch failed");

      // A key that cannot be used fails before anything is sent, so it is not reported as unreachable.
      const bad = await (await post("/settings/push/test", { endpoint: "https://push.example.com/bad-key" })).text();
      expect(bad).toContain("Could not send a test to push.example.com:");
      expect(bad).not.toContain("Could not reach");

      // The page shows the failures; nothing is logged on top of it.
      expect(warn).not.toHaveBeenCalled();
      // A failed test does not remove the subscription.
      expect(await db.select().from(pushSubscriptions)).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  it("sends a test to one webhook", async () => {
    const requests: Request[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      requests.push(req);
      if (req.url.includes("down")) throw new TypeError("fetch failed");
      return new Response(null, { status: req.url.includes("broken") ? 502 : 200 });
    }) as typeof fetch;
    const { db, post } = await loggedIn({ fetch: fakeFetch });
    await db.insert(webhooks).values([
      { id: "ok", name: "phone", kind: "json", url: "https://hooks.example/ok" },
      { id: "broken", name: "team", kind: "slack", url: "https://hooks.example/broken" },
      { id: "down", name: "pager", kind: "ntfy", url: "https://down.example/x" },
    ]);

    const ok = await (await post("/settings/webhooks/ok/test", {})).text();
    expect(ok).toContain("Sent a test to &quot;phone&quot;.");
    const body = (await requests[0]!.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ event: "test", url: `${ORIGIN}/settings`, actor: "human" });
    expect(body).not.toHaveProperty("test");

    const broken = await (await post("/settings/webhooks/broken/test", {})).text();
    expect(broken).toContain("&quot;team&quot; responded with HTTP 502.");

    const down = await (await post("/settings/webhooks/down/test", {})).text();
    expect(down).toContain("Could not reach &quot;pager&quot;: fetch failed");

    expect((await post("/settings/webhooks/unknown/test", {})).headers.get("Location")).toBe("/settings");
  });

  it("routes the new-section form to the editor", async () => {
    const { get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    expect((await get("/s/x/sections/_/edit?name=findings")).headers.get("Location")).toBe("/s/x/sections/findings/edit");
    const html = await (await get("/s/x/sections/findings/edit")).text();
    expect(html).toContain('name="version" value="0"');
    expect((await get("/s/x/sections/Bad%20Name/edit")).status).toBe(400);
  });

  it("uses form patterns that browsers can compile and that match the server's checks", async () => {
    const { get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const unescape = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const patterns: Record<string, string> = {};
    for (const [path, field] of [["/", "id"], ["/s/x/new-section", "name"]] as const) {
      const html = await (await get(path)).text();
      const input = new RegExp(`<input[^>]*\\bid="${field}"[^>]*>`).exec(html)![0];
      patterns[field] = unescape(/\bpattern="([^"]*)"/.exec(input)![1]!);
    }
    // Browsers compile `pattern` as ^(?:...)$ with the v flag; a syntax error turns validation off.
    const browser = (p: string) => new RegExp(`^(?:${p})$`, "v");
    const id = browser(patterns.id!);
    const name = browser(patterns.name!);
    for (const value of ["a", "a-b_c", "0-", "a".repeat(64), "", "-a", "A", "a.b", "a b", "a".repeat(65)]) {
      expect(id.test(value), `id ${JSON.stringify(value)}`).toBe(ID_PATTERN.test(value));
    }
    for (const value of ["a", "a.b-c_d", "0-", "a".repeat(64), "", ".a", "-a", "A", "a b", "a".repeat(65)]) {
      expect(name.test(value), `name ${JSON.stringify(value)}`).toBe(SECTION_NAME_PATTERN.test(value));
    }
  });

  it("shows form errors as a page, not JSON", async () => {
    const { app, cookie, post } = await loggedIn();
    const browserPost = (path: string, fields: Record<string, string>, referer?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          "Content-Type": "application/x-www-form-urlencoded",
          ...(referer ? { Referer: referer } : {}),
        },
        body: new URLSearchParams(fields).toString(),
      });
    await post("/states", { title: "First" });

    // 409 already_exists: an HTML page with the message and a link back to the form's page.
    const dup = await browserPost("/states", { title: "Again", id: "first" }, `${ORIGIN}/?x=1`);
    expect(dup.status).toBe(409);
    expect(dup.headers.get("Content-Type")).toContain("text/html");
    const html = await dup.text();
    expect(html).toContain("State &quot;first&quot; already exists.");
    expect(html).toContain("already_exists");
    expect(html).toContain('href="/?x=1" data-action="back"');
    expect(html).toContain('id="sidenav"');

    // 400 from a form, with the message HTML-escaped and a back link only to this origin.
    const bad = await browserPost("/s/first/status", { status: "<b>nope</b>" }, "https://evil.example/");
    expect(bad.status).toBe(400);
    const badHtml = await bad.text();
    expect(badHtml).not.toContain("<b>nope</b>");
    expect(badHtml).toContain('href="/" data-action="back"');

    // 404 pages too.
    const missing = await app.request("/s/nope", { headers: { Cookie: cookie, Accept: "text/html" } });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("<h1>Not found</h1>");

    // fetch() from app.js does not ask for HTML and keeps the JSON; so does the API.
    const json = await post("/states", { title: "Again", id: "first" });
    expect(json.status).toBe(409);
    expect((await json.json()).error.code).toBe("already_exists");
    const api = await app.request("/api/states/nope", { headers: { Cookie: cookie, Accept: "text/html" } });
    expect(api.status).toBe(404);
    expect((await api.json()).error.code).toBe("not_found");
  });

  it("keeps JSON on /auth and /mcp, and sends a logged-out browser to log in", async () => {
    const { app } = await setup();
    const html = { Accept: "text/html", "Content-Type": "application/json", Origin: ORIGIN };
    const auth = await app.request("/auth/register/options", { method: "POST", headers: html, body: JSON.stringify({ setupToken: "wrong" }) });
    expect(auth.status).toBe(403);
    expect((await auth.json()).error.code).toBe("forbidden");
    const mcp = await app.request("/mcp", { headers: { Accept: "text/html" } });
    expect(mcp.status).toBe(405);
    expect((await mcp.json()).error.code).toBe("method_not_allowed");

    const post = await app.request("/states", {
      method: "POST",
      headers: { Accept: "text/html", Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: "title=X",
    });
    expect(post.status).toBe(302);
    expect(post.headers.get("Location")).toBe("/login");

    // fetch() from app.js (Preview, passkeys, push) would follow a redirect and take the login page for its answer.
    for (const [method, path, type, body] of [
      ["POST", "/preview", "text/plain", "# a"],
      ["POST", "/push/subscribe", "application/json", "{}"],
      ["GET", "/push/key", undefined, undefined],
    ] as const) {
      const headers: Record<string, string> = { Accept: "*/*", Origin: ORIGIN, ...(type && { "Content-Type": type }) };
      const res = await app.request(path, { method, headers, body });
      expect(res.status, path).toBe(401);
      expect((await res.json()).error, path).toEqual({ code: "unauthorized", message: "Please log in again." });
    }
  });

  it("lets the human reply to the open question from the state page", async () => {
    const { db, get, post, app, cookie } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const items = [
      { text: "Which name?", options: [{ label: "dura" }, { label: "agent-<b>state</b>", description: "longer" }] },
      { text: "When?", options: [{ label: "Now" }] },
    ];
    const { question } = await updateState(db, "x", { status: "waiting", statusNote: "Two things.", questions: items }, "agent");
    const html = await (await get("/s/x")).text();
    const action = `/s/x/questions/${question!.id}/answer`;
    expect(html).toContain(`action="${action}"`);
    expect(html).toContain("1. Which name?");
    expect(html).toContain("agent-&lt;b&gt;state&lt;/b&gt;");
    expect(html).toMatch(/<input type="radio" name="a0" value="1" required=""/);
    // "Other" is always offered, with its own text that can take images.
    expect(html).toMatch(/<input type="radio" name="a1" value="other" required="" data-other="o1"/);
    expect(html).toMatch(/<textarea name="o1" id="o1"[^>]* data-images="x"/);

    // Every question must be answered; the error is a page and nothing is recorded.
    const browserPost = (fields: Record<string, string>) =>
      app.request(action, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    const missing = await browserPost({ a0: "1", o1: "  " });
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("Answer every question: pick a choice or write your own answer to question 2.");
    const blankOther = await browserPost({ a0: "1", a1: "other", o1: "" });
    expect(await blankOther.text()).toContain("Write your own answer to question 2");
    expect((await getState(db, "x")).status).toBe("waiting");

    // Without JS, an answer written without picking "Other" counts as one; CRLF is stored as LF.
    const res = await post(action, { a0: "1", o0: "ignored", o1: "Next week,\r\nafter the review." });
    expect(res.status).toBe(302);
    const state = await getState(db, "x");
    expect(state.status).toBe("active");
    expect(state.statusNote).toBeNull();
    const answered = await getQuestion(db, "x", question!.id);
    expect(answered.answers).toEqual([{ choice: 1, label: "agent-<b>state</b>" }, { other: "Next week,\nafter the review." }]);
    expect(answered.answeredBy).toBe(HUMAN_ACTOR);
    expect(res.headers.get("Location")).toBe(`/s/x#j${answered.answerSeq}`);
    const after = await (await get("/s/x")).text();
    expect(after).not.toContain(action);

    // A second reply to the same question shows the first instead of an error, and records nothing.
    const again = await post(action, { a0: "0", a1: "0" });
    expect(again.headers.get("Location")).toBe(`/s/x#j${answered.answerSeq}`);
    expect((await getQuestion(db, "x", question!.id)).answers).toEqual(answered.answers);

    // Two replies in flight at once: one is recorded, and both show it.
    const { question: next } = await updateState(db, "x", { status: "waiting", statusNote: "Again.", questions: items }, "agent");
    const nextAction = `/s/x/questions/${next!.id}/answer`;
    const both = await Promise.all([post(nextAction, { a0: "0", a1: "0" }), post(nextAction, { a0: "1", a1: "0" })]);
    const nextSeq = (await getQuestion(db, "x", next!.id)).answerSeq;
    expect(both.map((r) => r.headers.get("Location"))).toEqual([`/s/x#j${nextSeq}`, `/s/x#j${nextSeq}`]);
  });

  it("asks for the human's own words when the status note is the question", async () => {
    const { db, get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    await post("/s/x/status", { status: "waiting", statusNote: "Keep the logs?" });
    const state = await getState(db, "x");
    const html = await (await get("/s/x")).text();
    expect(html).toContain(`action="/s/x/questions/${state.questionId}/answer"`);
    expect(html).toContain('<input type="hidden" name="a0" value="other"/>');
    expect(html).toMatch(/<textarea name="o0"[^>]* required/);
    expect(html).not.toContain('type="radio"');
    await post(`/s/x/questions/${state.questionId}/answer`, { a0: "other", o0: "Yes, for a year." });
    const answered = await getQuestion(db, "x", state.questionId!);
    expect(answered.answers).toEqual([{ other: "Yes, for a year." }]);
  });

  it("picks Other in app.js once the human types their own answer or adds an image", async () => {
    const { app } = await loggedIn();
    const js = await (await app.request("/static/app.js")).text();
    const block = js.slice(js.indexOf("// Reply form:"), js.indexOf("// Side menu:"));
    // Stand-ins for one question's radios ("Now", "Other") and the text of "Other".
    type Listener = () => void;
    const on = (el: { listeners: Record<string, Listener[]> }, type: string) => el.listeners[type]?.forEach((fn) => fn());
    const make = (name: string, other?: string) => ({
      name,
      checked: false,
      dataset: other ? { other } : {},
      listeners: {} as Record<string, Listener[]>,
      addEventListener(type: string, fn: Listener) {
        (this.listeners[type] ??= []).push(fn);
      },
    });
    const now = make("a0");
    const other = make("a0", "o0");
    const area = { ...make("o0"), value: "", required: false };
    const document = {
      querySelectorAll: (sel: string) => (sel.includes("data-other") ? [other] : sel.includes('name="a0"') ? [now, other] : []),
      getElementById: (id: string) => (id === "o0" ? area : null),
    };
    new Function("document", block)(document);
    expect(area.required).toBe(false);
    // Blank text picks nothing; text picks "Other" and makes its answer required.
    area.value = "  ";
    on(area, "input");
    expect(other.checked).toBe(false);
    area.value = "Next week";
    on(area, "input");
    expect([other.checked, area.required]).toEqual([true, true]);
    // Picking a choice instead drops the requirement.
    other.checked = false;
    now.checked = true;
    on(now, "change");
    expect(area.required).toBe(false);
    // Adding an image fires input too (setRangeText does not), so it picks "Other" the same way.
    const addImages = js.slice(js.indexOf("async function addImages"), js.indexOf("const hasFiles"));
    expect(addImages).toMatch(/setRangeText\(marks\.join[^\n]*\n.*\n\s*area\.dispatchEvent\(new Event\("input", \{ bubbles: true \}\)\);/);
  });


  // The tests have no DOM, so this checks the markup and runs the upload code with stand-ins. The event handlers (the
  // button, pasting with and without text, dropping), the blocked submit mid-upload and no button without JS were
  // checked by hand in Chromium.
  it("lets the status note, journal and section textareas take images", async () => {
    const { app, get, post } = await loggedIn();
    await post("/states", { title: "X", id: "x" });
    const state = await (await get("/s/x")).text();
    expect(state).toMatch(/<textarea name="statusNote"[^>]* data-images="x"/);
    expect(state).toMatch(/<textarea name="body"[^>]* data-images="x"/);
    expect(await (await get("/s/x/sections/goal/edit")).text()).toMatch(/<textarea id="content"[^>]* data-images="x"/);
    // A new state has no id to upload to yet.
    expect(await (await get("/")).text()).not.toContain("data-images");

    const js = await (await app.request("/static/app.js")).text();
    expect(js).toContain(`const IMAGE_MAX_BYTES = ${IMAGE_MAX_BYTES};`);
    expect(js).toContain('"/api/states/" + encodeURIComponent(stateId) + "/images?alt="');
    // The button exists only once app.js runs.
    expect(js).toContain('for (const area of document.querySelectorAll("textarea[data-images]"))');

    // The image code up to the event handlers, run with stand-ins for fetch and the page.
    const uploads: { url: string; ok: boolean }[] = [];
    const fetchStub = async (url: string) => {
      const ok = !url.includes("alt=bad");
      uploads.push({ url, ok });
      return ok
        ? Response.json({ image: { markdown: `![${new URL(url, ORIGIN).searchParams.get("alt")}](/img)` } }, { status: 201 })
        : Response.json({ error: { message: "Only PNG, JPEG, WebP and GIF images are accepted (not SVG)." } }, { status: 415 });
    };
    const code = js.slice(js.indexOf("// Images:"), js.indexOf("const hasFiles"));
    const requestErrorSource = /async function requestError[\s\S]*?\n}\n/.exec(js)![0];
    const showErrorSource = /function showError[\s\S]*?\n}\n/.exec(js)![0];
    const images = new Function(
      "fetch",
      `${requestErrorSource}${showErrorSource}${code}; return { imageAlt, replacePlaceholder, removePlaceholder, addImages };`,
    )(fetchStub) as {
      imageAlt: (n: string) => string;
      replacePlaceholder: (area: object, mark: string, text: string) => boolean;
      removePlaceholder: (area: object, mark: string) => boolean;
      addImages: (area: object, files: object[], errEl: object) => Promise<void>;
    };
    const { imageAlt, replacePlaceholder, removePlaceholder, addImages } = images;
    expect(imageAlt("screen shot.png")).toBe("screen shot");
    expect(imageAlt("archive.tar.gz")).toBe("archive.tar");
    expect(imageAlt("")).toBe("");

    // A stand-in for a textarea with what the code uses.
    const area = (value: string, start: number, end = start) => ({
      value,
      selectionStart: start,
      selectionEnd: end,
      dataset: { images: "x" },
      form: { dataset: {} as Record<string, string> },
      focus() {},
      dispatchEvent() {},
      setRangeText(text: string, from: number, to: number, mode?: string) {
        this.value = this.value.slice(0, from) + text + this.value.slice(to);
        if (mode === "end") this.selectionStart = this.selectionEnd = from + text.length;
      },
      setSelectionRange(from: number, to: number) {
        this.selectionStart = from;
        this.selectionEnd = to;
      },
    });
    const mark = "![Uploading image 1…]()";
    // Caret right after the placeholder: it goes after the image, with nothing selected.
    const a = area(`ab${mark}`, 2 + mark.length);
    expect(replacePlaceholder(a, mark, "![x](/i)")).toBe(true);
    expect([a.value, a.selectionStart, a.selectionEnd]).toEqual(["ab![x](/i)", 10, 10]);
    // Text typed after it keeps the caret at its end; text before it is untouched.
    const b = area(`a${mark}cd`, 1 + mark.length + 2);
    replacePlaceholder(b, mark, "");
    expect([b.value, b.selectionStart]).toEqual(["acd", 3]);
    const c = area(`a${mark}cd`, 1);
    replacePlaceholder(c, mark, "IMG");
    expect([c.value, c.selectionStart]).toEqual(["aIMGcd", 1]);
    expect(replacePlaceholder(area("gone", 0), mark, "x")).toBe(false);
    // A failed image leaves no empty line between the others.
    const d = area(`A\n${mark}\nB`, 0);
    removePlaceholder(d, mark);
    expect(d.value).toBe("A\nB");

    // Three images, one refused: the others replace their placeholders, the refused one leaves nothing, the error is
    // shown and the form may be sent again.
    const e = area("note: ", 6);
    const errEl = { hidden: true, textContent: "" };
    const file = (name: string) => ({ name, size: 100, type: "image/png" });
    await addImages(e, [file("one.png"), file("bad.png"), file("three.png")], errEl);
    expect(e.value).toBe("note: ![one](/img)\n![three](/img)");
    expect(e.form.dataset.uploading).toBe("0");
    expect([errEl.hidden, errEl.textContent]).toEqual([false, "Only PNG, JPEG, WebP and GIF images are accepted (not SVG)."]);
    expect(uploads.map((u) => u.url)).toContain("/api/states/x/images?alt=one");
    // Too large: refused before uploading.
    const before = uploads.length;
    const f = area("", 0);
    await addImages(f, [{ name: "big.png", size: IMAGE_MAX_BYTES + 1, type: "image/png" }], errEl);
    expect([f.value, uploads.length, errEl.textContent]).toEqual(["", before, `big.png is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MB.`]);
    // The "wait" message from a blocked submit goes away once the uploads are done.
    const g = area("", 0);
    const waitEl = { hidden: false, textContent: "Wait for the images to finish uploading." };
    const pending = addImages(g, [file("late.png")], waitEl);
    waitEl.hidden = false; // the submit handler shows it while the upload runs
    await pending;
    expect(waitEl.hidden).toBe(true);
    // ...but not while another upload into the same form still runs.
    const g1 = area("", 0);
    g1.form.dataset.uploading = "1"; // another addImages, still uploading
    const waitEl2 = { hidden: false, textContent: "Wait for the images to finish uploading." };
    const early = addImages(g1, [file("early.png")], waitEl2);
    waitEl2.hidden = false; // the submit handler shows it while the uploads run
    await early;
    expect(waitEl2.hidden).toBe(false);
    // The placeholder edited away meanwhile: the image still goes in, after the selection rather than over it.
    const h = area("", 0);
    const lost = addImages(h, [file("kept.png")], errEl);
    h.value = "rewritten";
    h.selectionStart = 2;
    h.selectionEnd = 9;
    await lost;
    expect(h.value).toBe("rewritten![kept](/img)");
  });

  it("lists a state's images and lets the human delete one", async () => {
    const store = memoryImageStore();
    const { app, get, post, tokenFor, call } = await loggedIn({ images: store });
    const token = await tokenFor("agent");
    await call(token, "POST", "/api/states", { id: "x", title: "X" });
    expect(await (await get("/s/x")).text()).toContain('href="/s/x/images"');
    expect(await (await get("/s/x/images")).text()).toContain("No images yet.");

    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    const upload = async () =>
      (
        await (
          await app.request("/api/states/x/images", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
            body: png,
          })
        ).json()
      ).image as { id: string; url: string; markdown: string };
    const [first, second] = [await upload(), await upload()];
    const list = await (await get("/s/x/images")).text();
    expect(list).toContain(`<img src="${first.url}"`);
    expect(list).toContain(`<code class="secret">${first.markdown}</code>`);
    expect(list).toContain("10 B");
    // Newest first.
    expect(list.indexOf(second.id)).toBeLessThan(list.indexOf(first.id));

    const res = await post(`/s/x/images/${first.id}/delete`, {});
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/s/x/images?deleted=1");
    expect((await call(token, "GET", first.url)).status).toBe(404);
    expect(await store.get(`x/${first.id}`)).toBeNull();
    expect((await call(token, "GET", second.url)).status).toBe(200);
    const after = await (await get(res.headers.get("Location")!)).text();
    expect(after).toContain("Deleted the image.");
    expect(after).not.toContain(`<img src="${first.url}"`);
    // Deleting it again, or an image of a state that does not exist, shows the error page.
    expect((await post(`/s/x/images/${first.id}/delete`, {})).status).toBe(404);
    expect((await post(`/s/nope/images/${first.id}/delete`, {})).status).toBe(404);
    // Agents cannot delete images: there is no API for it, and the web UI needs the owner's session.
    expect((await call(token, "DELETE", second.url)).status).toBe(404);
    const asAgent = await app.request(`/s/x/images/${second.id}/delete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Origin: ORIGIN },
    });
    expect(asAgent.status).toBe(401);
    expect((await call(token, "GET", second.url)).status).toBe(200);
  });

  it("shows connected states on both pages and lets the human connect, edit and remove them", async () => {
    const { app, get, post, tokenFor, call } = await loggedIn();
    await post("/states", { title: "Phase 1", id: "p1" });
    await post("/states", { title: "Phase <2>", id: "p2" });
    await post("/states", { title: "Other", id: "other" });
    expect(await (await get("/s/p1")).text()).toContain('href="/s/p1/connections"');
    const empty = await (await get("/s/p1/connections")).text();
    expect(empty).toContain("No connections yet.");
    expect(empty).toContain('<option value="p2">Phase &lt;2&gt; (p2)</option>');
    expect(empty).not.toContain('<option value="p1">');

    // Choosing the state first puts both titles in the labels.
    const step2 = await (await get("/s/p1/connections?other=p2")).text();
    expect(step2).toContain("Seen from “Phase 1”, what is “Phase &lt;2&gt;”?");
    expect(step2).toContain("Seen from “Phase &lt;2&gt;”, what is “Phase 1”?");
    expect(step2).toContain('<input type="hidden" name="other" value="p2"');
    expect(await (await get("/s/p1/connections?other=p1")).text()).toContain("cannot be connected");

    const created = await post("/s/p1/connections", { other: "p2", description: "The next phase\r\nline 2", otherDescription: "The previous phase" });
    expect(created.headers.get("Location")).toBe("/s/p1/connections?done=created#connection-p2");
    const token = await tokenFor("agent");
    const fromP2 = (await (await call(token, "GET", "/api/states/p2/connections")).json()) as { connections: { description: string; createdBy: string }[] };
    expect(fromP2.connections[0]).toMatchObject({ description: "The previous phase", createdBy: "human" });

    // Each state's page links to the other, with what the other is to it.
    const p1 = await (await get("/s/p1")).text();
    expect(p1).toContain('<a href="/s/p2" class="title">Phase &lt;2&gt;</a>');
    expect(p1).toContain("The next phase\nline 2");
    expect(p1).not.toContain("The previous phase");
    const p2 = await (await get("/s/p2")).text();
    expect(p2).toContain('<a href="/s/p1" class="title">Phase 1</a>');
    expect(p2).toContain("The previous phase");
    // A connected state is no longer offered.
    const manage = await (await get("/s/p1/connections?done=created")).text();
    expect(manage).toContain("Connected the states.");
    expect(manage).not.toContain('<option value="p2">');
    expect((await post("/s/p1/connections", { other: "p2", description: "a", otherDescription: "b" })).status).toBe(409);
    expect((await post("/s/p1/connections", { other: "other", description: " ", otherDescription: "b" })).status).toBe(400);

    // The edit form on each side holds the descriptions as that side sees them.
    const manageP2 = await (await get("/s/p2/connections")).text();
    expect(manageP2).toMatch(/Seen from “Phase &lt;2&gt;”, what is “Phase 1”\?\s*<textarea name="description"[^>]*>The previous phase<\/textarea>/);
    expect(manageP2).toMatch(/Seen from “Phase 1”, what is “Phase &lt;2&gt;”\?\s*<textarea name="otherDescription"[^>]*>The next phase\nline 2<\/textarea>/);

    // Saving one changed description keeps the other as it is now, though an agent changed it after the page was shown.
    await call(token, "PATCH", "/api/states/p1/connections/p2", { description: "Changed by the agent" });
    await post("/s/p2/connections/p1", {
      description: "Edited by the human",
      descriptionWas: "The previous phase",
      otherDescription: "The next phase\nline 2",
      otherDescriptionWas: "The next phase\nline 2",
    });
    expect(await (await get("/s/p1")).text()).toContain("Changed by the agent");
    expect(await (await get("/s/p2")).text()).toContain("Edited by the human");
    const unchanged = await post("/s/p2/connections/p1", { description: "x", descriptionWas: "x", otherDescription: "y", otherDescriptionWas: "y" });
    expect(unchanged.headers.get("Location")).toBe("/s/p2/connections?done=saved#connection-p1");
    expect(await (await get("/s/p2")).text()).toContain("Edited by the human");

    // Edit both descriptions from p2's side.
    const saved = await post("/s/p2/connections/p1", { description: "Phase one", otherDescription: "Phase two" });
    expect(saved.headers.get("Location")).toBe("/s/p2/connections?done=saved#connection-p1");
    expect(await (await get("/s/p1")).text()).toContain("Phase two");
    expect(await (await get("/s/p2")).text()).toContain("Phase one");

    const removed = await post("/s/p2/connections/p1/delete", {});
    expect(removed.headers.get("Location")).toBe("/s/p2/connections?done=deleted");
    expect(await (await get("/s/p1")).text()).not.toContain("connection-list");
    expect((await post("/s/p2/connections/p1/delete", {})).status).toBe(404);
    expect((await post("/s/p2/connections/p1", { description: "a", otherDescription: "b" })).status).toBe(404);
    expect((await post("/s/p2/connections/p1", { description: "a", descriptionWas: "a", otherDescription: "b", otherDescriptionWas: "b" })).status).toBe(404);
    expect((await get("/s/nope/connections")).status).toBe(404);

    // Agents cannot use these forms: they need the owner's session.
    const asAgent = await app.request("/s/p1/connections", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ other: "p2", description: "a", otherDescription: "b" }).toString(),
    });
    expect(asAgent.status).toBe(401);
  });

  it("connects a new state to an existing one from the new-state form", async () => {
    const { get, post, tokenFor, call } = await loggedIn();
    // With no state yet there is nothing to connect to.
    expect(await (await get("/")).text()).not.toContain('name="connectTo"');
    await post("/states", { title: "Phase <1>", id: "p1" });

    const home = await (await get("/")).text();
    expect(home).toContain('<option value="">Do not connect</option>');
    expect(home).toContain('<option value="p1" data-title="Phase &lt;1&gt;">Phase &lt;1&gt; (p1)</option>');
    expect(home).toMatch(/<textarea name="description"[^>]*>The previous state<\/textarea>/);
    expect(home).toMatch(/<textarea name="otherDescription"[^>]*>The next state<\/textarea>/);
    // Swapping needs app.js, so without it the button stays hidden (on its row: the button's own display would show it).
    expect(home).toContain('<div data-connect-swap-row="true" hidden=""><button type="button" class="secondary" data-connect-swap="true">');
    expect(home).not.toContain("<details class=\"new-connection\" open");
    // The link from a state's connections page opens the form with that state chosen.
    const preset = await (await get("/?connect=p1")).text();
    expect(preset).toContain('<details class="new-connection" open="">');
    expect(preset).toContain('<option value="p1" selected="" data-title="Phase &lt;1&gt;">');
    expect(await (await get("/s/p1/connections")).text()).toContain('href="/?connect=p1#new"');

    // "Do not connect" ignores the descriptions.
    expect((await post("/states", { title: "Alone", connectTo: "", description: " ", otherDescription: "" })).headers.get("Location")).toBe("/s/alone");

    const created = await post("/states", { title: "Phase 2", id: "p2", connectTo: "p1", description: "The previous\r\nphase", otherDescription: "The next phase" });
    expect(created.headers.get("Location")).toBe("/s/p2");
    const token = await tokenFor("agent");
    const fromP1 = (await (await call(token, "GET", "/api/states/p1/connections")).json()) as { connections: { other: { id: string }; description: string; createdBy: string }[] };
    expect(fromP1.connections).toMatchObject([{ other: { id: "p2" }, description: "The next phase", createdBy: "human" }]);
    expect(await (await get("/s/p2")).text()).toContain("The previous\nphase");

    // A mistake in the connection is reported before any state is made.
    for (const fields of [
      { title: "Bad", id: "bad", connectTo: "nope", description: "a", otherDescription: "b" },
      { title: "Bad", id: "bad", connectTo: "p1", description: " ", otherDescription: "b" },
      { title: "Bad", id: "bad", connectTo: "p1", description: "a", otherDescription: "x".repeat(2001) },
    ]) {
      expect((await post("/states", fields)).status).toBeGreaterThanOrEqual(400);
      expect((await get("/s/bad")).status).toBe(404);
    }
    // Connecting after the state is made fails only in a race: see ui-new-state-connection.test.ts.
  });

  it("swaps the new-state form's descriptions and names both states in its labels in app.js", async () => {
    const { app, get, post } = await loggedIn();
    const js = await (await app.request("/static/app.js")).text();
    const block = js.slice(js.indexOf("// New-state form:"), js.indexOf("// Reply form:"));
    type Listener = () => void;
    const listeners: Record<string, Listener[]> = {};
    const on = (key: string) => listeners[key]?.forEach((fn) => fn());
    const listen = (key: string) => (type: string, fn: Listener) => (listeners[`${key}:${type}`] ??= []).push(fn);
    const labels = [{ dataset: { connectLabel: "new" }, textContent: "" }, { dataset: { connectLabel: "other" }, textContent: "" }];
    const title = { value: "", addEventListener: listen("title") };
    const swap = { addEventListener: listen("swap") };
    const swapRow = { hidden: true };
    const mine = { value: "The previous state", required: false, addEventListener: listen("mine") };
    const theirs = { value: "The next state", required: false, addEventListener: listen("theirs") };
    const details = { open: false };
    const options = { none: { value: "", dataset: {} }, p1: { value: "p1", dataset: { title: "Phase 1" } } };
    const form = {
      querySelector: (sel: string) => (sel.includes("title") ? title : sel.includes("swap-row") ? swapRow : sel.includes("swap") ? swap : null),
      querySelectorAll: (sel: string) => (sel.includes("label") ? labels : sel.includes("description") ? [mine, theirs] : []),
    };
    const select = { form, selectedOptions: [options.none], addEventListener: listen("select"), closest: () => details };
    // The stand-ins answer by the selector, so check that every selector the block uses matches the form's markup.
    await post("/states", { title: "Phase 1", id: "p1" });
    const html = await (await get("/")).text();
    const selectors = [...block.matchAll(/querySelector(?:All)?\("([^"]+)"\)/g)].map((m) => m[1] ?? "");
    expect(selectors.length).toBeGreaterThanOrEqual(6);
    for (const sel of selectors) {
      const attr = sel.match(/^\[([a-z-]+)\]$/)?.[1];
      if (attr) expect(html).toContain(`${attr}=`);
      else expect(sel).toBe("input[name=title]");
    }
    expect(html).toMatch(/<input [^>]*name="title"/);
    // The block takes the first two descriptions as this side's and the other side's.
    expect(html.match(/<textarea name="(?:description|otherDescription)"[^>]*data-connect-description=/g)).toHaveLength(2);
    new Function("document", block)({ querySelector: () => select });
    expect(swapRow.hidden).toBe(false);
    expect(labels.map((l) => l.textContent)).toEqual(["the new state", "the chosen state"]);
    expect([mine.required, theirs.required]).toEqual([false, false]);
    title.value = " Phase 2 ";
    on("title:input");
    select.selectedOptions = [options.p1];
    on("select:change");
    expect(labels.map((l) => l.textContent)).toEqual(["“Phase 2”", "“Phase 1”"]);
    // Choosing a state makes the descriptions required; "Do not connect" does not.
    expect([mine.required, theirs.required]).toEqual([true, true]);
    // A blank required description opens the section, so the browser can point at it.
    on("theirs:invalid");
    expect(details.open).toBe(true);
    on("swap:click");
    expect([mine.value, theirs.value]).toEqual(["The next state", "The previous state"]);
  });

  it("tells the human when a deleted image's bytes stay behind, and hides deleting without image storage", async () => {
    const store = memoryImageStore();
    const { db, get, post } = await loggedIn({ images: { ...store, delete: () => Promise.reject(new Error("R2 is down")) } });
    await post("/states", { title: "X", id: "x" });
    const image = await uploadImage(db, store, "x", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "agent");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post(`/s/x/images/${image.id}/delete`, {});
    expect(res.headers.get("Location")).toBe("/s/x/images?deleted=bytes-left");
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0]![0])).toContain(`x/${image.id}`);
    error.mockRestore();
    const page = await (await get(res.headers.get("Location")!)).text();
    expect(page).toContain("its stored bytes could not be removed");
    expect(page).not.toContain(image.id);
    // Anything else in ?deleted= says nothing.
    expect(await (await get("/s/x/images?deleted=someone-else")).text()).not.toContain("Deleted");

    const bare = await loggedIn({ images: undefined });
    await bare.post("/states", { title: "Y", id: "y" });
    await bare.db.insert(imagesTable).values({ stateId: "y", id: "old", contentType: "image/png", size: 1, createdBy: "agent" });
    const list = await (await bare.get("/s/y/images")).text();
    expect(list).toContain("This server has no image storage");
    expect(list).not.toContain("Delete this image");
    expect((await bare.post("/s/y/images/old/delete", {})).status).toBe(501);
  });

  it("shows the server's error in app.js instead of the response", async () => {
    const { app } = await setup();
    const js = await (await app.request("/static/app.js")).text();
    expect(js).toContain('if (!res.ok) throw await requestError(res);\n      const target');
    expect(js).toContain("if (!keyRes.ok) throw await requestError(keyRes);");
    const source = /async function requestError[\s\S]*?\n}\n/.exec(js)![0];
    const requestError = new Function(`${source}; return requestError;`)() as (res: Response) => Promise<Error>;
    const unauthorized = Response.json({ error: { code: "unauthorized", message: "Please log in again." } }, { status: 401 });
    expect((await requestError(unauthorized)).message).toBe("Please log in again.");
    expect((await requestError(new Response("<html>", { status: 502 }))).message).toBe("Request failed (502)");
  });

  it("shows a page for unknown URLs, rejected posts and server errors", async () => {
    const { app, cookie, db, post } = await loggedIn();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const unknown = await app.request("/no/such/page", { headers: { Cookie: cookie, Accept: "text/html" } });
      expect(unknown.status).toBe(404);
      expect(await unknown.text()).toContain("There is no page at this address.");
      expect(await (await app.request("/no/such/page", { headers: { Cookie: cookie } })).text()).toBe("404 Not Found");

      const crossSite = await app.request("/states", {
        method: "POST",
        headers: { Cookie: cookie, Accept: "text/html", Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
        body: "title=X",
      });
      expect(crossSite.status).toBe(403);
      expect(await crossSite.text()).toContain("<h1>Could not complete the request</h1>");

      await post("/states", { title: "First" });
      db.run(sql`DROP TABLE journal_entries`);
      const broken = await app.request("/s/first", { headers: { Cookie: cookie, Accept: "text/html" } });
      expect(broken.status).toBe(500);
      const brokenHtml = await broken.text();
      expect(brokenHtml).toContain("<h1>Something went wrong</h1>");
      expect(brokenHtml).not.toContain("journal_entries");
      const brokenJson = await app.request("/s/first", { headers: { Cookie: cookie } });
      expect(brokenJson.status).toBe(500);
      expect((await brokenJson.json()).error.code).toBe("internal");
    } finally {
      errSpy.mockRestore();
    }
  });

  // The tests have no DOM, so this checks the served code; the behavior was checked by hand in Chromium (typed text kept
  // after going back, Ctrl+click opens a new tab, a page opened directly follows the link).
  it("goes back in history from the error page, except on a modified click", async () => {
    const { app } = await setup();
    const js = await (await app.request("/static/app.js")).text();
    expect(js).toContain('el.dataset.action === "back" && (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey)');
    expect(js).toContain(
      'if (history.length > 1 && document.referrer && new URL(document.referrer).origin === location.origin) history.back();\n      else location.href = el.href;',
    );
  });

  it("blocks cross-site form posts", async () => {
    const { post } = await loggedIn();
    expect((await post("/states", { title: "X" }, "https://evil.example")).status).toBe(403);
  });

  it("serves PWA assets", async () => {
    const { app } = await setup();
    expect((await app.request("/sw.js")).status).toBe(200);
    const manifest = await (await app.request("/manifest.webmanifest")).json();
    expect(manifest.display).toBe("standalone");

    // Each PNG must exist and have the size it is declared with.
    const pngs: [string, number][] = [
      ...manifest.icons
        .filter((i: { type: string }) => i.type === "image/png")
        .map((i: { src: string; sizes: string }) => [i.src, Number(i.sizes.split("x")[0])]),
      ["/apple-touch-icon.png", 180],
      ["/badge-96.png", 96],
    ];
    expect(pngs.map(([path]) => path)).toContain("/icon-maskable-512.png");
    for (const [path, size] of pngs) {
      const res = await app.request(path);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      const view = new DataView(await res.arrayBuffer());
      expect(view.getUint32(0)).toBe(0x89504e47);
      expect([view.getUint32(16), view.getUint32(20)]).toEqual([size, size]);
    }

    // Fails when ICON changed without rerunning scripts/render-icons.ts.
    expect(createHash("sha256").update(ICON).digest("hex")).toBe(SOURCE_ICON_SHA256);

    const html = await (await app.request("/setup")).text();
    expect(html).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
    const sw = await (await app.request("/sw.js")).text();
    expect(sw).toContain('icon: "/icon-192.png"');
    expect(sw).toContain('badge: "/badge-96.png"');
  });
});
