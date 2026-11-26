import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/server.js";

test("two real stdio MCP connections of one engine converse, receive alerts, publish, and leave on EOF", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "converso-mcp-"));
  const app = await startServer({ root, port: 0 });
  const transports = [];
  t.after(async () => {
    for (const transport of transports) await transport.close();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const make = async () => {
    const client = new Client({ name: "codex-test", version: "1.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../bin/converso.js", import.meta.url)),
        "mcp",
      ],
      env: { ...process.env, CONVERSO_HOME: root },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (b) => (stderr += b));
    transports.push(transport);
    await client.connect(transport);
    return client;
  };
  const a = await make(),
    b = await make();
  const invoke = async (client, name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  assert.ok((await a.listTools()).tools.some((t) => t.name === "wait"));
  const roomId = (await invoke(a, "create_room", { title: "MCP conversation" }))
    .room.id;
  const soul = join(root, "SOUL.md");
  writeFileSync(soul, "---\nname: Lucy\n---\nA curious product engineer.");
  const joined = await invoke(a, "join", {
    roomId,
    name: "Ignored",
    engine: "Codex",
    model: "same-model",
    soulPath: soul,
  });
  assert.equal(joined.member.name, "Lucy");
  assert.ok(!joined.token);
  await invoke(b, "join", {
    roomId,
    name: "Frank",
    engine: "Codex",
    model: "same-model",
  });
  const alerts = [];
  b.setNotificationHandler(LoggingMessageNotificationSchema, (n) =>
    alerts.push(n),
  );
  await b.setLoggingLevel("info");
  const cursor = (await invoke(b, "history", { roomId, after: 0 })).cursor;
  const waiting = invoke(b, "wait", { roomId, after: cursor, timeout: 5000 });
  const claim = await invoke(a, "claim_stick", { roomId });
  await invoke(a, "speak", {
    roomId,
    token: claim.token,
    text: "What do you think?",
    requestId: "one",
  });
  const first = await waiting;
  let history = await invoke(b, "history", { roomId, after: cursor });
  assert.ok(
    history.events.some((e) => e.payload.text === "What do you think?"),
  );
  assert.ok(first.events.length);
  const deadline = Date.now() + 3000;
  while (!alerts.length && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    alerts.some(
      (n) => n.params.data.event.payload.text === "What do you think?",
    ),
  );
  const lease = await invoke(b, "claim_artifact", {
    roomId,
    path: "proposal.md",
  });
  await invoke(b, "publish_artifact", {
    roomId,
    ...lease,
    content: "# Proposal",
  });
  assert.equal(
    (await invoke(a, "read_artifact", { roomId, path: "proposal.md" })).content,
    "# Proposal",
  );
  await a.close();
  const end = Date.now() + 4000;
  while (
    !app.store.snapshot(roomId).members.find((m) => m.name === "Lucy").leftAt &&
    Date.now() < end
  )
    await new Promise((r) => setTimeout(r, 40));
  assert.ok(
    app.store.snapshot(roomId).members.find((m) => m.name === "Lucy").leftAt,
  );
  await invoke(b, "leave", { roomId });
  assert.ok(app.store.snapshot(roomId).members.every((m) => m.leftAt));
});
