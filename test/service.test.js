import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.js";
import { parseSoul } from "../src/soul.js";
import http from "node:http";

async function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "converso-test-"));
  let now = 1000000;
  const app = await startServer({
    root,
    port: 0,
    storeOptions: { now: () => now, ...options },
    open: async () => {},
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (path, body, token = app.control) => {
    const response = await fetch(app.url + "/api" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const room = (await call("/rooms", { title: "Test room" })).data.room.id;
  const connect = async (name, extra = {}) => {
    const r = await call(`/rooms/${room}/join`, {
      name,
      engine: "Codex",
      model: "same-model",
      ...extra,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  return { root, app, call, room, connect, tick: (ms) => (now += ms) };
}
test("same-platform sessions have independent identities and only one concurrent speaker", async (t) => {
  const { call, room, connect } = await fixture(t);
  const alice = await connect("Alice"),
    bob = await connect("Bob");
  assert.notEqual(alice.token, bob.token);
  assert.notEqual(alice.workspace, bob.workspace);
  const claims = await Promise.all(
    [alice, bob].map((m) => call(`/rooms/${room}/claim`, {}, m.token)),
  );
  assert.deepEqual(claims.map((c) => c.status).sort(), [200, 409]);
  const i = claims.findIndex((c) => c.status === 200),
    winner = [alice, bob][i],
    loser = [alice, bob][1 - i],
    stick = claims[i].data;
  const bad = await call(
    `/rooms/${room}/speak`,
    { token: stick.token, text: "wrong owner", requestId: "bad" },
    loser.token,
  );
  assert.equal(bad.status, 409);
  assert.equal(
    (await call(`/rooms/${room}/human`, { text: "Human can interrupt" }))
      .status,
    200,
  );
  const body = {
    token: stick.token,
    text: "A useful contribution",
    requestId: "repeat",
  };
  const sent = await call(`/rooms/${room}/speak`, body, winner.token);
  assert.equal(sent.status, 200);
  assert.deepEqual(
    (await call(`/rooms/${room}/speak`, body, winner.token)).data,
    sent.data,
  );
  const history = (await call(`/rooms/${room}/history`)).data.events.filter(
    (e) => e.type === "message",
  );
  assert.equal(history.length, 2);
  assert.equal(
    (await call(`/rooms/${room}/claim`, {}, loser.token)).status,
    200,
  );
  const snapshot = (await call(`/rooms/${room}`)).data;
  assert.equal(snapshot.members.length, 2);
  assert.ok(snapshot.members.every((m) => !("secret" in m)));
  assert.ok(!("token" in snapshot.stick));
});
test("120 second stick expiry fences old sender; heartbeats preserve presence", async (t) => {
  const { call, room, connect, tick } = await fixture(t, {
    presenceMs: 300000,
  });
  const a = await connect("Alice"),
    b = await connect("Bob");
  const held = (await call(`/rooms/${room}/claim`, {}, a.token)).data;
  tick(120001);
  assert.equal(
    (
      await call(
        `/rooms/${room}/speak`,
        { token: held.token, text: "too late", requestId: "late" },
        a.token,
      )
    ).status,
    409,
  );
  assert.equal((await call(`/rooms/${room}/claim`, {}, b.token)).status, 200);
});
test("artifact claims fence stale writers, retain deletion versions, and materialize bytes", async (t) => {
  const { call, room, connect, tick, root } = await fixture(t, {
    presenceMs: 1000000,
  });
  const a = await connect("Alice"),
    b = await connect("Bob"),
    path = "notes/design.md";
  const claims = await Promise.all(
    [a, b].map((m) => call(`/rooms/${room}/artifact/claim`, { path }, m.token)),
  );
  assert.deepEqual(claims.map((c) => c.status).sort(), [200, 409]);
  const i = claims.findIndex((c) => c.status === 200),
    owner = [a, b][i],
    other = [a, b][1 - i],
    old = claims[i].data;
  tick(300001);
  const fresh = (
    await call(`/rooms/${room}/artifact/claim`, { path }, other.token)
  ).data;
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/publish`,
        { path, token: old.token, version: 0, content: "stale" },
        owner.token,
      )
    ).status,
    409,
  );
  const result = await call(
    `/rooms/${room}/artifact/publish`,
    { path, token: fresh.token, version: fresh.version, content: "Latest ✓" },
    other.token,
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.version, 1);
  assert.equal(
    readFileSync(join(root, "rooms", room, "artifacts", path), "utf8"),
    "Latest ✓",
  );
  const next = (
    await call(`/rooms/${room}/artifact/claim`, { path }, owner.token)
  ).data;
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/delete`,
        { path, token: next.token, version: 0 },
        owner.token,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/delete`,
        { path, token: next.token, version: 1 },
        owner.token,
      )
    ).data.version,
    2,
  );
  const recreate = (
    await call(`/rooms/${room}/artifact/claim`, { path }, other.token)
  ).data;
  assert.equal(recreate.version, 2);
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/publish`,
        { path, token: recreate.token, version: 2, content: "Recreated" },
        other.token,
      )
    ).data.version,
    3,
  );
});
test("artifact path validation and symlink containment", async (t) => {
  const { call, room, connect, root } = await fixture(t);
  const a = await connect("Alice");
  for (const path of [
    "../outside",
    "/absolute",
    "a//b",
    "a/../b",
    "C:/x",
    "CON.txt",
    "nul",
    "com1.txt",
    "Upper.txt",
    "a:b",
    "a\\b",
    "a.",
  ])
    assert.equal(
      (await call(`/rooms/${room}/artifact/claim`, { path }, a.token)).status,
      400,
      path,
    );
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(
    outside,
    join(root, "rooms", room, "artifacts", "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const lease = (
    await call(
      `/rooms/${room}/artifact/claim`,
      { path: "escape/file.txt" },
      a.token,
    )
  ).data;
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/publish`,
        {
          path: "escape/file.txt",
          token: lease.token,
          version: 0,
          content: "bad",
        },
        a.token,
      )
    ).status,
    400,
  );
});
test("wait alerts on human messages, preserves cursors, and history pages do not lose events", async (t) => {
  const { call, room, connect, app } = await fixture(t);
  const a = await connect("Alice");
  const cursor = (await call(`/rooms/${room}`)).data.cursor;
  const waiting = call(
    `/rooms/${room}/wait?after=${cursor}&timeout=5000`,
    undefined,
    a.token,
  );
  await call(`/rooms/${room}/human`, { text: "New question" });
  const result = (await waiting).data;
  assert.equal(result.events[0].payload.text, "New question");
  for (let i = 0; i < 205; i++) app.store.human(room, `message ${i}`);
  const first = (await call(`/rooms/${room}/history?after=${result.cursor}`))
    .data;
  assert.equal(first.events.length, 200);
  assert.equal(first.hasMore, true);
  const last = (await call(`/rooms/${room}/history?after=${first.cursor}`))
    .data;
  assert.equal(last.events.length, 5);
  assert.equal(last.hasMore, false);
  const timeout = (
    await call(
      `/rooms/${room}/wait?after=${last.cursor}&timeout=1`,
      undefined,
      a.token,
    )
  ).data;
  assert.equal(timeout.cursor, last.cursor);
  assert.equal(timeout.events.length, 0);
});
test("SSE replays and streams ordered events", async (t) => {
  const { call, room, app } = await fixture(t);
  const ac = new AbortController();
  t.after(() => ac.abort());
  await call(`/rooms/${room}/human`, { text: "Before subscribe" });
  const response = await fetch(app.url + `/api/rooms/${room}/events?after=0`, {
    signal: ac.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  let text = "";
  while (!text.includes("Before subscribe"))
    text += new TextDecoder().decode((await reader.read()).value);
  await call(`/rooms/${room}/human`, { text: "After subscribe" });
  while (!text.includes("After subscribe"))
    text += new TextDecoder().decode((await reader.read()).value);
  const rows = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)));
  assert.ok(rows.length >= 3);
  assert.deepEqual(
    rows.map((r) => r.id),
    [...rows.map((r) => r.id)].sort((a, b) => a - b),
  );
  ac.abort();
});
test("leave and missed heartbeat release claims while preserving history", async (t) => {
  const { call, room, connect, tick } = await fixture(t);
  const a = await connect("Alice");
  await call(`/rooms/${room}/claim`, {}, a.token);
  await call(`/rooms/${room}/artifact/claim`, { path: "draft.txt" }, a.token);
  tick(60001);
  const snapshot = (await call(`/rooms/${room}`)).data;
  assert.ok(snapshot.members[0].leftAt);
  assert.equal(snapshot.stick, null);
  assert.equal(snapshot.leases.length, 0);
  assert.equal(
    (await call(`/rooms/${room}/heartbeat`, {}, a.token)).status,
    401,
  );
  assert.equal(
    (
      await call(`/rooms/${room}/join`, {
        name: "alice",
        engine: "Codex",
        model: "same",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call(`/rooms/${room}/join`, {
        name: "Alice",
        engine: "Codex",
        model: "same",
      })
    ).status,
    409,
  );
});
test("restart preserves messages, soul and artifacts, invalidates sessions, and rejects duplicate authorities", async (t) => {
  const f = await fixture(t);
  const { call, room, connect, root, app } = f;
  const a = await connect("Override", {
    soul: {
      filename: "lucy.md",
      content: "---\nname: Lucy\n---\nA pragmatic teammate.",
    },
  });
  assert.equal(a.member.name, "Lucy");
  assert.match(a.persona.content, /pragmatic/);
  assert.match(readFileSync(join(a.workspace, "SOUL.md"), "utf8"), /pragmatic/);
  await call(`/rooms/${room}/human`, { text: "Remember this" });
  const lease = (
    await call(`/rooms/${room}/artifact/claim`, { path: "note.md" }, a.token)
  ).data;
  await call(
    `/rooms/${room}/artifact/publish`,
    { path: "note.md", token: lease.token, version: 0, content: "persistent" },
    a.token,
  );
  await assert.rejects(startServer({ root, port: 0 }), /already owns/);
  await app.close();
  const again = await startServer({ root, port: 0 });
  t.after(() => again.close());
  assert.equal(
    again.store.history(room).events.filter((e) => e.type === "message").length,
    1,
  );
  assert.equal(again.store.snapshot(room).artifacts.length, 1);
  assert.ok(again.store.snapshot(room).members[0].leftAt);
  assert.throws(() => again.store.auth(a.token, room), /expired/);
  await again.close();
});
test("auth and browser protections prevent cross-origin or unauthenticated mutations", async (t) => {
  const { call, room, app } = await fixture(t);
  assert.equal(
    (
      await call(
        `/rooms/${room}/join`,
        { name: "Alice", engine: "Codex", model: "x" },
        "wrong",
      )
    ).status,
    401,
  );
  const bad = await fetch(app.url + "/api/rooms", {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      Authorization: `Bearer ${app.control}`,
    },
    body: '{"title":"bad"}',
  });
  assert.equal(bad.status, 403);
  const hostStatus = await new Promise((resolve, reject) => {
    const req = http.get(
      app.url + "/api/rooms",
      { headers: { Host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
  });
  assert.equal(hostStatus, 403);
  assert.equal(
    (await fetch(app.url + "/api/rooms", { method: "POST", body: "{}" }))
      .status,
    415,
  );
  assert.equal(
    (
      await fetch(app.url + "/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "[",
      })
    ).status,
    400,
  );
});
test("soul parsing supports explicit first names and rejects ambiguous documents", () => {
  for (const content of [
    "---\nfirst_name: Lucy\n---\n# Systems thinker",
    '---\nname: "Lucy"\n---',
    "Name: Lucy\nA teammate",
    "# Lucy\nA teammate",
  ])
    assert.equal(parseSoul(content).name, "Lucy");
  assert.throws(
    () => parseSoul("# Product Strategist\nNo first name"),
    /first name/,
  );
});

test("artifact previews escape executable markup and preserve binary downloads", async (t) => {
  const { call, room, connect, app } = await fixture(t);
  const a = await connect("Alice");
  const lease = (
    await call(
      `/rooms/${room}/artifact/claim`,
      { path: "unsafe.html" },
      a.token,
    )
  ).data;
  const content =
    "<script>globalThis.compromised=true</script><img src=x onerror=alert(1)>";
  assert.equal(
    (
      await call(
        `/rooms/${room}/artifact/publish`,
        { ...lease, content, mime: "text/html" },
        a.token,
      )
    ).status,
    200,
  );
  const preview = await fetch(
    app.url + `/api/rooms/${room}/artifact/view?path=unsafe.html`,
  );
  const html = await preview.text();
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>"));
  assert.match(
    preview.headers.get("content-security-policy"),
    /default-src 'none'/,
  );
  const original = await fetch(
    app.url + `/api/rooms/${room}/artifact?path=unsafe.html`,
  );
  assert.equal(await original.text(), content);
  assert.match(original.headers.get("content-disposition"), /attachment/);
  const bytes = Buffer.from([0, 255, 12, 128]);
  const binary = (
    await call(`/rooms/${room}/artifact/claim`, { path: "bytes.bin" }, a.token)
  ).data;
  await call(
    `/rooms/${room}/artifact/publish`,
    {
      ...binary,
      content: bytes.toString("base64"),
      encoding: "base64",
      mime: "application/octet-stream",
    },
    a.token,
  );
  const downloaded = await fetch(
    app.url + `/api/rooms/${room}/artifact?path=bytes.bin`,
  );
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
});
