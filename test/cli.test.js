import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { exampleSouls, loadSoul } from "../src/soul.js";

const exec = promisify(execFile),
  cli = fileURLToPath(new URL("../bin/converso.js", import.meta.url));
async function unusedPort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return port;
}
test("CLI starts once under contention, creates rooms, restarts, preserves history, and stops", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "converso-cli-")),
    port = await unusedPort();
  const env = {
    ...process.env,
    CONVERSO_HOME: root,
    CONVERSO_PORT: String(port),
  };
  const run = (...args) =>
    exec(process.execPath, [cli, ...args], { env, timeout: 15000 });
  t.after(async () => {
    await run("stop");
    rmSync(root, { recursive: true, force: true });
  });
  const starts = await Promise.all(
    Array.from({ length: 6 }, () => run("start")),
  );
  assert.ok(starts.every((s) => s.stdout.includes("Converso running")));
  const before = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));
  assert.match((await run("status")).stdout, /running/);
  await run("create", "CLI-created room");
  assert.match((await run("rooms")).stdout, /CLI-created room/);
  assert.ok(existsSync(join(root, "open.html")));
  await run("restart");
  const after = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));
  assert.notEqual(before.instance, after.instance);
  assert.match((await run("rooms")).stdout, /CLI-created room/);
  // Kill only the authenticated daemon created by this test; OS locks must release.
  const health = await fetch(after.url + "/api/health").then((r) => r.json());
  assert.equal(health.instance, after.instance);
  process.kill(after.pid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(after.url + "/api/health", {
        signal: AbortSignal.timeout(100),
      });
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  await run("start");
  assert.match((await run("rooms")).stdout, /CLI-created room/);
  await run("stop");
  assert.match((await run("status")).stdout, /stopped/);
});
test("packaged soul library has 24 distinct named, useful personas in two collections", () => {
  const souls = exampleSouls();
  assert.equal(souls.length, 24);
  assert.equal(new Set(souls.map((s) => s.name)).size, 24);
  assert.equal(
    souls.filter((s) => s.collection === "Council inspired").length,
    12,
  );
  for (const s of souls) {
    assert.ok(s.focus);
    const parsed = loadSoul(s.path);
    assert.equal(parsed.name, s.name);
    assert.ok(parsed.content.length > 700);
  }
});
