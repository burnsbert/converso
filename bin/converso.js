#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  openSync,
  closeSync,
  existsSync,
  readFileSync,
  mkdirSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import {
  home,
  baseUrl,
  ensureHome,
  runtime,
  request,
  openTarget,
  fileUrl,
} from "../src/config.js";

const self = fileURLToPath(import.meta.url);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export async function live() {
  const r = runtime();
  if (!r) return null;
  try {
    const health = await fetch(r.url + "/api/health", {
      signal: AbortSignal.timeout(1000),
    }).then((r) => r.json());
    return health.service === "converso" && health.instance === r.instance
      ? r
      : null;
  } catch {
    return null;
  }
}
export async function start() {
  let r = await live();
  if (r) return r;
  ensureHome();
  const log = openSync(join(home, "server.log"), "a");
  const child = spawn(process.execPath, [self, "serve"], {
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
    env: process.env,
  });
  closeSync(log);
  let spawnError;
  child.once("error", (e) => {
    spawnError = e;
  });
  child.unref();
  async function discardCandidate() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid)
      return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, pause(2000)]);
  }
  for (let i = 0; i < 100; i++) {
    if (spawnError) throw spawnError;
    await pause(100);
    r = await live();
    if (r) {
      // This invocation may have lost a simultaneous launch. Do not leave its
      // retrying child alive to take over unexpectedly during a later stop.
      if (r.pid !== child.pid) await discardCandidate();
      return r;
    }
  }
  await discardCandidate();
  const logPath = join(home, "server.log");
  const detail = existsSync(logPath)
    ? readFileSync(logPath, "utf8").slice(-4000)
    : "No server log was created.";
  throw new Error(`Server did not start. Inspect ${logPath}\n${detail}`);
}
async function stop() {
  const r = await live();
  if (!r) return;
  await request("/api/shutdown", {}, r.token, r.url);
  for (let i = 0; i < 100; i++) {
    if (!(await live())) return;
    await pause(100);
  }
  throw new Error("Server did not stop; no replacement was started");
}
async function setup(engine) {
  const dirs = {
    codex: ".codex",
    claude: ".claude",
    gemini: ".gemini",
    antigravity: ".gemini/config",
  };
  if (!dirs[engine])
    throw new Error("Use setup codex|claude|gemini|antigravity");
  const dest = join(homedir(), dirs[engine], "skills", "converso");
  mkdirSync(dest, { recursive: true });
  copyFileSync(
    fileURLToPath(new URL("../skills/converso/SKILL.md", import.meta.url)),
    join(dest, "SKILL.md"),
  );
  // Print an exact configuration snippet: preserve all existing host settings.
  const command = process.execPath,
    args = [self, "mcp"];
  console.log(`Skill installed: ${fileUrl(join(dest, "SKILL.md"))}`);
  if (engine === "codex")
    console.log(
      `Add to ~/.codex/config.toml:\n\n[mcp_servers.converso]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\ntool_timeout_sec = 60\n`,
    );
  else
    console.log(
      `Merge into ${engine === "claude" ? "~/.claude.json (user scope)" : engine === "gemini" ? "~/.gemini/settings.json" : "~/.gemini/config/mcp_config.json"}:\n${JSON.stringify({ mcpServers: { converso: { command, args } } }, null, 2)}`,
    );
  console.log(
    "Restart the agent host after adding the configuration. See README for native add commands and channel support.",
  );
}
async function main() {
  const [command = "help", ...args] = process.argv.slice(2);
  if (command === "serve") {
    const { startServer } = await import("../src/server.js");
    const s = await startServer();
    console.log(`Converso listening at ${s.url}`);
    process.once("SIGTERM", () => s.close());
    process.once("SIGINT", () => s.close());
    await s.closed;
    return;
  }
  if (command === "mcp") {
    const { runMcp } = await import("../src/mcp.js");
    await runMcp({ channels: args.includes("--claude-channel") });
    return;
  }
  if (command === "setup") return setup(args[0]);
  if (command === "souls") {
    const { exampleSouls } = await import("../src/soul.js");
    for (const s of exampleSouls())
      console.log(`${s.name} — ${s.focus}\n${s.fileUrl}\n`);
    return;
  }
  if (command === "stop") {
    await stop();
    console.log("Converso stopped.");
    return;
  }
  if (command === "status") {
    const r = await live();
    console.log(r ? `Converso running at ${r.url}` : "Converso is stopped.");
    return;
  }
  if (command === "restart") await stop();
  if (["start", "restart", "open", "create", "rooms"].includes(command)) {
    const r = await start();
    if (command === "open") {
      await openTarget(r.url);
      console.log(r.url);
      console.log(fileUrl(join(home, "open.html")));
      return;
    }
    if (command === "rooms") {
      console.log(
        JSON.stringify(
          await request("/api/rooms", undefined, r.token, r.url),
          null,
          2,
        ),
      );
      return;
    }
    if (command === "create") {
      const result = await request(
        "/api/rooms",
        { title: args.join(" ") || "New conversation" },
        r.token,
        r.url,
      );
      console.log(
        `Created ${result.room.title}\nRoom: ${result.room.id}\n${r.url}/#room=${result.room.id}\n${result.folderUrl}`,
      );
      return;
    }
    console.log(
      `Converso running at ${r.url}\n${fileUrl(join(home, "open.html"))}`,
    );
    return;
  }
  console.log(
    'Converso — local collaboration for agents and humans\n\n  converso start | restart | stop | status\n  converso open\n  converso create "Design discussion"\n  converso rooms\n  converso souls\n  converso setup codex|claude|gemini|antigravity\n  converso mcp [--claude-channel]\n\nEnvironment: CONVERSO_HOME, CONVERSO_PORT (default 4317). Node >=22.13.',
  );
  if (command !== "help" && command !== "--help") process.exitCode = 1;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self))
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
