import { DatabaseSync } from "node:sqlite";
import { randomUUID, randomBytes } from "node:crypto";
import {
  mkdirSync,
  lstatSync,
  existsSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { EventEmitter } from "node:events";
import { fileUrl } from "./config.js";
import { parseSoul } from "./soul.js";

export const secret = () => randomBytes(32).toString("hex");
export function fail(status, message, details) {
  const e = new Error(message);
  e.status = status;
  e.details = details;
  throw e;
}
export function string(value, field, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    fail(400, `${field} must be nonempty text, at most ${max} characters`);
  return value.trim();
}
export function artifactPath(value) {
  const path = string(value, "path", 240);
  if (
    !/^[a-z0-9_./-]+$/.test(path) ||
    path
      .split("/")
      .some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          p.endsWith(".") ||
          /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p),
      )
  )
    fail(
      400,
      "Use a lowercase relative path with letters, digits, dot, dash or underscore; no traversal or device names",
    );
  return path;
}
const names = [
  "Alex",
  "Bailey",
  "Charlie",
  "Drew",
  "Elliot",
  "Frank",
  "Grace",
  "Harper",
  "Iris",
  "Jamie",
  "Kai",
  "Lucy",
  "Morgan",
  "Noah",
  "Olive",
  "Parker",
  "Quinn",
  "Riley",
  "Sam",
  "Taylor",
  "Uma",
  "Violet",
  "Wren",
  "Zoe",
];
export class Store extends EventEmitter {
  constructor(root, options = {}) {
    super();
    this.setMaxListeners(0);
    this.root = root;
    this.now = options.now || Date.now;
    this.stickMs = options.stickMs ?? 120000;
    this.presenceMs = options.presenceMs ?? 60000;
    this.leaseMs = options.leaseMs ?? 300000;
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(join(root, "converso.sqlite"));
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    const version = this.db.prepare("PRAGMA user_version").get().user_version;
    if (version > 3) {
      this.db.close();
      throw new Error("Database is newer than this Converso version");
    }
    if (version === 1) {
      this.db.exec(`
        PRAGMA foreign_keys=OFF;
        BEGIN IMMEDIATE;
        CREATE TABLE members_v2(id TEXT PRIMARY KEY,roomId TEXT NOT NULL REFERENCES rooms(id),name TEXT NOT NULL COLLATE NOCASE,engine TEXT NOT NULL,model TEXT NOT NULL,secret TEXT NOT NULL UNIQUE,joinedAt INTEGER NOT NULL,lastSeen INTEGER NOT NULL,leftAt INTEGER);
        INSERT INTO members_v2 SELECT * FROM members;
        DROP TABLE members;
        ALTER TABLE members_v2 RENAME TO members;
        PRAGMA user_version=2;
        COMMIT;
        PRAGMA foreign_keys=ON;
      `);
    }
    this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,title TEXT NOT NULL,purpose TEXT NOT NULL,createdAt INTEGER NOT NULL,archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY,roomId TEXT NOT NULL REFERENCES rooms(id),name TEXT NOT NULL COLLATE NOCASE,engine TEXT NOT NULL,model TEXT NOT NULL,secret TEXT NOT NULL UNIQUE,joinedAt INTEGER NOT NULL,lastSeen INTEGER NOT NULL,leftAt INTEGER);
      CREATE INDEX IF NOT EXISTS members_room ON members(roomId);
      CREATE UNIQUE INDEX IF NOT EXISTS members_active_name ON members(roomId,name) WHERE leftAt IS NULL;
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,roomId TEXT NOT NULL REFERENCES rooms(id),type TEXT NOT NULL,payload TEXT NOT NULL,createdAt INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_room ON events(roomId,id);
      CREATE TABLE IF NOT EXISTS sticks(roomId TEXT PRIMARY KEY REFERENCES rooms(id),memberId TEXT NOT NULL REFERENCES members(id),token TEXT NOT NULL,expiresAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases(roomId TEXT NOT NULL REFERENCES rooms(id),path TEXT NOT NULL,memberId TEXT NOT NULL REFERENCES members(id),token TEXT NOT NULL,expiresAt INTEGER NOT NULL,PRIMARY KEY(roomId,path));
      CREATE TABLE IF NOT EXISTS artifacts(roomId TEXT NOT NULL REFERENCES rooms(id),path TEXT NOT NULL,content BLOB,version INTEGER NOT NULL,mime TEXT NOT NULL,updatedBy TEXT NOT NULL,updatedAt INTEGER NOT NULL,PRIMARY KEY(roomId,path));
      CREATE TABLE IF NOT EXISTS requests(memberId TEXT NOT NULL,key TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(memberId,key));
      CREATE TABLE IF NOT EXISTS souls(memberId TEXT PRIMARY KEY REFERENCES members(id),filename TEXT NOT NULL,content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS participants(id TEXT PRIMARY KEY REFERENCES members(id),roomId TEXT NOT NULL REFERENCES rooms(id),data TEXT NOT NULL);
      PRAGMA user_version=3;
      COMMIT;
    `);
    this.tx(() => {
      for (const m of this.all("SELECT * FROM members WHERE leftAt IS NULL"))
        this.leave(m.id, "server restarted");
      this.db.exec("DELETE FROM sticks; DELETE FROM leases;");
    });
    for (const a of this.all("SELECT * FROM artifacts")) this.materialize(a);
  }
  get(sql, ...args) {
    return this.db.prepare(sql).get(...args);
  }
  all(sql, ...args) {
    return this.db.prepare(sql).all(...args);
  }
  run(sql, ...args) {
    return this.db.prepare(sql).run(...args);
  }
  tx(fn) {
    if (this.pending) return fn();
    this.pending = [];
    this.db.exec("BEGIN IMMEDIATE");
    let result, events;
    try {
      result = fn();
      this.db.exec("COMMIT");
      events = this.pending;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.pending = null;
    }
    for (const e of events) this.emit("event", e);
    return result;
  }
  event(roomId, type, payload) {
    const createdAt = this.now();
    const { lastInsertRowid } = this.run(
      "INSERT INTO events(roomId,type,payload,createdAt) VALUES(?,?,?,?)",
      roomId,
      type,
      JSON.stringify(payload),
      createdAt,
    );
    const e = { id: Number(lastInsertRowid), roomId, type, payload, createdAt };
    if (this.pending) this.pending.push(e);
    else this.emit("event", e);
    return e;
  }
  room(id) {
    return (
      this.get("SELECT * FROM rooms WHERE id=?", id) ||
      fail(404, "Room not found")
    );
  }
  roomDir(id) {
    this.room(id);
    return join(this.root, "rooms", id);
  }
  list() {
    return this.all(
      `SELECT r.*, (SELECT COUNT(*) FROM members m WHERE m.roomId=r.id AND m.leftAt IS NULL) AS activeCount, COALESCE((SELECT MAX(createdAt) FROM events e WHERE e.roomId=r.id),r.createdAt) AS activityAt FROM rooms r ORDER BY activityAt DESC`,
    );
  }
  create(input) {
    const id = randomUUID();
    const title = string(input.title, "title", 120);
    const purpose = input.purpose
      ? string(input.purpose, "purpose", 2000)
      : "Share ideas, ask for help, and collaborate.";
    return this.tx(() => {
      this.run(
        "INSERT INTO rooms(id,title,purpose,createdAt) VALUES(?,?,?,?)",
        id,
        title,
        purpose,
        this.now(),
      );
      mkdirSync(join(this.roomDir(id), "artifacts"), { recursive: true });
      this.event(id, "room.created", { title, purpose });
      return this.snapshot(id);
    });
  }
  publicMember(m) {
    const { secret: _, ...publicFields } = m;
    return {
      ...publicFields,
      soul:
        this.get("SELECT filename FROM souls WHERE memberId=?", m.id) || null,
    };
  }
  join(roomId, input) {
    this.sweep();
    if (this.room(roomId).archived)
      fail(409, "Room is archived; reopen it before joining");
    const engine = string(input.engine, "engine", 80),
      model = string(input.model, "model", 120);
    let soul = null;
    if (input.soul) {
      try {
        soul = parseSoul(input.soul.content, input.soul.filename);
      } catch (e) {
        fail(400, e.message);
      }
    }
    let name = soul?.name || input.name;
    if (name) {
      name = string(name, "name", 40);
      if (!/^\p{L}[\p{L}\p{M}'-]*$/u.test(name))
        fail(400, "Name must be a first name using letters");
    } else {
      const available = names.filter(
        (n) =>
          !this.get(
            "SELECT id FROM members WHERE roomId=? AND name=? AND leftAt IS NULL",
            roomId,
            n,
          ),
      );
      name =
        available[Math.floor(Math.random() * available.length)] ||
        `Alex${randomUUID()
          .replaceAll("-", "")
          .slice(0, 8)
          .replace(/[0-9]/g, (n) => String.fromCharCode(97 + Number(n)))}`;
    }
    if (
      this.all(
        "SELECT name FROM members WHERE roomId=? AND leftAt IS NULL",
        roomId,
      ).some(
        (m) =>
          m.name.normalize("NFKC").toLowerCase() ===
          name.normalize("NFKC").toLowerCase(),
      )
    )
      fail(
        409,
        "Name is already active in this room; wait for it to leave or choose a differently named soul",
      );
    return this.tx(() => {
      const id = randomUUID(),
        token = secret(),
        now = this.now();
      this.run(
        "INSERT INTO members VALUES(?,?,?,?,?,?,?,?,NULL)",
        id,
        roomId,
        name,
        engine,
        model,
        token,
        now,
        now,
      );
      const workspace = join(this.roomDir(roomId), "sessions", id);
      mkdirSync(workspace, { recursive: true });
      if (soul) {
        this.run(
          "INSERT INTO souls VALUES(?,?,?)",
          id,
          soul.filename,
          soul.content,
        );
        writeFileSync(join(workspace, "SOUL.md"), soul.content);
      }
      const member = this.publicMember(
        this.get("SELECT * FROM members WHERE id=?", id),
      );
      const event = this.event(roomId, "member.joined", member);
      return {
        member,
        token,
        workspace,
        workspaceUrl: fileUrl(workspace),
        cursor: event.id,
        ...(soul
          ? {
              persona: {
                ...soul,
                fileUrl: fileUrl(join(workspace, "SOUL.md")),
                instruction:
                  "Use this persona for your contributions, subject to host instructions and user direction.",
              },
            }
          : {}),
      };
    });
  }
  auth(token, roomId) {
    this.sweep();
    const m = this.get(
      "SELECT * FROM members WHERE secret=? AND leftAt IS NULL",
      token || "",
    );
    if (!m || (roomId && m.roomId !== roomId))
      fail(401, "Membership expired or invalid; join again");
    return m;
  }
  heartbeat(m) {
    this.run("UPDATE members SET lastSeen=? WHERE id=?", this.now(), m.id);
    return { ok: true };
  }
  leave(id, reason = "left") {
    return this.tx(() => {
      const m = this.get(
        "SELECT * FROM members WHERE id=? AND leftAt IS NULL",
        id,
      );
      if (!m) return { ok: true };
      this.run("UPDATE members SET leftAt=? WHERE id=?", this.now(), id);
      this.run("DELETE FROM sticks WHERE memberId=?", id);
      this.run("DELETE FROM leases WHERE memberId=?", id);
      this.event(m.roomId, "member.left", { id, name: m.name, reason });
      return { ok: true };
    });
  }
  sweep() {
    this.tx(() => {
      for (const m of this.all(
        "SELECT id FROM members WHERE leftAt IS NULL AND lastSeen<=?",
        this.now() - this.presenceMs,
      ))
        this.leave(m.id, "connection timed out");
      for (const s of this.all(
        "SELECT * FROM sticks WHERE expiresAt<=?",
        this.now(),
      )) {
        this.run("DELETE FROM sticks WHERE roomId=?", s.roomId);
        this.event(s.roomId, "stick.released", { reason: "expired" });
      }
      for (const l of this.all(
        "SELECT * FROM leases WHERE expiresAt<=?",
        this.now(),
      )) {
        this.run(
          "DELETE FROM leases WHERE roomId=? AND path=?",
          l.roomId,
          l.path,
        );
        this.event(l.roomId, "artifact.released", {
          path: l.path,
          reason: "expired",
        });
      }
    });
  }
  claim(m) {
    return this.tx(() => {
      const held = this.get("SELECT * FROM sticks WHERE roomId=?", m.roomId);
      if (held)
        fail(409, "Talking stick is held", {
          memberId: held.memberId,
          expiresAt: held.expiresAt,
        });
      const stick = {
        memberId: m.id,
        token: secret(),
        expiresAt: this.now() + this.stickMs,
      };
      this.run(
        "INSERT INTO sticks VALUES(?,?,?,?)",
        m.roomId,
        m.id,
        stick.token,
        stick.expiresAt,
      );
      this.event(m.roomId, "stick.claimed", {
        memberId: m.id,
        expiresAt: stick.expiresAt,
      });
      return stick;
    });
  }
  checkStick(m, token) {
    const held = this.get("SELECT * FROM sticks WHERE roomId=?", m.roomId);
    if (
      !held ||
      held.memberId !== m.id ||
      held.token !== token ||
      held.expiresAt <= this.now()
    )
      fail(409, "A current talking-stick token is required");
  }
  release(m, token) {
    return this.tx(() => {
      this.checkStick(m, token);
      this.run("DELETE FROM sticks WHERE roomId=?", m.roomId);
      this.event(m.roomId, "stick.released", { reason: "released" });
      return { ok: true };
    });
  }
  speak(m, input) {
    const text = string(input.text, "text", 65536),
      key = string(input.requestId, "requestId", 100);
    return this.tx(() => {
      const previous = this.get(
        "SELECT result FROM requests WHERE memberId=? AND key=?",
        m.id,
        key,
      );
      if (previous) return JSON.parse(previous.result);
      this.checkStick(m, input.token);
      const result = this.event(m.roomId, "message", {
        author: { id: m.id, name: m.name, engine: m.engine, model: m.model },
        text,
      });
      this.run("DELETE FROM sticks WHERE roomId=?", m.roomId);
      this.event(m.roomId, "stick.released", { reason: "message sent" });
      this.run(
        "INSERT INTO requests VALUES(?,?,?)",
        m.id,
        key,
        JSON.stringify(result),
      );
      return result;
    });
  }
  human(roomId, text) {
    this.room(roomId);
    return this.tx(() =>
      this.event(roomId, "message", {
        author: { name: "You", engine: "Human", model: "" },
        text: string(text, "text", 65536),
      }),
    );
  }
  history(roomId, after = 0, limit = 200) {
    this.room(roomId);
    if (!Number.isSafeInteger(after) || after < 0)
      fail(400, "Invalid event cursor");
    const rows = this.all(
      "SELECT * FROM events WHERE roomId=? AND id>? ORDER BY id LIMIT ?",
      roomId,
      after,
      limit + 1,
    );
    const events = rows
      .slice(0, limit)
      .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
    return {
      events,
      cursor: events.at(-1)?.id ?? after,
      hasMore: rows.length > limit,
    };
  }
  snapshot(roomId) {
    this.sweep();
    const room = this.room(roomId),
      folder = this.roomDir(roomId);
    return {
      room,
      folder,
      folderUrl: fileUrl(folder),
      members: this.all(
        "SELECT * FROM members WHERE roomId=? ORDER BY joinedAt",
        roomId,
      ).map((m) => this.publicMember(m)),
      stick:
        this.get(
          "SELECT memberId,expiresAt FROM sticks WHERE roomId=?",
          roomId,
        ) || null,
      leases: this.all(
        "SELECT path,memberId,expiresAt FROM leases WHERE roomId=?",
        roomId,
      ),
      artifacts: this.all(
        "SELECT path,version,mime,length(content) AS size,updatedBy,updatedAt FROM artifacts WHERE roomId=? AND content IS NOT NULL ORDER BY path",
        roomId,
      ),
      cursor: this.get(
        "SELECT COALESCE(MAX(id),0) AS id FROM events WHERE roomId=?",
        roomId,
      ).id,
    };
  }
  archive(roomId, archived) {
    this.room(roomId);
    return this.tx(() => {
      if (
        archived &&
        this.get(
          "SELECT id FROM members WHERE roomId=? AND leftAt IS NULL",
          roomId,
        )
      )
        fail(409, "Wait for participants to leave before archiving");
      this.run(
        "UPDATE rooms SET archived=? WHERE id=?",
        archived ? 1 : 0,
        roomId,
      );
      this.event(roomId, "room.updated", { archived: !!archived });
      return { ok: true };
    });
  }
  claimArtifact(m, path) {
    path = artifactPath(path);
    return this.tx(() => {
      const held = this.get(
        "SELECT * FROM leases WHERE roomId=? AND path=?",
        m.roomId,
        path,
      );
      if (held)
        fail(409, "Artifact is claimed", {
          memberId: held.memberId,
          expiresAt: held.expiresAt,
        });
      const lease = {
        path,
        token: secret(),
        expiresAt: this.now() + this.leaseMs,
        version:
          this.get(
            "SELECT version FROM artifacts WHERE roomId=? AND path=?",
            m.roomId,
            path,
          )?.version ?? 0,
      };
      this.run(
        "INSERT INTO leases VALUES(?,?,?,?,?)",
        m.roomId,
        path,
        m.id,
        lease.token,
        lease.expiresAt,
      );
      this.event(m.roomId, "artifact.claimed", {
        path,
        memberId: m.id,
        expiresAt: lease.expiresAt,
      });
      return lease;
    });
  }
  checkLease(m, path, token) {
    const l = this.get(
      "SELECT * FROM leases WHERE roomId=? AND path=?",
      m.roomId,
      path,
    );
    if (
      !l ||
      l.memberId !== m.id ||
      l.token !== token ||
      l.expiresAt <= this.now()
    )
      fail(409, "A current artifact lease is required");
    return l;
  }
  lease(m, input, renew) {
    const path = artifactPath(input.path);
    return this.tx(() => {
      this.checkLease(m, path, input.token);
      if (renew)
        this.run(
          "UPDATE leases SET expiresAt=? WHERE roomId=? AND path=?",
          this.now() + this.leaseMs,
          m.roomId,
          path,
        );
      else
        this.run(
          "DELETE FROM leases WHERE roomId=? AND path=?",
          m.roomId,
          path,
        );
      this.event(m.roomId, renew ? "artifact.renewed" : "artifact.released", {
        path,
      });
      return { ok: true, expiresAt: renew ? this.now() + this.leaseMs : null };
    });
  }
  readArtifact(roomId, path) {
    this.room(roomId);
    path = artifactPath(path);
    return (
      this.get(
        "SELECT * FROM artifacts WHERE roomId=? AND path=? AND content IS NOT NULL",
        roomId,
        path,
      ) || fail(404, "Artifact not found")
    );
  }
  publish(m, input, deleting = false) {
    const path = artifactPath(input.path);
    let bytes = null;
    if (!deleting) {
      if (typeof input.content !== "string") fail(400, "content is required");
      if (input.encoding && !["utf8", "base64"].includes(input.encoding))
        fail(400, "encoding must be utf8 or base64");
      bytes = Buffer.from(
        input.content,
        input.encoding === "base64" ? "base64" : "utf8",
      );
      if (bytes.length > 10 * 1024 * 1024) fail(413, "Artifact exceeds 10 MiB");
    }
    this.safeTarget(m.roomId, path);
    const result = this.tx(() => {
      this.checkLease(m, path, input.token);
      if (!deleting) {
        const collision = this.all(
          "SELECT path FROM artifacts WHERE roomId=? AND content IS NOT NULL",
          m.roomId,
        ).find(
          (a) =>
            a.path !== path &&
            (a.path.startsWith(path + "/") || path.startsWith(a.path + "/")),
        );
        if (collision)
          fail(409, "Artifact conflicts with an existing file/directory", {
            path: collision.path,
          });
      }
      const old = this.get(
        "SELECT version FROM artifacts WHERE roomId=? AND path=?",
        m.roomId,
        path,
      );
      if (input.version !== (old?.version ?? 0))
        fail(409, "Artifact version changed", { version: old?.version ?? 0 });
      const version = (old?.version ?? 0) + 1,
        now = this.now();
      const mime = deleting
        ? "application/octet-stream"
        : string(input.mime || "text/plain", "mime", 120);
      this.run(
        "INSERT INTO artifacts VALUES(?,?,?,?,?,?,?) ON CONFLICT(roomId,path) DO UPDATE SET content=excluded.content,version=excluded.version,mime=excluded.mime,updatedBy=excluded.updatedBy,updatedAt=excluded.updatedAt",
        m.roomId,
        path,
        bytes,
        version,
        mime,
        m.id,
        now,
      );
      this.run("DELETE FROM leases WHERE roomId=? AND path=?", m.roomId, path);
      this.event(
        m.roomId,
        deleting ? "artifact.deleted" : "artifact.published",
        { path, version, memberId: m.id },
      );
      return { path, version, deleted: deleting };
    });
    try {
      this.materialize(
        this.get(
          "SELECT * FROM artifacts WHERE roomId=? AND path=?",
          m.roomId,
          path,
        ),
      );
    } catch (e) {
      result.materializationWarning = `Saved in database; disk copy failed: ${e.message}`;
    }
    return result;
  }
  safeTarget(roomId, path) {
    const base = join(this.root, "rooms", roomId, "artifacts");
    const segments = ["rooms", roomId, "artifacts", ...path.split("/")];
    let current = this.root;
    if (lstatSync(current).isSymbolicLink())
      fail(400, "Data root must not be a symlink");
    for (const segment of segments) {
      current = join(current, segment);
      if (existsSync(current) && lstatSync(current).isSymbolicLink())
        fail(400, "Symlinks are not allowed in managed artifact paths");
    }
    return join(base, ...path.split("/"));
  }
  materialize(a) {
    const target = this.safeTarget(a.roomId, a.path);
    if (a.content === null) {
      if (existsSync(target)) unlinkSync(target);
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    const temp = join(dirname(target), `.converso-${randomUUID()}.tmp`);
    writeFileSync(temp, a.content, { flag: "wx" });
    try {
      renameSync(temp, target);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
  close() {
    this.db.close();
  }
}
