import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, fail, secret } from "./store.js";
import { home, port as defaultPort, ensureHome, openTarget } from "./config.js";
import { Participants } from "./participants.js";
import { exampleSouls, parseSoul } from "./soul.js";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const types = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
};
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
export async function startServer({
  root = home,
  port = defaultPort,
  storeOptions = {},
  open = openTarget,
  participantOptions = {},
} = {}) {
  ensureHome(root);
  // An OS-backed SQLite lock has no stale PID or stale-directory takeover race.
  // Keep it on a separate database so ordinary state transactions can commit.
  let authority, lockError;
  for (let attempt = 0; attempt < 15; attempt++) {
    const candidate = new DatabaseSync(join(root, "authority.sqlite"));
    try {
      candidate.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
      authority = candidate;
      break;
    } catch (e) {
      candidate.close();
      if (e.errcode !== 5 && e.errcode !== 6) throw e;
      lockError = e;
      // Simultaneous first opens can all hold shared locks while upgrading.
      // Close the losing handle before jittered retries to let a winner emerge.
      await new Promise((resolve) =>
        setTimeout(resolve, 40 + Math.random() * 100),
      );
    }
  }
  if (!authority)
    throw new Error("Converso already owns this data directory", {
      cause: lockError,
    });
  let store;
  try {
    store = new Store(root, storeOptions);
  } catch (e) {
    authority.close();
    throw e;
  }
  const control = secret(),
    browserToken = secret(),
    instance = secret();
  let stopping = false;
  const participants = new Participants(store, participantOptions);
  const streams = new Set();
  let origin;
  const json = (res, status, data) => {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    }
  };
  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      if (req.headers.host !== new URL(origin).host)
        fail(403, "Invalid Host header");
      if (req.headers.origin && req.headers.origin !== origin)
        fail(403, "Cross-origin requests are not allowed");
      const url = new URL(req.url, origin),
        path = url.pathname;
      const token = req.headers.authorization?.replace(/^Bearer /, "");
      const isControl = token === control,
        isBrowser = token === browserToken;
      let body = {};
      if (req.method === "POST") {
        if (!req.headers["content-type"]?.startsWith("application/json"))
          fail(415, "JSON required");
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 15 * 1024 * 1024) fail(413, "Request too large");
          chunks.push(chunk);
        }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          fail(400, "Invalid JSON");
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          fail(400, "JSON object required");
      }
      if (req.method === "GET" && path === "/api/health")
        return json(res, 200, {
          service: "converso",
          version: 1,
          instance,
          pid: process.pid,
        });
      if (req.method === "GET" && path === "/api/bootstrap")
        return json(res, 200, { token: browserToken });
      if (req.method === "GET" && path === "/api/souls")
        return json(res, 200, {
          souls: exampleSouls({ includeContent: true }),
        });
      if (req.method === "POST" && path === "/api/souls/parse") {
        if (!isBrowser && !isControl) fail(401, "Authentication required");
        try {
          return json(res, 200, parseSoul(body.content, body.filename));
        } catch (e) {
          fail(400, e.message);
        }
      }
      if (path === "/api/engines" && ["GET", "POST"].includes(req.method)) {
        if (req.method === "POST" && !isBrowser && !isControl)
          fail(401, "Authentication required");
        const engines = await participants.catalog.list(req.method === "POST");
        return json(res, 200, {
          engines: participants.catalog.public(engines),
        });
      }
      if (req.method === "POST" && path === "/api/shutdown") {
        if (!isControl) fail(401, "Control token required");
        json(res, 200, { ok: true });
        setTimeout(() => close(), 30);
        return;
      }
      if (path === "/api/rooms") {
        if (req.method === "GET") {
          store.sweep();
          return json(res, 200, { rooms: store.list() });
        }
        if (req.method === "POST") {
          if (!isControl && !isBrowser) fail(401, "Authentication required");
          return json(res, 201, store.create(body));
        }
      }
      const match = path.match(/^\/api\/rooms\/([a-f0-9-]{36})(?:\/(.*))?$/);
      if (match) {
        const [, id, action] = match;
        store.room(id);
        if (req.method === "GET") {
          if (!action)
            return json(res, 200, {
              ...store.snapshot(id),
              participants: participants.list(id),
            });
          if (action === "history")
            return json(
              res,
              200,
              store.history(id, Number(url.searchParams.get("after") || 0)),
            );
          if (action === "wait") {
            store.auth(token, id);
            const after = Number(url.searchParams.get("after") || 0);
            const first = store.history(id, after);
            if (first.events.length) return json(res, 200, first);
            const wait = Math.max(
              1,
              Math.min(25000, Number(url.searchParams.get("timeout") || 25000)),
            );
            let timer;
            const cleanup = () => {
              clearTimeout(timer);
              store.off("event", onEvent);
            };
            const finish = () => {
              cleanup();
              json(res, 200, store.history(id, after));
            };
            const onEvent = (e) => {
              if (e.roomId === id) finish();
            };
            store.on("event", onEvent);
            timer = setTimeout(finish, wait);
            res.once("close", cleanup);
            return;
          }
          if (action === "events") {
            let cursor = Number(
              req.headers["last-event-id"] ||
                url.searchParams.get("after") ||
                0,
            );
            store.history(id, cursor, 1);
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              Connection: "keep-alive",
            });
            res.flushHeaders();
            streams.add(res);
            const send = (e) => {
              if (e.id <= cursor || e.roomId !== id) return;
              cursor = e.id;
              if (!res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`)) {
                res.destroy();
              }
            };
            const replay = () => {
              let batch;
              do {
                batch = store.history(id, cursor);
                for (const e of batch.events) {
                  if (res.destroyed) break;
                  send(e);
                }
              } while (batch.hasMore && !res.destroyed);
            };
            replay();
            store.on("event", send);
            const keepAlive = setInterval(() => {
              if (!res.write(": heartbeat\n\n")) res.destroy();
            }, 15000);
            res.once("close", () => {
              clearInterval(keepAlive);
              store.off("event", send);
              streams.delete(res);
            });
            return;
          }
          if (action === "artifact/view") {
            const a = store.readArtifact(id, url.searchParams.get("path"));
            const text =
              a.mime.startsWith("text/") ||
              /\.(md|txt|json|csv|js|ts|py|html|svg|css|yaml|yml|xml)$/i.test(
                a.path,
              );
            const content = text
              ? `<pre>${escapeHtml(Buffer.from(a.content).subarray(0, 262144).toString("utf8"))}</pre>${a.content.length > 262144 ? "<p>Preview limited to 256 KiB. Download the original for the complete file.</p>" : ""}`
              : `<p>Binary artifact · ${a.content.length} bytes. Download the original to open it.</p>`;
            res.setHeader(
              "Content-Security-Policy",
              "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'",
            );
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(a.path)} · Converso</title><link rel="stylesheet" href="/style.css"></head><body class="artifact-preview"><main><a href="/#room=${id}">← Back to conversation</a><h1>${escapeHtml(a.path)}</h1><p>Version ${a.version} · ${a.content.length} bytes · displayed as text, never executed</p><a href="/api/rooms/${id}/artifact?path=${encodeURIComponent(a.path)}" download>Download original</a>${content}</main></body></html>`,
            );
            return;
          }
          if (action === "artifact") {
            const a = store.readArtifact(id, url.searchParams.get("path"));
            res.setHeader(
              "Content-Security-Policy",
              "default-src 'none'; sandbox allow-downloads",
            );
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Disposition": `attachment; filename="${a.path.split("/").at(-1)}"`,
            });
            res.end(Buffer.from(a.content));
            return;
          }
        }
        if (req.method === "POST") {
          if (
            action === "participants" ||
            action === "continue" ||
            action?.startsWith("participants/")
          ) {
            if (!isBrowser && !isControl) fail(401, "Human session required");
            if (action === "participants")
              return json(res, 201, await participants.add(id, body));
            if (action === "continue") {
              if (store.room(id).archived) fail(409, "Reopen this room first");
              participants.queue(id);
              return json(res, 200, { ok: true });
            }
            const controlMatch = action.match(
              /^participants\/([a-f0-9-]{36})\/(stop|pause|resume)$/,
            );
            if (!controlMatch) fail(404, "Unknown session action");
            return json(
              res,
              200,
              await participants.control(id, controlMatch[1], controlMatch[2]),
            );
          }
          if (action === "human") {
            if (!isBrowser && !isControl) fail(401, "Human session required");
            return json(res, 200, store.human(id, body.text));
          }
          if (action === "open-folder") {
            if (!isBrowser && !isControl) fail(401, "Human session required");
            await open(store.roomDir(id), true);
            return json(res, 200, { ok: true });
          }
          if (action === "archive") {
            if (!isBrowser && !isControl) fail(401, "Human session required");
            if (body.archived) await participants.stopRoom(id);
            const result = store.archive(id, !!body.archived);
            return json(res, 200, result);
          }
          if (action === "join") {
            if (!isControl) fail(401, "Local bridge credentials required");
            return json(res, 200, store.join(id, body));
          }
          const m = store.auth(token, id);
          const managed = participants.live.get(m.id);
          if (
            managed &&
            ["paused", "stopped", "error"].includes(managed.data.status)
          )
            fail(409, "Managed session is paused or stopped");
          let result;
          switch (action) {
            case "heartbeat":
              result = store.heartbeat(m);
              break;
            case "leave":
              result = store.leave(m.id);
              break;
            case "claim":
              result = store.claim(m);
              break;
            case "release":
              result = store.release(m, body.token);
              break;
            case "speak":
              result = store.speak(m, body);
              break;
            case "artifact/claim":
              result = store.claimArtifact(m, body.path);
              break;
            case "artifact/renew":
              result = store.lease(m, body, true);
              break;
            case "artifact/release":
              result = store.lease(m, body, false);
              break;
            case "artifact/publish":
              result = store.publish(m, body);
              break;
            case "artifact/delete":
              result = store.publish(m, body, true);
              break;
            case "artifact/read": {
              const a = store.readArtifact(id, body.path);
              result = {
                path: a.path,
                version: a.version,
                mime: a.mime,
                content: Buffer.from(a.content).toString(
                  body.encoding === "base64" ? "base64" : "utf8",
                ),
              };
              break;
            }
            default:
              fail(404, "Unknown operation");
          }
          return json(res, 200, result);
        }
      }
      if (
        req.method === "GET" &&
        ["/", "/app.js", "/theme.js", "/style.css"].includes(path)
      ) {
        const name = path === "/" ? "index.html" : path.slice(1);
        const ext = "." + name.split(".").at(-1);
        res.writeHead(200, { "Content-Type": types[ext] });
        res.end(readFileSync(join(web, name)));
        return;
      }
      fail(404, "Not found");
    } catch (e) {
      if (!res.headersSent)
        json(res, e.status || 500, {
          error: e.status ? e.message : "Internal server error",
          details: e.details,
        });
      else res.destroy();
      if (!e.status) console.error(e);
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (e) {
    await participants.close();
    store.close();
    authority.close();
    throw e;
  }
  origin = `http://127.0.0.1:${server.address().port}`;
  participants.url = origin;
  const runtimePath = join(root, "server.json");
  writeFileSync(
    runtimePath,
    JSON.stringify(
      { pid: process.pid, instance, url: origin, token: control },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  // The launcher contains only a loopback address, never credentials.
  writeFileSync(
    join(root, "open.html"),
    `<!doctype html><meta charset="utf-8"><title>Open Converso</title><meta http-equiv="refresh" content="0;url=${origin}"><a href="${origin}">Open Converso</a>`,
  );
  const sweep = setInterval(() => store.sweep(), 1000);
  let resolveClosed;
  const closed = new Promise((r) => (resolveClosed = r));
  async function close() {
    if (stopping) return closed;
    stopping = true;
    clearInterval(sweep);
    await participants.close();
    for (const m of store.all("SELECT id FROM members WHERE leftAt IS NULL"))
      store.leave(m.id, "server stopped");
    for (const res of streams) res.end();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    store.close();
    if (
      existsSync(runtimePath) &&
      JSON.parse(readFileSync(runtimePath, "utf8")).instance === instance
    )
      rmSync(runtimePath);
    authority.close();
    resolveClosed();
    return closed;
  }
  return {
    server,
    store,
    participants,
    url: origin,
    control,
    browserToken,
    instance,
    close,
    closed,
  };
}
