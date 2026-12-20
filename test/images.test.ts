import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run, type Io } from "../cli/src/cli";
import { fileImageStore, imageDirFor, nodeImageStore } from "../src/image-files";
import { sql } from "drizzle-orm";
import { imageType, memoryImageStore } from "../src/images";
import { IMAGE_MAX_BYTES } from "../src/ops/spec";
import { setup } from "./helpers";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
const GIF = new TextEncoder().encode("GIF89a....");
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function images() {
  const ctx = await setup();
  const token = await ctx.tokenFor("agent");
  await ctx.call(token, "POST", "/api/states", { id: "s", title: "S" });
  await ctx.call(token, "POST", "/api/states", { id: "other", title: "Other" });
  const upload = (data: Uint8Array, opts: { token?: string | null; state?: string; query?: string; type?: string } = {}) => {
    const t = opts.token === undefined ? token : opts.token;
    return ctx.app.request(`/api/states/${opts.state ?? "s"}/images${opts.query ?? ""}`, {
      method: "POST",
      headers: { ...(t ? { Authorization: `Bearer ${t}` } : {}), "Content-Type": opts.type ?? "image/png" },
      body: data as BodyInit,
      ...(data instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
  };
  return { ...ctx, token, upload };
}

describe("image formats", () => {
  it("tells PNG, JPEG, GIF and WebP apart by their bytes, and nothing else", () => {
    expect(imageType(PNG)).toBe("image/png");
    expect(imageType(JPEG)).toBe("image/jpeg");
    expect(imageType(GIF)).toBe("image/gif");
    expect(imageType(WEBP)).toBe("image/webp");
    expect(imageType(SVG)).toBeUndefined();
    expect(imageType(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt "))).toBeUndefined();
    expect(imageType(new Uint8Array())).toBeUndefined();
  });
});

describe("images over REST", () => {
  it("uploads an image and serves its bytes with its type", async () => {
    const { upload, call, token } = await images();
    const res = await upload(PNG, { type: "application/octet-stream", query: "?alt=Before%20%5Bfix%5D" });
    expect(res.status).toBe(201);
    const { image } = await res.json();
    expect(image).toMatchObject({ stateId: "s", contentType: "image/png", size: PNG.byteLength, createdBy: "agent" });
    expect(image.url).toBe(`/api/states/s/images/${image.id}`);
    expect(image.markdown).toBe(`![Before fix](/api/states/s/images/${image.id})`);

    const got = await call(token, "GET", image.url);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Type")).toBe("image/png");
    expect(got.headers.get("Cache-Control")).toContain("private");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);
  });

  it("rejects what is not an accepted image", async () => {
    const { upload } = await images();
    const svg = await upload(SVG, { type: "image/svg+xml" });
    expect(svg.status).toBe(415);
    expect((await svg.json()).error.code).toBe("unsupported_image_type");

    const empty = await upload(new Uint8Array());
    expect(empty.status).toBe(400);

    const big = new Uint8Array(IMAGE_MAX_BYTES + 1);
    big.set(PNG);
    const tooLarge = await upload(big);
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json()).error.code).toBe("too_large");

    // A body sent without Content-Length is cut off while it is read, not after.
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(PNG);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk.slice());
      },
    });
    const streamed = await upload(endless as unknown as Uint8Array);
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(15);

    // A declared length over the limit is refused before reading.
    const declared = await images();
    const res = await declared.app.request("/api/states/s/images", {
      method: "POST",
      headers: { Authorization: `Bearer ${declared.token}`, "Content-Length": String(IMAGE_MAX_BYTES + 1) },
      body: PNG as BodyInit,
    });
    expect(res.status).toBe(413);

    const exactly = new Uint8Array(IMAGE_MAX_BYTES);
    exactly.set(PNG);
    expect((await upload(exactly)).status).toBe(201);
  });

  it("keeps images to their state and to what the token may do", async () => {
    const { upload, call, tokenFor, token } = await images();
    const { image } = await (await upload(PNG)).json();
    expect(image.id).toMatch(/^[A-Za-z0-9_-]+$/);

    // The id of an image of s does not reach it through another state.
    const elsewhere = await call(token, "GET", `/api/states/other/images/${image.id}`);
    expect(elsewhere.status).toBe(404);
    expect((await elsewhere.json()).error.code).toBe("image_not_found");
    expect((await call(token, "GET", "/api/states/s/images/nope")).status).toBe(404);
    expect((await (await call(token, "GET", "/api/states/missing/images/nope")).json()).error.code).toBe("not_found");
    expect((await upload(PNG, { state: "missing" })).status).toBe(404);

    const reader = await tokenFor("reader", "read");
    expect((await call(reader, "GET", image.url)).status).toBe(200);
    expect((await upload(PNG, { token: reader })).status).toBe(403);

    const otherOnly = await tokenFor("other-only", "write", ["other"]);
    expect((await call(otherOnly, "GET", image.url)).status).toBe(403);
    expect((await upload(PNG, { token: otherOnly })).status).toBe(403);
    expect((await upload(PNG, { token: null })).status).toBe(401);
  });

  it("removes the stored bytes when the row cannot be recorded", async () => {
    const store = memoryImageStore();
    const keys: string[] = [];
    const watched = { ...store, put: async (k: string, d: Uint8Array, t: string) => (keys.push(k), store.put(k, d, t)) };
    const ctx = await setup({ images: watched });
    const token = await ctx.tokenFor("agent");
    await ctx.call(token, "POST", "/api/states", { id: "s", title: "S" });
    // A trigger stands in for a failure of the insert (e.g. the state removed meanwhile).
    (ctx.db as unknown as { run(q: unknown): void }).run(
      sql.raw("CREATE TRIGGER fail_images BEFORE INSERT ON images BEGIN SELECT RAISE(ABORT, 'boom'); END"),
    );
    const res = await ctx.app.request("/api/states/s/images", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: PNG as BodyInit });
    expect(res.status).toBe(500);
    expect(keys).toHaveLength(1);
    expect(await store.get(keys[0]!)).toBeNull();
  });

  it("says so when the server has no image storage", async () => {
    const ctx = await setup({ images: undefined });
    const token = await ctx.tokenFor("agent");
    await ctx.call(token, "POST", "/api/states", { id: "s", title: "S" });
    const res = await ctx.app.request("/api/states/s/images", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: PNG as BodyInit });
    expect(res.status).toBe(501);
    expect((await res.json()).error.code).toBe("images_not_configured");
  });
});

describe("images in the CLI", () => {
  async function cli() {
    const ctx = await images();
    const written: Record<string, Uint8Array> = {};
    const exec = async (argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const io: Io = {
        env: { DURA_URL: "http://localhost", DURA_TOKEN: ctx.token, DURA_STATE: "s" },
        fetch: (url, init) => ctx.app.request(url, init) as unknown as Promise<Response>,
        readStdin: async () => "",
        readFile: async () => "",
        readBytes: async (path) => (path === "shot.png" ? PNG : SVG),
        writeBytes: async (path, data) => {
          written[path] = data;
        },
        stdout: (t) => (stdout += t),
        stderr: (t) => (stderr += t),
      };
      return { code: await run(argv, io), stdout, stderr };
    };
    return { ...ctx, exec, written };
  }

  it("puts an image and prints its Markdown, then gets it back", async () => {
    const { exec, written } = await cli();
    const put = await exec(["image", "put", "shot.png", "--alt", "Shot"]);
    expect(put.code).toBe(0);
    const id = /images\/([^)]+)\)/.exec(put.stdout)![1]!;
    expect(put.stdout).toBe(`![Shot](/api/states/s/images/${id})\n`);
    expect(put.stderr).toContain(`Uploaded image ${id} (image/png, ${PNG.byteLength} bytes)`);

    const get = await exec(["image", "get", id, "-o", "out.png"]);
    expect(get.code).toBe(0);
    expect(written["out.png"]).toEqual(PNG);
    expect(get.stderr).toBe(`Wrote ${PNG.byteLength} bytes (image/png) to out.png.\n`);
    expect((await exec(["image", "get", id, "--output", "-"])).stderr).toContain("to stdout");
  });

  it("needs -o for get, takes it nowhere else, and reports rejected images", async () => {
    const { exec } = await cli();
    expect((await exec(["image", "get", "x"])).stderr).toContain("needs -o <path>");
    expect((await exec(["image", "get", "x", "-o", "a", "--json"])).stderr).toContain("drop --json");
    expect((await exec(["show", "-o", "a"])).stderr).toContain("does not take --output");
    expect((await exec(["image", "put"])).stderr).toContain("Missing <file>");
    const svg = await exec(["image", "put", "x.svg"]);
    expect(svg.code).toBe(1);
    expect(svg.stderr).toContain("unsupported_image_type");
    const missing = await exec(["image", "get", "nope", "-o", "a"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("image_not_found");
  });
});

describe("images over MCP", () => {
  it("uploads base64 and returns the image as image content", async () => {
    const { app, token } = await images();
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await app.request("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await res.json()).result;
    };
    const base64 = Buffer.from(PNG).toString("base64");
    // Wrapped base64 still reads.
    const up = await call("upload_image", { state: "s", data: `${base64.slice(0, 4)}\n${base64.slice(4)}` });
    expect(up.isError).toBeUndefined();
    const id = /images\/([^)]+)\)/.exec(up.content[0].text)![1]!;
    expect(up.content[0].text).toContain(`Show it in Markdown with: ![image](/api/states/s/images/${id})`);

    const got = await call("get_image", { state: "s", imageId: id });
    expect(got.content).toEqual([{ type: "image", data: base64, mimeType: "image/png" }]);

    const huge = await call("upload_image", { state: "s", data: "A".repeat(Math.ceil(IMAGE_MAX_BYTES / 3) * 4 * 1.1) });
    expect(huge.isError).toBe(true);
    expect(huge.content[0].text).toContain("larger than the limit");
    const over = new Uint8Array(IMAGE_MAX_BYTES + 1);
    over.set(PNG);
    const tooLarge = await call("upload_image", { state: "s", data: Buffer.from(over).toString("base64") });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0].text).toContain("too_large");

    const bad = await call("upload_image", { state: "s", data: "/tmp/shot.png" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("must be base64");
    const svg = await call("upload_image", { state: "s", data: Buffer.from(SVG).toString("base64") });
    expect(svg.isError).toBe(true);
    expect(svg.content[0].text).toContain("unsupported_image_type");
    const missing = await call("get_image", { state: "s", imageId: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("image_not_found");
  });
});

describe("image files on Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "dura-images-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps each image in a file next to the database, and reads it back", async () => {
    expect(imageDirFor("/data/dura.db")).toBe("/data/images");
    const beside = nodeImageStore(join(dir, "db", "dura.db"));
    await beside.put("s/x", PNG, "image/png");
    expect(readdirSync(join(dir, "db", "images", "s"))).toEqual(["x"]);
    await nodeImageStore(join(dir, "db", "dura.db"), join(dir, "custom")).put("s/y", PNG, "image/png");
    expect(readdirSync(join(dir, "custom", "s"))).toEqual(["y"]);
    const store = fileImageStore(dir);
    await store.put("s/abc", PNG, "image/png");
    expect(await store.get("s/abc")).toEqual(PNG);
    expect(await store.get("s/none")).toBeNull();
    expect(readdirSync(join(dir, "s"))).toEqual(["abc"]);
    await expect(store.put("../escape", PNG, "image/png")).rejects.toThrow("escapes");
    await store.delete("s/abc");
    expect(await store.get("s/abc")).toBeNull();
    expect(readdirSync(join(dir, "s"))).toEqual([]);

    // A write that fails (here a directory stands where the file goes) leaves no .tmp behind.
    mkdirSync(join(dir, "s", "taken"));
    await expect(store.put("s/taken", PNG, "image/png")).rejects.toThrow();
    expect(readdirSync(join(dir, "s"))).toEqual(["taken"]);
  });
});
