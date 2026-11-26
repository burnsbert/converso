import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/server.js";
import { AgentSession } from "../src/adapters.js";
import { EngineCatalog, parseAntigravityModels } from "../src/engines.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const eventually = async (predicate) => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for session state");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const catalog = {
  resolve: async (engine, model, effort) => {
    if (
      engine !== "codex" ||
      model !== "test-model" ||
      (effort && effort !== "low")
    )
      throw new Error("Unsupported engine, model, or effort");
    return {
      engine: { executable: { command: process.execPath, args: [] } },
      model: { id: model, resolvedModel: model, defaultEffort: "low" },
    };
  },
};
async function fixture(t, factory) {
  const root = mkdtempSync(join(tmpdir(), "converso-managed-"));
  const sessions = [];
  const app = await startServer({
    root,
    port: 0,
    participantOptions: {
      catalog,
      sessionFactory: (c) => {
        const s = factory?.(c) || {
          start: async () => {},
          turn: async (text) => {
            s.prompts.push(text);
            return `${c.instructions.match(/You are (\w+)/)[1]} reply`;
          },
          stop: async () => {
            s.stopped = true;
          },
          prompts: [],
        };
        sessions.push(s);
        return s;
      },
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const roomId = app.store.create({ title: "Managed test" }).room.id;
  return {
    app,
    root,
    roomId,
    sessions,
    add: (name, extra = {}) =>
      app.participants.add(roomId, {
        name,
        engine: "codex",
        model: "test-model",
        effort: "low",
        ...extra,
      }),
  };
}
test("same engine launches independent souls and bounded rounds see previous teammates", async (t) => {
  const { app, roomId, sessions, add } = await fixture(t);
  const a = await add("Ignored", { soulId: "blake.md" }),
    b = await add("Nina");
  assert.equal(a.name, "Blake");
  assert.notEqual(a.id, b.id);
  await eventually(() =>
    app.participants.list(roomId).every((p) => p.status === "idle"),
  );
  app.store.human(roomId, "Compare the tradeoffs");
  await eventually(() =>
    app.participants
      .list(roomId)
      .every((p) => p.turns === 1 && p.status === "idle"),
  );
  assert.match(sessions[1].prompts[0], /Blake reply/);
  assert.equal(
    app.store.history(roomId).events.filter((e) => e.type === "message").length,
    3,
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    sessions[0].prompts.length,
    1,
    "Agent replies cannot start another round",
  );
  app.participants.queue(roomId);
  await eventually(() =>
    app.participants
      .list(roomId)
      .every((p) => p.turns === 2 && p.status === "idle"),
  );
  assert.equal(sessions[0].prompts.length, 2);
  await app.participants.control(roomId, a.id, "stop");
  assert.ok(sessions[0].stopped);
  assert.ok(
    app.store.snapshot(roomId).members.find((m) => m.id === a.id).leftAt,
  );
  assert.ok(!existsSync(app.participants.live.get(a.id).config.bindingPath));
});
test("stop during inference fences a late result; pause/resume preserves identity", async (t) => {
  let complete;
  const { app, roomId, add } = await fixture(t, () => ({
    start: async () => {},
    turn: () =>
      new Promise((r) => {
        complete = r;
      }),
    stop: async () => {
      complete?.("late reply");
    },
  }));
  const a = await add("Lucy");
  await eventually(() => a.status === "idle");
  app.store.human(roomId, "Think about this");
  await eventually(() => a.status === "thinking");
  await app.participants.control(roomId, a.id, "pause");
  assert.equal(a.status, "paused");
  assert.equal(
    app.store.history(roomId).events.filter((e) => e.type === "message").length,
    1,
  );
  await app.participants.control(roomId, a.id, "resume");
  await eventually(() => a.status === "thinking");
  await app.participants.control(roomId, a.id, "stop");
  assert.equal(a.status, "stopped");
  assert.equal(
    app.store.history(roomId).events.filter((e) => e.type === "message").length,
    1,
  );
});
test("invalid launch choices and duplicate soul names fail before spawning", async (t) => {
  const { app, roomId, add, sessions } = await fixture(t);
  await assert.rejects(add("Alex", { effort: "ultra" }), /Unsupported/);
  assert.equal(sessions.length, 0);
  await add("Ignored", { soulId: "yui.md" });
  await assert.rejects(add("Else", { soulId: "yui.md" }), /already active/);
  assert.equal(sessions.length, 1);
  const response = await fetch(`${app.url}/api/rooms/${roomId}/participants`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 401);
});
test("bound MCP can publish as its existing member without joining or exposing credentials", async (t) => {
  const { app, roomId, add } = await fixture(t);
  const a = await add("Elias");
  await eventually(() => a.status === "idle");
  const p = app.participants.live.get(a.id);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/bound-mcp.js", import.meta.url))],
    env: { ...process.env, CONVERSO_BINDING: p.config.bindingPath },
    stderr: "pipe",
  });
  const client = new Client({ name: "bound-test", version: "1" });
  t.after(() => client.close());
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.includes("join") && !names.includes("speak"));
  const cursor = app.store.snapshot(roomId).cursor;
  const historyResult = await client.callTool({
    name: "history",
    arguments: { after: cursor },
  });
  assert.ok(!historyResult.isError);
  assert.deepEqual(JSON.parse(historyResult.content[0].text).events, []);
  const claim = await client.callTool({
    name: "claim_artifact",
    arguments: { path: "findings.md" },
  });
  const lease = JSON.parse(claim.content[0].text);
  const result = await client.callTool({
    name: "publish_artifact",
    arguments: {
      path: "findings.md",
      token: lease.token,
      version: lease.version,
      content: "Verified bound identity",
    },
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(app.store.readArtifact(roomId, "findings.md").updatedBy, a.id);
  assert.ok(
    !JSON.stringify(app.participants.list(roomId)).includes(p.joined.token),
  );
  await app.participants.control(roomId, a.id, "pause");
  const blocked = await client.callTool({
    name: "claim_artifact",
    arguments: { path: "blocked.md" },
  });
  assert.ok(blocked.isError);
});
test("native adapters parse fragmented streams and retain independent conversations across turns", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "converso-adapter-"));
  const sessions = [];
  t.after(async () => {
    await Promise.all(sessions.map((s) => s.stop()));
    rmSync(root, { recursive: true, force: true });
  });
  const bindingPath = join(root, "binding.json");
  writeFileSync(bindingPath, "{}");
  for (const engine of ["codex", "claude", "antigravity"]) {
    const s = new AgentSession({
      engine,
      model: "test",
      effort: "low",
      workspace: root,
      bindingPath,
      instructions: "Test only",
      executable: {
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("../fixtures/agent-protocol.cjs", import.meta.url),
          ),
          engine,
        ],
      },
    });
    sessions.push(s);
    await s.start();
    assert.equal(await s.turn("first"), `Native ${engine} final reply`);
    const id = s.sessionId;
    assert.equal(await s.turn("second"), `Native ${engine} final reply`);
    assert.equal(s.sessionId, id);
    await s.stop();
    assert.ok(s.p.closed);
  }
});
test("catalog validates per-model efforts and preserves Antigravity's exact model variants", async () => {
  const models = parseAntigravityModels(
    "Loading models...\nmodel-one-low\tModel One (Low)\nmodel-one-high\tModel One (High)\nother\tOther model\n",
  );
  assert.deepEqual(
    models.map((m) => m.efforts),
    [["low"], ["high"], []],
  );
  const c = new EngineCatalog();
  c.cache = {
    at: Date.now(),
    engines: [{ id: "antigravity", installed: true, models }],
  };
  await assert.rejects(
    c.resolve("antigravity", "model-one-low", "high"),
    /does not support/,
  );
  assert.equal(
    (await c.resolve("antigravity", "model-one-high", "high")).model.id,
    "model-one-high",
  );
});

test("messages arriving during a turn coalesce without starving already queued teammates", async (t) => {
  let finishFirst;
  const order = [];
  const { app, roomId, add } = await fixture(t, (c) => {
    const name = c.instructions.match(/You are (\w+)/)[1];
    let turns = 0;
    return {
      start: async () => {},
      stop: async () => {},
      turn: async () => {
        order.push(name);
        if (name === "Alex" && ++turns === 1)
          return new Promise((r) => {
            finishFirst = r;
          });
        return `${name} response`;
      },
    };
  });
  await add("Alex");
  await add("Jamie");
  await eventually(() =>
    app.participants.list(roomId).every((p) => p.status === "idle"),
  );
  app.store.human(roomId, "First question");
  await eventually(() => !!finishFirst);
  app.store.human(roomId, "Additional context");
  app.store.human(roomId, "One more constraint");
  finishFirst("Alex response");
  await eventually(() =>
    app.participants.list(roomId).every((p) => p.status === "idle"),
  );
  assert.deepEqual(order, ["Alex", "Jamie", "Alex"]);
});

test("startup and inference failures end presence and expose a recoverable session error", async (t) => {
  for (const stage of ["start", "turn"]) {
    const { app, roomId, add } = await fixture(t, () => ({
      start: async () => {
        if (stage === "start") throw new Error("Authentication expired");
      },
      turn: async () => {
        throw new Error("Model quota exhausted");
      },
      stop: async () => {},
    }));
    const p = await add("Theo");
    if (stage === "turn") {
      await eventually(() => p.status === "idle");
      app.store.human(roomId, "Hello");
    }
    await eventually(() => p.status === "error");
    assert.match(p.error, /Authentication expired|Model quota exhausted/);
    assert.ok(app.store.snapshot(roomId).members[0].leftAt);
    assert.ok(!existsSync(app.participants.live.get(p.id).config.bindingPath));
  }
});

test("archive stops managed sessions and restart retains metadata without launching work", async (t) => {
  const { app, root, roomId, sessions, add } = await fixture(t);
  const p = await add("Morgan");
  await eventually(() => p.status === "idle");
  const response = await fetch(`${app.url}/api/rooms/${roomId}/archive`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${app.browserToken}`,
    },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(response.status, 200);
  assert.ok(sessions[0].stopped);
  assert.equal(p.status, "stopped");
  await app.close();
  const next = await startServer({
    root,
    port: 0,
    participantOptions: {
      sessionFactory: () => {
        throw new Error("Must not restart inference");
      },
    },
  });
  try {
    assert.equal(next.participants.list(roomId)[0].name, "Morgan");
    assert.equal(next.participants.list(roomId)[0].status, "stopped");
    assert.equal(next.participants.live.size, 0);
  } finally {
    await next.close();
  }
});
