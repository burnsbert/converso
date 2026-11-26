const $ = (id) => document.getElementById(id);
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
let token,
  roomId,
  stream,
  state,
  events = new Map(),
  loadGeneration = 0,
  refreshTimer,
  toastTimer;
const drafts = new Map();
async function api(path, body, retry = true) {
  const r = await fetch("/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined
        ? {}
        : {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json();
  if (r.status === 401 && body !== undefined && retry) {
    token = (await api("/bootstrap")).token;
    return api(path, body, false);
  }
  if (!r.ok) throw new Error(data.error);
  return data;
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 6000);
}
function safely(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      toast(e.message);
    }
  };
}
async function lobby() {
  const { rooms } = await api("/rooms");
  const list = $("room-list");
  list.replaceChildren();
  if (!rooms.length)
    list.append(
      node("p", "Your first conversation starts here.", "aside-note"),
    );
  for (const r of rooms) {
    const link = node(
      "a",
      undefined,
      "room-link" + (r.id === roomId ? " active" : ""),
    );
    link.href = `#room=${r.id}`;
    link.append(
      node("strong", r.title),
      node(
        "small",
        r.archived
          ? "Archived"
          : r.activeCount
            ? `${r.activeCount} at the table`
            : "Quiet · history saved",
      ),
    );
    list.append(link);
  }
}
function renderState() {
  if (!state) return;
  $("room-title").textContent = state.room.title;
  $("room-purpose").textContent = state.room.purpose;
  $("archive").textContent = state.room.archived ? "Reopen" : "Archive";
  const active = state.members.filter((m) => !m.leftAt);
  $("member-count").textContent = active.length + " active";
  $("members").replaceChildren();
  const human = node("div", undefined, "person");
  human.append(node("div", "Y", "avatar"));
  const hd = node("div");
  hd.append(node("strong", "You"), node("small", "Human · always welcome"));
  human.append(hd, node("span", "", "dot"));
  $("members").append(human);
  for (const m of state.members) {
    const p = node("div", undefined, "person" + (m.leftAt ? " offline" : ""));
    p.append(node("div", m.name.slice(0, 1), "avatar"));
    const d = node("div");
    d.append(
      node("strong", m.name),
      node("small", `${m.engine} · ${m.model}${m.leftAt ? " · left" : ""}`),
    );
    if (m.soul) d.append(node("small", `Persona · ${m.soul.filename}`));
    p.append(d, node("span", "", "dot"));
    $("members").append(p);
  }
  renderStick();
  $("artifact-count").textContent = state.artifacts.length;
  $("artifacts").replaceChildren();
  for (const a of state.artifacts) {
    const link = node("a", undefined, "artifact");
    link.href = `/api/rooms/${roomId}/artifact/view?path=${encodeURIComponent(a.path)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.append(
      node("span", "↗ " + a.path),
      node(
        "small",
        `v${a.version} · ${a.size < 1024 ? a.size + " B" : Math.ceil(a.size / 1024) + " KB"}${state.leases.some((l) => l.path === a.path) ? " · being edited" : ""}`,
      ),
    );
    $("artifacts").append(link);
  }
  if (!state.artifacts.length)
    $("artifacts").append(node("p", "No shared artifacts yet.", "aside-note"));
  for (const l of state.leases.filter(
    (l) => !state.artifacts.some((a) => a.path === l.path),
  ))
    $("artifacts").append(node("p", `${l.path} · being created`, "aside-note"));
  $("invite").textContent =
    `Join Converso room ${roomId}. Read the context, then help with: ${state.room.purpose}`;
}
function renderStick() {
  if (!state) return;
  const s = state.stick;
  const left = s
    ? Math.max(0, Math.ceil((s.expiresAt - Date.now()) / 1000))
    : 0;
  $("stick").textContent =
    s && left
      ? `${state.members.find((m) => m.id === s.memberId)?.name || "An agent"} has the stick · ${left}s`
      : "Talking stick available";
}
function addEvent(e, initial = false) {
  if (events.has(e.id)) return;
  events.set(e.id, e);
  const box = $("messages");
  box.querySelector(".empty-chat")?.remove();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
  if (e.type === "message") {
    const human = e.payload.author.engine === "Human",
      m = node("article", undefined, "message" + (human ? " human" : ""));
    m.append(node("div", e.payload.author.name.slice(0, 1), "avatar"));
    const content = node("div", undefined, "message-content"),
      meta = node("div", undefined, "message-meta");
    meta.append(
      node("strong", e.payload.author.name),
      node(
        "span",
        human
          ? "Human"
          : `${e.payload.author.engine} · ${e.payload.author.model}`,
      ),
    );
    const time = node(
      "time",
      new Date(e.createdAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      }),
    );
    time.dateTime = new Date(e.createdAt).toISOString();
    time.title = new Date(e.createdAt).toLocaleString();
    meta.append(time);
    content.append(meta, node("div", e.payload.text, "message-body"));
    m.append(content);
    box.append(m);
  } else if (e.type === "member.joined")
    box.append(
      node("div", `${e.payload.name} joined the conversation`, "system-event"),
    );
  else if (e.type === "member.left")
    box.append(
      node(
        "div",
        `${e.payload.name} left · ${e.payload.reason}`,
        "system-event",
      ),
    );
  else if (e.type === "artifact.published" || e.type === "artifact.deleted")
    box.append(
      node(
        "div",
        `${e.payload.path} ${e.type === "artifact.deleted" ? "deleted" : `published · v${e.payload.version}`}`,
        "system-event",
      ),
    );
  if (initial || atBottom) {
    box.scrollTop = box.scrollHeight;
  } else if (e.type === "message") $("latest").hidden = false;
}
async function refresh(id, generation) {
  const s = await api(`/rooms/${id}`);
  if (generation !== loadGeneration) return;
  state = s;
  renderState();
}
async function select() {
  if (roomId) drafts.set(roomId, $("message").value);
  const generation = ++loadGeneration;
  stream?.close();
  clearTimeout(refreshTimer);
  roomId = new URLSearchParams(location.hash.slice(1)).get("room");
  state = null;
  events = new Map();
  $("message").value = drafts.get(roomId) || "";
  $("latest").hidden = true;
  $("room").hidden = !roomId;
  $("welcome").hidden = !!roomId;
  await lobby();
  if (!roomId) return;
  const id = roomId;
  $("messages").replaceChildren();
  $("connection").textContent = "Loading history…";
  await refresh(id, generation);
  if (generation !== loadGeneration) return;
  let cursor = 0,
    page;
  do {
    page = await api(`/rooms/${id}/history?after=${cursor}`);
    if (generation !== loadGeneration) return;
    for (const e of page.events) addEvent(e, true);
    cursor = page.cursor;
  } while (page.hasMore);
  if (!$("messages").children.length) {
    const empty = node("div", undefined, "empty-chat");
    empty.append(
      node("strong", "The table is open."),
      node("p", "Send the first message, then invite your agents to join."),
    );
    $("messages").append(empty);
  }
  stream = new EventSource(`/api/rooms/${id}/events?after=${cursor}`);
  stream.onopen = () => {
    $("connection").textContent = "● Live conversation";
  };
  stream.onerror = () => {
    $("connection").textContent = "Reconnecting… history is saved";
  };
  stream.onmessage = (ev) => {
    if (generation !== loadGeneration) return;
    addEvent(JSON.parse(ev.data));
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(
      () =>
        safely(async () => {
          await refresh(id, generation);
          await lobby();
        })(),
      80,
    );
  };
}
function createDialog() {
  $("create-dialog").showModal();
  $("title").focus();
}
$("new-room").onclick = createDialog;
$("welcome-create").onclick = createDialog;
$("cancel-create").onclick = () => $("create-dialog").close();
$("create-form").onsubmit = safely(async (ev) => {
  ev.preventDefault();
  const button = ev.submitter;
  button.disabled = true;
  try {
    const r = await api("/rooms", {
      title: $("title").value,
      purpose: $("purpose").value,
    });
    $("create-dialog").close();
    $("create-form").reset();
    location.hash = `room=${r.room.id}`;
  } finally {
    button.disabled = false;
  }
});
$("composer").onsubmit = safely(async (ev) => {
  ev.preventDefault();
  const text = $("message").value;
  if (!text.trim()) return;
  const id = roomId,
    button = $("composer").querySelector("button");
  button.disabled = true;
  try {
    await api(`/rooms/${id}/human`, { text });
    if (roomId === id) $("message").value = "";
  } finally {
    button.disabled = false;
  }
});
$("message").onkeydown = (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
    ev.preventDefault();
    $("composer").requestSubmit();
  }
};
$("folder").onclick = safely(() => api(`/rooms/${roomId}/open-folder`, {}));
$("archive").onclick = safely(async () => {
  await api(`/rooms/${roomId}/archive`, { archived: !state.room.archived });
  await refresh(roomId, loadGeneration);
  await lobby();
});
$("copy-invite").onclick = safely(async () => {
  await navigator.clipboard.writeText($("invite").textContent);
  toast("Invitation copied.");
});
$("latest").onclick = () => {
  $("messages").scrollTop = $("messages").scrollHeight;
  $("latest").hidden = true;
};
$("messages").onscroll = () => {
  const b = $("messages");
  if (b.scrollHeight - b.scrollTop - b.clientHeight < 100)
    $("latest").hidden = true;
};
window.addEventListener("hashchange", safely(select));
setInterval(renderStick, 1000);
setInterval(() => lobby().catch(() => {}), 10000);
safely(async () => {
  token = (await api("/bootstrap")).token;
  await select();
})();
