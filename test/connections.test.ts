import { describe, expect, it } from "vitest";
import { run, type Io } from "../cli/src/cli";
import { CONNECTION_LIMITS } from "../src/ops/spec";
import { setup } from "./helpers";

async function connections() {
  const ctx = await setup();
  const token = await ctx.tokenFor("agent");
  for (const [id, title] of [
    ["ph2", "Phase 2"],
    ["ph3", "Phase 3"],
    ["secret", "Secret"],
  ]) {
    await ctx.call(token, "POST", "/api/states", { id, title });
  }
  const connect = (t: string | null, body: Record<string, unknown>, state = "ph3") => ctx.call(t, "POST", `/api/states/${state}/connections`, body);
  return { ...ctx, token, connect };
}

const PH3_TO_PH2 = { other: "ph2", description: "The previous phase", otherDescription: "The next phase" };

describe("connections over REST", () => {
  it("creates a connection with one description for each side, and each state shows its own", async () => {
    const { call, connect, token } = await connections();
    const res = await connect(token, PH3_TO_PH2);
    expect(res.status).toBe(201);
    const { connection } = await res.json();
    expect(connection).toMatchObject({
      stateId: "ph3",
      other: { id: "ph2", title: "Phase 2", status: "active" },
      description: "The previous phase",
      otherDescription: "The next phase",
      createdBy: "agent",
      updatedBy: "agent",
    });

    const fromPh3 = await (await call(token, "GET", "/api/states/ph3/connections")).json();
    expect(fromPh3.connections).toEqual([expect.objectContaining({ stateId: "ph3", other: expect.objectContaining({ id: "ph2" }), description: "The previous phase" })]);
    // A read gives only this state's side.
    expect(fromPh3.connections[0]).not.toHaveProperty("otherDescription");
    const fromPh2 = await (await call(token, "GET", "/api/states/ph2/connections")).json();
    expect(fromPh2.connections).toEqual([expect.objectContaining({ stateId: "ph2", other: expect.objectContaining({ id: "ph3", title: "Phase 3" }), description: "The next phase" })]);
    expect((await (await call(token, "GET", "/api/states/secret/connections")).json()).connections).toEqual([]);
  });

  it("puts the connections in show_state, as JSON and right after the status in Markdown", async () => {
    const { call, connect, token } = await connections();
    await call(token, "PUT", "/api/states/ph3/sections/goal", "# Goal", { "Content-Type": "text/markdown" });
    await connect(token, { ...PH3_TO_PH2, description: "The previous phase\n\nIts design is the base." });

    const json = await (await call(token, "GET", "/api/states/ph3")).json();
    expect(json.connections).toEqual([expect.objectContaining({ other: { id: "ph2", title: "Phase 2", status: "active" }, description: "The previous phase\n\nIts design is the base." })]);

    const md = await (await call(token, "GET", "/api/states/ph3", undefined, { Accept: "text/markdown" })).text();
    expect(md).toContain("## Connections\n\n- **ph2** [active] Phase 2\n  The previous phase\n\n  Its design is the base.\n");
    expect(md).toContain("only when it matters to your work");
    expect(md.indexOf("## Connections")).toBeGreaterThan(md.indexOf("- status: active"));
    expect(md.indexOf("## Connections")).toBeLessThan(md.indexOf("## Section: goal"));
    // The other state's own side and goal are not in this state's document.
    expect(md).not.toContain("The next phase");

    const plain = await (await call(token, "GET", "/api/states/secret", undefined, { Accept: "text/markdown" })).text();
    expect(plain).not.toContain("## Connections");
    expect((await (await call(token, "GET", "/api/states/secret")).json()).connections).toEqual([]);
  });

  it("allows one connection per pair, whichever side creates it", async () => {
    const { connect, token } = await connections();
    expect((await connect(token, PH3_TO_PH2)).status).toBe(201);
    const again = await connect(token, { other: "ph3", description: "x", otherDescription: "y" }, "ph2");
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatchObject({ code: "already_exists" });
    expect((await connect(token, { ...PH3_TO_PH2, other: "secret" })).status).toBe(201);
  });

  it("rejects a connection to itself, to a missing state, and blank or long descriptions", async () => {
    const { connect, token } = await connections();
    const self = await connect(token, { ...PH3_TO_PH2, other: "ph3" });
    expect(self.status).toBe(400);
    expect((await self.json()).error.message).toContain("itself");
    const missing = await connect(token, { ...PH3_TO_PH2, other: "nope" });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.message).toContain('State "nope"');
    expect((await connect(token, { ...PH3_TO_PH2, other: "Bad Id" })).status).toBe(400);
    expect((await connect(token, { ...PH3_TO_PH2, description: "  " })).status).toBe(400);
    expect((await connect(token, { ...PH3_TO_PH2, otherDescription: "" })).status).toBe(400);
    expect((await connect(token, { ...PH3_TO_PH2, description: "x".repeat(CONNECTION_LIMITS.description + 1) })).status).toBe(400);
    expect((await connect(token, { other: "ph2", description: "only one side" })).status).toBe(400);
  });

  it("changes either description as the state in the path sees them", async () => {
    const { call, connect, token } = await connections();
    await connect(token, PH3_TO_PH2);
    // From ph2's side, its description is what ph3 is to ph2.
    const res = await call(token, "PATCH", "/api/states/ph2/connections/ph3", { description: "The phase after this one" });
    expect(res.status).toBe(200);
    expect((await res.json()).connection).toMatchObject({ stateId: "ph2", description: "The phase after this one", otherDescription: "The previous phase" });
    await call(token, "PATCH", "/api/states/ph3/connections/ph2", { otherDescription: "Next" });
    const both = await call(token, "PATCH", "/api/states/ph3/connections/ph2", { description: "Prev" });
    expect((await both.json()).connection).toMatchObject({ description: "Prev", otherDescription: "Next" });
    const fromPh2 = await (await call(token, "GET", "/api/states/ph2/connections")).json();
    expect(fromPh2.connections[0].description).toBe("Next");

    expect((await call(token, "PATCH", "/api/states/ph3/connections/ph2", {})).status).toBe(400);
    expect((await call(token, "PATCH", "/api/states/ph3/connections/ph2", { description: " " })).status).toBe(400);
    const none = await call(token, "PATCH", "/api/states/ph3/connections/secret", { description: "x" });
    expect(none.status).toBe(404);
    expect((await none.json()).error.message).toContain('Connection between "ph3" and "secret"');
  });

  it("deletes a connection from either side", async () => {
    const { call, connect, token } = await connections();
    await connect(token, PH3_TO_PH2);
    const res = await call(token, "DELETE", "/api/states/ph2/connections/ph3");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: { stateId: "ph2", other: "ph3" } });
    expect((await (await call(token, "GET", "/api/states/ph3/connections")).json()).connections).toEqual([]);
    expect((await call(token, "DELETE", "/api/states/ph2/connections/ph3")).status).toBe(404);
    // Deleted, it can be made again.
    expect((await connect(token, PH3_TO_PH2)).status).toBe(201);
  });

  it("lets only a token that can write both states write a connection, and hides those to states it cannot read", async () => {
    const { call, connect, token, tokenFor } = await connections();
    await connect(token, PH3_TO_PH2);
    await connect(token, { ...PH3_TO_PH2, other: "secret", description: "Confidential" });

    const limited = await tokenFor("limited", "write", ["ph3", "ph2"]);
    const list = await (await call(limited, "GET", "/api/states/ph3/connections")).json();
    expect(list.connections.map((c: { other: { id: string } }) => c.other.id)).toEqual(["ph2"]);
    const json = await (await call(limited, "GET", "/api/states/ph3")).json();
    expect(json.connections.map((c: { other: { id: string } }) => c.other.id)).toEqual(["ph2"]);
    const md = await (await call(limited, "GET", "/api/states/ph3", undefined, { Accept: "text/markdown" })).text();
    expect(md).not.toContain("secret");
    expect(md).not.toContain("Confidential");

    // Writing needs both states.
    expect((await call(limited, "PATCH", "/api/states/ph3/connections/secret", { description: "x" })).status).toBe(403);
    expect((await call(limited, "DELETE", "/api/states/ph3/connections/secret")).status).toBe(403);
    await call(token, "DELETE", "/api/states/ph3/connections/ph2");
    expect((await connect(limited, PH3_TO_PH2)).status).toBe(201);

    const reader = await tokenFor("reader", "read");
    expect((await connect(reader, { ...PH3_TO_PH2, other: "secret" }, "ph2")).status).toBe(403);
    expect((await call(reader, "DELETE", "/api/states/ph3/connections/ph2")).status).toBe(403);
    expect((await call(reader, "GET", "/api/states/ph3/connections")).status).toBe(200);
    const onlyPh3 = await tokenFor("only-ph3", "write", ["ph3"]);
    expect((await call(onlyPh3, "DELETE", "/api/states/ph3/connections/ph2")).status).toBe(403);
    // Unknown states are 403 for a limited token as well, so it cannot probe which states exist.
    expect((await connect(onlyPh3, { ...PH3_TO_PH2, other: "nope" })).status).toBe(403);
  });

  it("lets the owner's session read and write connections", async () => {
    const { call, ownerCookie } = await connections();
    const cookie = await ownerCookie();
    const res = await call(null, "POST", "/api/states/ph3/connections", PH3_TO_PH2, { Cookie: cookie, Origin: "http://localhost" });
    expect(res.status).toBe(201);
    expect((await res.json()).connection.createdBy).toBe("human");
  });
});

describe("connections in the CLI and MCP", () => {
  it("connects, lists, edits and disconnects with the CLI", async () => {
    const { app, token } = await connections();
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      env: { DURA_URL: "http://localhost", DURA_TOKEN: token, DURA_STATE: "ph3" },
      fetch: (input, init) => app.request(String(input).replace("http://localhost", ""), init) as unknown as Promise<Response>,
      readStdin: async () => "",
      readFile: async () => "",
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    };
    expect(await run(["connect", "ph2", "--description", "The previous phase", "--other-description", "The next phase"], io)).toBe(0);
    expect(err.join("")).toContain("Connected ph3 and ph2.");
    expect(await run(["connections"], io)).toBe(0);
    expect(out.join("")).toContain("- **ph2** [active] Phase 2\n  The previous phase");
    expect(await run(["connection", "edit", "ph2", "--other-description", "Next"], io)).toBe(0);
    expect(err.join("")).toContain("Updated the connection between ph3 and ph2.");
    expect(await run(["connections", "--state", "ph2"], io)).toBe(0);
    expect(out.join("")).toContain("- **ph3** [active] Phase 3\n  Next");
    expect(await run(["connection", "edit", "ph2"], io)).toBe(2);
    expect(await run(["disconnect", "ph2"], io)).toBe(0);
    expect(err.join("")).toContain("Removed the connection between ph3 and ph2.");
    expect(await run(["disconnect", "ph2"], io)).toBe(1);
    expect(err.join("")).toContain("not_found (HTTP 404)");
  });

  it("connects, lists, edits and disconnects over MCP", async () => {
    const { app, token } = await connections();
    let id = 1;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const res = await app.request("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result } = await res.json();
      return { text: result.content[0].text as string, isError: result.isError === true };
    };
    expect(await tool("create_connection", { state: "ph3", ...PH3_TO_PH2 })).toEqual({ text: "Connected ph3 and ph2.", isError: false });
    expect((await tool("list_connections", { state: "ph2" })).text).toContain("- **ph3** [active] Phase 3\n  The next phase");
    expect((await tool("show_state", { state: "ph3" })).text).toContain("## Connections\n\n- **ph2** [active] Phase 2\n  The previous phase");
    expect(await tool("update_connection", { state: "ph2", other: "ph3", description: "Next" })).toEqual({
      text: "Updated the connection between ph2 and ph3.",
      isError: false,
    });
    expect((await tool("update_connection", { state: "ph2", other: "ph3" })).isError).toBe(true);
    expect(await tool("delete_connection", { state: "ph2", other: "ph3" })).toEqual({ text: "Removed the connection between ph2 and ph3.", isError: false });
    expect((await tool("list_connections", { state: "ph3" })).text).toContain("_No connections._");
  });
});
