import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, delimiter, dirname } from "node:path";
import { JsonProcess, capture } from "./process.js";

export const engineNames = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
};
const entries = (path) => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};
function nativePackage(root, engine) {
  if (engine === "codex") {
    const base = join(root, "@openai", "codex", "node_modules", "@openai");
    for (const pkg of entries(base).filter((s) => s.startsWith("codex-"))) {
      for (const triple of entries(join(base, pkg, "vendor"))) {
        const file = join(
          base,
          pkg,
          "vendor",
          triple,
          "bin",
          process.platform === "win32" ? "codex.exe" : "codex",
        );
        if (existsSync(file)) return file;
      }
    }
    const js = join(root, "@openai", "codex", "bin", "codex.js");
    if (existsSync(js)) return js;
  }
  if (engine === "claude") {
    for (const pkg of entries(join(root, "@anthropic-ai")).filter((s) =>
      s.startsWith("claude-code-"),
    )) {
      const file = join(
        root,
        "@anthropic-ai",
        pkg,
        process.platform === "win32" ? "claude.exe" : "claude",
      );
      if (existsSync(file)) return file;
    }
    const js = join(root, "@anthropic-ai", "claude-code", "cli.js");
    if (existsSync(js)) return js;
  }
}
export function findEngine(engine) {
  const wrap = (file, source) => {
    const path = realpathSync(file);
    return {
      command: /\.[cm]?js$/i.test(path) ? process.execPath : path,
      args: /\.[cm]?js$/i.test(path) ? [path] : [],
      path,
      source,
    };
  };
  const override = process.env[`CONVERSO_${engine.toUpperCase()}_PATH`];
  if (override) {
    if (!existsSync(override) || /\.(cmd|bat|ps1)$/i.test(override))
      throw new Error(
        "Executable override must be a native executable or JavaScript entrypoint",
      );
    return wrap(override, "Configured executable");
  }
  const names = engine === "antigravity" ? ["agy", "antigravity"] : [engine];
  for (const folder of (process.env.PATH || "").split(delimiter)) {
    for (const name of names) {
      const path = join(
        folder,
        name + (process.platform === "win32" ? ".exe" : ""),
      );
      if (existsSync(path) && statSync(path).isFile())
        return wrap(path, "PATH");
    }
    const file = nativePackage(join(folder, "node_modules"), engine);
    if (file) return wrap(file, "Installed npm package");
  }
  const native =
    engine === "antigravity"
      ? [
          join(process.env.LOCALAPPDATA || homedir(), "agy", "bin", "agy.exe"),
          join(homedir(), ".local", "bin", "agy"),
        ]
      : [
          join(
            homedir(),
            ".local",
            "bin",
            engine + (process.platform === "win32" ? ".exe" : ""),
          ),
        ];
  for (const path of native)
    if (existsSync(path)) return wrap(path, "Local installation");
  const roots = [
    join(process.env.APPDATA || homedir(), "npm", "node_modules"),
    join(dirname(process.execPath), "node_modules"),
    "/usr/local/lib/node_modules",
    "/opt/homebrew/lib/node_modules",
  ];
  for (const root of roots) {
    const path = nativePackage(root, engine);
    if (path) return wrap(path, "Installed npm package");
  }
  const cache = join(
    process.env.LOCALAPPDATA || join(homedir(), ".npm"),
    process.platform === "win32" ? "npm-cache" : "",
    "_npx",
  );
  for (const dir of entries(cache)
    .map((n) => join(cache, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)) {
    const path = nativePackage(join(dir, "node_modules"), engine);
    if (path) return wrap(path, "npm execution cache");
  }
  return null;
}
export async function initializeCodex(p) {
  await p.request("initialize", {
    clientInfo: { name: "converso", title: "Converso", version: "0.2.0" },
    capabilities: { experimentalApi: true },
  });
  p.send({ method: "initialized", params: {} });
}
export async function initializeClaude(p) {
  const response = p.waitFor(
    (m) =>
      m.type === "control_response" &&
      m.response?.request_id === "converso-init",
  );
  p.send({
    type: "control_request",
    request_id: "converso-init",
    request: { subtype: "initialize", hooks: {} },
  });
  const data = (await response).response;
  if (data.subtype === "error") throw new Error(data.error);
  return data.response;
}
export function parseAntigravityModels(output) {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^([a-z0-9][a-z0-9._-]+)\t+(.+)$/);
    if (!match) return [];
    const effort = match[1].match(/-(low|medium|high|xhigh|max|ultra)$/)?.[1];
    return [
      {
        id: match[1],
        label: match[2],
        resolvedModel: match[1],
        efforts: effort ? [effort] : [],
        defaultEffort: effort || "",
        effortEmbedded: true,
      },
    ];
  });
}
export class EngineCatalog {
  constructor() {
    this.cache = null;
    this.loading = null;
  }
  async list(refresh = false) {
    if (!refresh && this.cache && Date.now() - this.cache.at < 300000)
      return this.cache.engines;
    if (this.loading) return this.loading;
    this.loading = Promise.all(
      Object.keys(engineNames).map((id) => this.discover(id)),
    );
    try {
      const engines = await this.loading;
      this.cache = { at: Date.now(), engines };
      return engines;
    } finally {
      this.loading = null;
    }
  }
  async discover(id) {
    let p;
    const base = {
      id,
      label: engineNames[id],
      installed: false,
      models: [],
      auth: "unknown",
    };
    try {
      const executable = findEngine(id);
      if (!executable)
        return {
          ...base,
          error: "Not installed. Install this CLI, then refresh.",
        };
      Object.assign(base, {
        installed: true,
        source: executable.source,
        executable,
      });
      if (id === "antigravity") {
        base.models = parseAntigravityModels(
          await capture(executable.command, [...executable.args, "models"]),
        );
      } else {
        base.version = (
          await capture(executable.command, [...executable.args, "--version"])
        ).slice(0, 100);
        p = new JsonProcess(executable.command, [
          ...executable.args,
          ...(id === "codex"
            ? ["app-server"]
            : [
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--mcp-config",
                '{"mcpServers":{}}',
              ]),
        ]);
        if (id === "codex") {
          await initializeCodex(p);
          let cursor;
          do {
            const page = await p.request("model/list", {
              limit: 100,
              ...(cursor ? { cursor } : {}),
            });
            base.models.push(
              ...page.data.map((m) => ({
                id: m.model,
                label: m.displayName,
                resolvedModel: m.model,
                efforts: m.supportedReasoningEfforts.map(
                  (e) => e.reasoningEffort,
                ),
                defaultEffort: m.defaultReasoningEffort,
                isDefault: m.isDefault,
              })),
            );
            cursor = page.nextCursor;
          } while (cursor);
          const account = await p
            .request("account/read", { refreshToken: false })
            .catch(() => null);
          if (account)
            base.auth =
              account.account || account.requiresOpenaiAuth === false
                ? "ready"
                : "required";
        } else {
          const info = await initializeClaude(p);
          base.models = (info.models || []).map((m) => ({
            id: m.value,
            label: m.displayName,
            resolvedModel: m.resolvedModel || m.value,
            efforts: m.supportsEffort ? m.supportedEffortLevels || [] : [],
            defaultEffort: "",
          }));
          const auth = await capture(
            executable.command,
            [...executable.args, "auth", "status"],
            {},
            20000,
            true,
          ).catch(() => "");
          try {
            base.auth = JSON.parse(auth).loggedIn ? "ready" : "required";
          } catch {}
        }
      }
      if (!base.models.length)
        base.error =
          "This CLI returned no model catalog. Update or sign in, then refresh.";
      return base;
    } catch (e) {
      return { ...base, error: e.message.slice(0, 1200) };
    } finally {
      await p?.stop();
    }
  }
  async resolve(engine, model, effort) {
    const found = (await this.list()).find((e) => e.id === engine);
    if (!found?.installed || found.error)
      throw new Error(found?.error || "Engine unavailable");
    if (found.auth === "required")
      throw new Error(
        `Sign in to ${found.label} in a terminal, then refresh engines.`,
      );
    const selected = found.models.find((m) => m.id === model);
    if (!selected)
      throw new Error("Choose a model from the installed CLI catalog");
    if (effort && !selected.efforts.includes(effort))
      throw new Error("This model does not support that thinking level");
    return { engine: found, model: selected };
  }
  public(engines) {
    return engines.map(({ executable, ...e }) => e);
  }
}
