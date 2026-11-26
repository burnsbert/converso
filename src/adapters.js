import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonProcess } from "./process.js";
import { initializeCodex, initializeClaude } from "./engines.js";

export class AgentSession {
  constructor(config) {
    this.config = config;
    this.stopped = false;
  }
  async start() {
    const c = this.config;
    const bridge = {
      command: process.execPath,
      args: [fileURLToPath(new URL("./bound-mcp.js", import.meta.url))],
      env: { CONVERSO_BINDING: c.bindingPath },
    };
    let args;
    if (c.engine === "codex") args = ["app-server"];
    else if (c.engine === "claude")
      args = [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        c.model,
        ...(c.effort ? ["--effort", c.effort] : []),
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: { converso_session: bridge } }),
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        "mcp__converso_session__*",
        "--append-system-prompt",
        c.instructions,
      ];
    else {
      mkdirSync(join(c.workspace, ".agents"), { recursive: true });
      writeFileSync(
        join(c.workspace, ".agents", "mcp_config.json"),
        JSON.stringify({ mcpServers: { converso_session: bridge } }, null, 2),
      );
      args = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        c.model,
        "--mode",
        "accept-edits",
        "--settings",
        JSON.stringify({ permissions: { allow: ["mcp(converso_session/*)"] } }),
        "--disable-slash-commands",
      ];
    }
    if (this.stopped) throw new Error("Session stopped");
    this.p = new JsonProcess(
      c.executable.command,
      [...c.executable.args, ...args],
      { cwd: c.workspace },
    );
    this.p.on("message", (m) => {
      if (this.stopped || this.p.closed || this.p.lastError) return;
      // No hidden approval UI: deny unsupported interactive requests explicitly.
      if (c.engine === "codex" && m.id != null && m.method) {
        if (/requestApproval$/.test(m.method))
          this.p.send({ id: m.id, result: { decision: "decline" } });
        else
          this.p.send({
            id: m.id,
            error: {
              code: -32601,
              message:
                "Interactive input is unavailable in this managed session",
            },
          });
      } else if (c.engine === "claude" && m.type === "control_request") {
        this.p.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: m.request_id,
            response: {
              behavior: "deny",
              message:
                "Interactive approval is unavailable in this managed session",
            },
          },
        });
      }
    });
    if (c.engine === "codex") {
      await initializeCodex(this.p);
      const r = await this.p.request("thread/start", {
        model: c.model,
        cwd: c.workspace,
        approvalPolicy: "never",
        sandbox: "read-only",
        developerInstructions: c.instructions,
        config: {
          "mcp_servers.converso_session": {
            ...bridge,
            enabled: true,
            default_tools_approval_mode: "approve",
          },
        },
      });
      this.sessionId = r.thread.id;
    } else if (c.engine === "claude") await initializeClaude(this.p);
  }
  async turn(text) {
    const { engine, model, effort, instructions } = this.config;
    if (this.stopped) throw new Error("Session stopped");
    if (engine === "codex") {
      let reply = "";
      const listener = (m) => {
        if (
          m.method === "item/completed" &&
          m.params?.item?.type === "agentMessage"
        ) {
          const item = m.params.item;
          if (!item.phase || item.phase === "final_answer") reply = item.text;
        }
      };
      this.p.on("message", listener);
      const done = this.p.waitFor(
        (m) =>
          m.method === "turn/completed" &&
          m.params?.threadId === this.sessionId,
        600000,
      );
      // Attach immediately: a process exit may precede the request response.
      done.catch(() => {});
      try {
        const started = await this.p.request("turn/start", {
          threadId: this.sessionId,
          model,
          ...(effort ? { effort } : {}),
          input: [{ type: "text", text }],
        });
        this.turnId = started.turn.id;
        const result = (await done).params.turn;
        if (result.status !== "completed")
          throw new Error(result.error?.message || `Turn ${result.status}`);
        return reply;
      } finally {
        this.p.off("message", listener);
      }
    }
    const done = this.p.waitFor(
      (m) => m.type === "result" || m.event === "result",
      600000,
    );
    this.p.send(
      engine === "claude"
        ? { type: "user", message: { role: "user", content: text } }
        : { event: "user", message: { content: `${instructions}\n\n${text}` } },
    );
    const envelope = await done;
    const result = engine === "antigravity" ? envelope.result : envelope;
    if (!result || typeof result !== "object")
      throw new Error("Malformed agent result envelope");
    this.sessionId =
      result.session_id || result.conversation_id || this.sessionId;
    if (result.is_error || (result.status && result.status !== "SUCCESS"))
      throw new Error(
        result.error || result.result || `Agent result: ${result.status}`,
      );
    const reply = engine === "antigravity" ? result.response : result.result;
    if (typeof reply !== "string")
      throw new Error("Agent completed without a text response");
    return reply;
  }
  async stop() {
    this.stopped = true;
    await this.p?.stop();
  }
}
