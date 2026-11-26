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
  $("room-total").textContent = rooms.length;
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
  const human = node("div", undefined, "person human");
  human.append(node("div", "Y", "avatar"));
  const hd = node("div", undefined, "person-info");
  hd.append(
    node("strong", "You"),
    node("small", "Human · leading the conversation"),
  );
  human.append(hd, node("span", "", "dot"));
  $("members").append(human);
  const previous = node("details", undefined, "previous-sessions");
  const departed = state.members.filter(
    (m) =>
      m.leftAt &&
      (!state.participants?.some(
        (p) => p.id === m.id && p.status === "error",
      ) ||
        state.members.some(
          (other) => other.name === m.name && other.joinedAt > m.joinedAt,
        )),
  );
  previous.append(
    node(
      "summary",
      `${departed.length} previous session${departed.length === 1 ? "" : "s"}`,
    ),
  );
  for (const m of state.members) {
    const p = node("div", undefined, "person" + (m.leftAt ? " offline" : ""));
    p.append(node("div", m.name.slice(0, 1), "avatar"));
    const d = node("div", undefined, "person-info");
    const managed = state.participants?.find((p) => p.id === m.id);
    d.append(
      node("strong", m.name),
      node("small", `${m.engine} · ${m.model}${m.leftAt ? " · left" : ""}`),
    );
    if (m.soul) d.append(node("small", `Persona · ${m.soul.filename}`));
    if (managed) {
      d.append(
        node(
          "small",
          `${managed.status === "idle" ? "Ready" : managed.status}${managed.effort ? ` · ${managed.effort} thinking` : ""}`,
          "session-state",
        ),
      );
      if (managed.error)
        d.append(node("small", managed.error, "session-error"));
      if (!["stopped", "error"].includes(managed.status)) {
        const actions = node("div", undefined, "session-actions");
        for (const action of [
          managed.status === "paused" ? "resume" : "pause",
          "stop",
        ]) {
          const button = node(
            "button",
            action === "resume"
              ? "Resume"
              : action === "pause"
                ? "Pause"
                : "Stop",
            "text-button",
          );
          button.title = `${button.textContent} ${m.name}'s session`;
          button.onclick = safely(async () => {
            button.disabled = true;
            const id = roomId,
              generation = loadGeneration;
            await api(`/rooms/${id}/participants/${m.id}/${action}`, {});
            await refresh(id, generation);
          });
          actions.append(button);
        }
        d.append(actions);
      }
    }
    p.append(d, node("span", "", "dot"));
    if (departed.includes(m)) previous.append(p);
    else $("members").append(p);
  }
  if (departed.length) $("members").append(previous);
  renderStick();
  const managed = (state.participants || []).filter(
    (p) => !["stopped", "error", "paused"].includes(p.status),
  );
  const busy = managed.filter((p) =>
    ["starting", "thinking", "queued", "waiting"].includes(p.status),
  );
  $("round-status").textContent = state.room.archived
    ? "Archived · history saved"
    : busy.length
      ? `${busy.length} teammate${busy.length === 1 ? "" : "s"} working · one reply each this round`
      : "Your team responds once per message.";
  $("continue-round").disabled =
    !!busy.length || !managed.length || !!state.room.archived;
  $("add-participant").disabled = $("add-participant-side").disabled =
    !!state.room.archived;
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
      node(
        "p",
        "Add a teammate, then give your team something to think about.",
      ),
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
    drafts.delete(id);
    if (roomId === id && $("message").value === text) $("message").value = "";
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
// Appearance is local to this browser and applies before the first paint.
let theme = "dark";
try {
  theme = localStorage.getItem("converso-theme") || "dark";
} catch {}
function applyTheme() {
  document.documentElement.dataset.theme =
    theme === "system"
      ? matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;
  $("theme-label").textContent =
    `${theme[0].toUpperCase() + theme.slice(1)} appearance`;
  $("theme").title = `Appearance: ${theme}. Click to switch.`;
  $("theme").setAttribute("aria-label", $("theme").title);
}
applyTheme();
$("theme").onclick = () => {
  theme = ["dark", "light", "system"][
    (["dark", "light", "system"].indexOf(theme) + 1) % 3
  ];
  try {
    localStorage.setItem("converso-theme", theme);
  } catch {}
  applyTheme();
};
matchMedia("(prefers-color-scheme: dark)").addEventListener(
  "change",
  applyTheme,
);

let engines = [],
  souls = [],
  selectedEngine = "codex",
  uploadedSoul = null,
  participantRoom,
  catalogLoading = false;
const soulBody = (s) =>
  s.content
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .trimStart()
    .replace(/^# .+\r?\n+/, "")
    .trim();
const selectedSoul = () =>
  uploadedSoul || souls.find((s) => s.id === $("agent-soul").value);
function participantError(text = "") {
  $("participant-error").textContent = text;
  $("participant-error").hidden = !text;
}
async function loadSouls() {
  souls = (await api("/souls")).souls;
  $("soul-total").textContent = souls.length;
  $("agent-soul").replaceChildren(
    new Option("No soul · a fresh perspective", ""),
  );
  for (const collection of [...new Set(souls.map((s) => s.collection))]) {
    const group = node("optgroup");
    group.label = collection;
    for (const s of souls.filter((s) => s.collection === collection))
      group.append(new Option(`${s.name} — ${s.focus}`, s.id));
    $("agent-soul").append(group);
  }
}
function previewSoul() {
  const soul = selectedSoul();
  $("agent-name").disabled = !!soul;
  $("name-note").textContent = soul ? "from this soul" : "optional";
  if (soul) $("agent-name").value = soul.name;
  const name = soul?.name || $("agent-name").value || "A fresh perspective";
  $("preview-name").textContent = name;
  $("preview-avatar").textContent =
    soul?.name?.slice(0, 1) || $("agent-name").value.slice(0, 1) || "?";
  $("preview-focus").textContent =
    soul?.focus ||
    (soul ? "Your custom persona" : "A thoughtful, practical generalist.");
  $("preview-content").textContent = soul
    ? soulBody(soul)
    : "A soul gives your teammate a name, a perspective, and a way of working. It can come from the library or your own Markdown file.";
  $("clear-soul").hidden = !soul;
}
function renderEfforts() {
  const engine = engines.find((e) => e.id === selectedEngine);
  const model = engine?.models.find((m) => m.id === $("agent-model").value);
  $("agent-effort").replaceChildren();
  if (!model?.effortEmbedded)
    $("agent-effort").append(new Option("Model default", ""));
  for (const effort of model?.efforts || [])
    $("agent-effort").append(
      new Option(effort[0].toUpperCase() + effort.slice(1), effort),
    );
  if (!$("agent-effort").options.length)
    $("agent-effort").append(new Option("Managed by this model", ""));
  $("agent-effort").value = model?.defaultEffort || "";
  $("agent-effort").disabled =
    !model?.efforts.length || !!model?.effortEmbedded;
  $("effort-note").textContent = model?.effortEmbedded
    ? "Antigravity includes the thinking level in the model. Choose another model variant to change it."
    : "Available levels come from your installed CLI.";
  $("launch-participant").disabled =
    catalogLoading || !model || !!engine?.error || engine?.auth === "required";
}
function renderEngines() {
  $("engine-options").replaceChildren();
  for (const e of engines) {
    const button = node(
      "button",
      undefined,
      e.id === selectedEngine ? "selected" : "",
    );
    button.type = "button";
    button.setAttribute("aria-pressed", String(e.id === selectedEngine));
    button.append(
      node("strong", e.label),
      node(
        "small",
        !e.installed
          ? "Not installed"
          : e.auth === "required"
            ? "Sign-in needed"
            : e.error
              ? "Needs attention"
              : `${e.models.length} models`,
      ),
    );
    button.disabled = !e.installed;
    button.onclick = () => {
      selectedEngine = e.id;
      participantError();
      renderEngines();
    };
    $("engine-options").append(button);
  }
  const engine = engines.find((e) => e.id === selectedEngine);
  $("engine-note").textContent =
    engine?.error ||
    (engine?.auth === "required"
      ? `Sign in to ${engine.label} in a terminal, then click Refresh. The catalog is available, but this CLI is not signed in.`
      : engine
        ? `${engine.version || engine.label} · ${engine.source}${engine.auth === "unknown" ? " · access checked on launch" : " · signed in"}`
        : "No supported engine is available.");
  $("agent-model").replaceChildren();
  for (const m of engine?.models || [])
    $("agent-model").append(
      new Option(
        `${m.label}${m.resolvedModel !== m.id ? ` · ${m.resolvedModel}` : ""}`,
        m.id,
      ),
    );
  const defaultModel = engine?.models.find((m) => m.isDefault);
  if (defaultModel) $("agent-model").value = defaultModel.id;
  renderEfforts();
}
async function loadEngines(refresh = false) {
  catalogLoading = true;
  $("engine-note").textContent =
    "Discovering installed engines and available models…";
  $("launch-participant").disabled = $("refresh-engines").disabled = true;
  try {
    engines = (await api("/engines", refresh ? {} : undefined)).engines;
    if (!engines.find((e) => e.id === selectedEngine)?.installed)
      selectedEngine = engines.find((e) => e.installed)?.id;
  } finally {
    catalogLoading = false;
    $("refresh-engines").disabled = false;
    renderEngines();
  }
}
async function openParticipant(soulId = "") {
  participantRoom = roomId;
  $("participant-form").reset();
  uploadedSoul = null;
  $("agent-soul").disabled = false;
  $("agent-soul").value = soulId;
  participantError();
  previewSoul();
  $("participant-dialog").showModal();
  try {
    await loadEngines();
  } catch (e) {
    participantError(e.message);
  }
}
$("add-participant").onclick = $("add-participant-side").onclick = safely(() =>
  openParticipant(),
);
$("close-participant").onclick = $("cancel-participant").onclick = () =>
  $("participant-dialog").close();
$("refresh-engines").onclick = async () => {
  try {
    participantError();
    await loadEngines(true);
  } catch (e) {
    participantError(e.message);
  }
};
$("agent-model").onchange = renderEfforts;
$("agent-soul").onchange = () => {
  uploadedSoul = null;
  $("soul-file").value = "";
  $("agent-name").value = "";
  previewSoul();
};
$("agent-name").oninput = previewSoul;
$("clear-soul").onclick = () => {
  uploadedSoul = null;
  $("agent-soul").value = "";
  $("agent-soul").disabled = false;
  $("agent-name").value = "";
  $("soul-file").value = "";
  previewSoul();
};
$("soul-file").onchange = async () => {
  const file = $("soul-file").files[0];
  if (!file) return;
  try {
    if (file.size > 65536)
      throw new Error("Choose a Markdown soul up to 64 KiB.");
    const soul = await api("/souls/parse", {
      filename: file.name,
      content: await file.text(),
    });
    uploadedSoul = soul;
    $("agent-soul").value = "";
    $("agent-soul").disabled = true;
    participantError();
    previewSoul();
  } catch (e) {
    $("soul-file").value = "";
    participantError(e.message);
  }
};
$("participant-form").onsubmit = async (ev) => {
  ev.preventDefault();
  participantError();
  const button = $("launch-participant");
  button.disabled = true;
  button.textContent = "Adding teammate…";
  try {
    const p = await api(`/rooms/${participantRoom}/participants`, {
      engine: selectedEngine,
      model: $("agent-model").value,
      effort: $("agent-effort").value,
      name: $("agent-name").value || undefined,
      ...(uploadedSoul
        ? { soul: uploadedSoul }
        : { soulId: $("agent-soul").value || undefined }),
    });
    $("participant-dialog").close();
    toast(`${p.name} is connecting. Send a message when your team is ready.`);
    if (roomId === participantRoom) await refresh(roomId, loadGeneration);
  } catch (e) {
    participantError(e.message);
  } finally {
    button.textContent = "Add teammate ↗";
    renderEfforts();
  }
};
$("continue-round").onclick = safely(async () => {
  $("continue-round").disabled = true;
  await api(`/rooms/${roomId}/continue`, {});
  await refresh(roomId, loadGeneration);
});
function renderLibrary() {
  const query = $("soul-search").value.toLowerCase();
  $("library-grid").replaceChildren();
  for (const s of souls.filter((s) =>
    `${s.name} ${s.focus} ${s.collection} ${s.content}`
      .toLowerCase()
      .includes(query),
  )) {
    const card = node("article", undefined, "soul-card"),
      top = node("div", undefined, "soul-card-top"),
      name = node("div");
    name.append(node("h3", s.name), node("small", s.collection));
    top.append(node("div", s.name[0], "avatar"), name);
    const body = soulBody(s),
      details = node("details");
    details.append(node("summary", "Read the soul"), node("div", body));
    card.append(
      top,
      node("h4", s.focus),
      node("p", body.split(/\n\s*\n/)[0]),
      details,
    );
    if (roomId && !state?.room.archived) {
      const use = node("button", `Add ${s.name} to this room`);
      use.onclick = safely(async () => {
        $("library-dialog").close();
        await openParticipant(s.id);
      });
      card.append(use);
    }
    $("library-grid").append(card);
  }
  if (!$("library-grid").children.length)
    $("library-grid").append(
      node("p", "No souls match that search.", "aside-note"),
    );
}
$("soul-library").onclick = () => {
  $("soul-search").value = "";
  renderLibrary();
  $("library-dialog").showModal();
};
$("close-library").onclick = () => $("library-dialog").close();
$("soul-search").oninput = renderLibrary;
setInterval(renderStick, 1000);
setInterval(() => lobby().catch(() => {}), 10000);
safely(async () => {
  token = (await api("/bootstrap")).token;
  await loadSouls();
  await select();
})();
