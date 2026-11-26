import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

// Own the process group/tree. Never invoke a command shell for user input.
export class JsonProcess extends EventEmitter {
  constructor(command, args, options = {}) {
    super();
    this.pending = new Map();
    this.sequence = 0;
    this.stderr = "";
    this.closed = false;
    this.child = spawn(command, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      ...options,
    });
    this.exit = new Promise((resolve) => {
      this.child.once("close", (code) => {
        this.closed = true;
        this.failure(
          new Error(
            `Agent process exited (${code}). ${this.stderr.slice(-2000)}`,
          ),
        );
        resolve(code);
      });
    });
    this.child.on("error", (e) => this.failure(e));
    this.child.stdin.on("error", (e) => this.failure(e));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (s) => {
      this.stderr = (this.stderr + s).slice(-8000);
    });
    let buffer = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (s) => {
      buffer += s;
      if (buffer.length > 4 * 1024 * 1024) {
        this.failure(new Error("Agent output exceeded the protocol limit"));
        void this.stop();
        return;
      }
      let i;
      while ((i = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        let data;
        try {
          data = JSON.parse(line);
        } catch {
          continue;
        }
        const p = this.pending.get(data.id);
        if (p && !data.method) {
          this.pending.delete(data.id);
          data.error
            ? p.reject(new Error(data.error.message))
            : p.resolve(data.result);
        } else this.emit("message", data);
      }
    });
  }
  failure(error) {
    this.lastError = error;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.emit("failure", error);
  }
  send(data) {
    if (this.closed || this.lastError)
      throw this.lastError || new Error("Agent stopped");
    this.child.stdin.write(JSON.stringify(data) + "\n");
  }
  request(method, params = {}, timeout = 30000) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.send({ id, method, params });
      } catch (e) {
        this.pending.get(id).reject(e);
        this.pending.delete(id);
      }
    });
  }
  waitFor(predicate, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off("message", onMessage);
        this.off("failure", onFailure);
      };
      const onMessage = (m) => {
        if (predicate(m)) {
          cleanup();
          resolve(m);
        }
      };
      const onFailure = (e) => {
        cleanup();
        reject(e);
      };
      const timer = setTimeout(
        () => onFailure(new Error("Agent response timed out")),
        timeout,
      );
      this.on("message", onMessage);
      this.on("failure", onFailure);
      if (this.lastError) onFailure(this.lastError);
    });
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      if (this.closed) return;
      const pid = this.child.pid;
      if (!pid) return;
      // Kill while the owned parent is still alive so Windows can find its descendants.
      if (process.platform === "win32") {
        await new Promise((resolve) => {
          const killer = spawn(
            "taskkill.exe",
            ["/PID", String(pid), "/T", "/F"],
            { windowsHide: true, stdio: "ignore" },
          );
          killer.once("error", resolve);
          killer.once("close", resolve);
        });
      } else {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {}
      }
      await Promise.race([this.exit, new Promise((r) => setTimeout(r, 1500))]);
      if (!this.closed) {
        try {
          process.platform === "win32"
            ? this.child.kill("SIGKILL")
            : process.kill(-pid, "SIGKILL");
        } catch {}
        await Promise.race([
          this.exit,
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      }
    })();
    return this.stopping;
  }
}

export async function capture(
  command,
  args,
  options = {},
  timeout = 20000,
  acceptFailure = false,
) {
  const p = new JsonProcess(command, args, options);
  let output = "";
  p.child.stdout.on("data", (s) => {
    output = (output + s).slice(-1024 * 1024);
  });
  const timer = setTimeout(() => void p.stop(), timeout);
  try {
    const code = await p.exit;
    if (code !== 0 && !acceptFailure)
      throw new Error(p.stderr.trim() || `Command exited (${code})`);
    return output.trim();
  } finally {
    clearTimeout(timer);
  }
}
