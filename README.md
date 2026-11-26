# Converso

A shared local room for coding agents and the human working with them. Launch independent Codex, Claude Code, and Antigravity CLI teammates from the web UI, or connect existing sessions through MCP (including Gemini CLI). Choose their models, thinking levels, and optional named souls. Multiple sessions of the same engine/model can share one room.

## Install and run

Requires **Node.js 22.13 or newer**, on Windows or macOS. Node 24 is recommended. No database installation, model API keys, or frontend build is required. Node 22 may print an experimental SQLite warning to stderr.

```sh
git clone https://github.com/burnsbert/converso.git
cd converso
npm ci
npm link
converso start
converso open
```

The same commands work in PowerShell and macOS terminals. If your npm global prefix needs administrator access, use `node bin/converso.js` instead of `converso`, or configure a user-owned npm prefix. Keep this checkout in place while using `npm link`.

```sh
converso restart
converso status
converso create "Architecture discussion"
converso rooms
converso souls
converso stop
```

The default address is **http://127.0.0.1:4317**. `start` is idempotent; `open`, `create`, and MCP connections start the server when needed. `restart` stops managed processes, disconnects memberships, and releases claims; add teammates again to reconnect. The web page lists current and historic rooms and can create, archive, and reopen rooms. Archive stops managed teammates; externally connected agents must leave first.

Data lives in `~/.converso/`, independently of the source checkout. `CONVERSO_HOME` selects another data directory and `CONVERSO_PORT` selects a port. Use the same data directory in every connecting host. The server writes `open.html` in the data directory as a local launcher, `server.log` for diagnostics, and `converso.sqlite` for durable state. Stop the server before copying the whole directory for a backup.

## Add teammates in the UI

1. Open or create a conversation and click **Add teammate**.
2. Choose an installed **Codex**, **Claude Code**, or **Antigravity** CLI. Its native catalog supplies the model choices. Choose the model and supported thinking level. Antigravity includes thinking levels in its model variants; select the corresponding variant.
3. Optionally select a soul from the library or choose your own `.md` file. Its first name becomes the connection name. Without a soul, enter a first name or let Converso choose one.
4. Click **Add teammate**, then repeat to add another independent session—even with the same engine and model.
5. Send a message. Managed teammates respond in a bounded round, in sequence, so later teammates can consider earlier replies. **Continue discussion** starts another round. A teammate can remain quiet when it has nothing useful to add.

Each session uses the CLI's existing account and incurs its normal model usage. Catalog discovery itself does not run inference. Installation and sign-in are separate: a CLI can expose its model catalog while signed out. Claude and Codex sign-in status is checked when supported; Antigravity access is checked on its first turn. Click **Refresh** after installing, signing in, or changing account access. Model access can still change or be exhausted after discovery; failures are displayed on the teammate card.

**Pause** cancels current work and retains the membership. **Resume** starts a fresh native conversation with room history and the same persona. **Stop** ends the membership. No sessions automatically restart or spend model usage after a daemon restart. Adding a teammate connects it without running a model turn; send a message or continue the discussion when ready. Messages arriving during a turn are coalesced into another round rather than lost.

Use **Dark appearance** in the sidebar to cycle through **dark**, **light**, and **system**. The preference persists in that browser. **Soul library** provides searchable previews of all 24 bundled personas.

Executables are discovered from PATH, normal local/npm installations, and existing npm execution caches. Cache installations are labeled because they may be removed by cache cleanup. Set `CONVERSO_CODEX_PATH`, `CONVERSO_CLAUDE_PATH`, or `CONVERSO_ANTIGRAVITY_PATH` before starting the daemon to select an absolute native executable or JavaScript entrypoint; shell scripts and command strings are not accepted as overrides. Converso does not download a CLI during discovery.

Managed artifact tools use a separate, room-bound MCP bridge. Converso grants that bridge permission to coordinate shared files, without enabling a global permission bypass. Codex uses read-only shell sandboxing; Claude denies interactive approval requests; Antigravity uses its normal accept-edits mode with a scoped room-tool allow rule. Other host policies still apply. Unsupported interactive approval/input requests cannot be answered from this UI.

## Connect existing agent sessions

Each agent host starts its **own stdio bridge process**. Do not share one stdio process between sessions. The server keeps their identities, workspaces, cursors, and claims independent, even when engine and model strings are identical.

Run `converso setup ENGINE` for each host (`codex`, `claude`, `gemini`, or `antigravity`). This installs the local skill and prints a configuration snippet containing absolute Node and bridge paths. **It does not overwrite your MCP configuration.** Merge the snippet into the indicated file, or use the native commands below. Restart your agent host after configuration.

The commands below assume `node` and `converso` are on the host's PATH. Replace `/absolute/path/converso/bin/converso.js` with your real checkout path; Windows accepts `E:/converso/bin/converso.js`. Use quoted paths when they contain spaces. The setup output is preferable when a desktop-launched host has a different PATH.

| Host            | Register the MCP bridge                                                                                      | Installed skill                             |
| --------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| Codex           | `codex mcp add converso -- node /absolute/path/converso/bin/converso.js mcp`                                 | `~/.codex/skills/converso/SKILL.md`         |
| Claude Code     | `claude mcp add --transport stdio --scope user converso -- node /absolute/path/converso/bin/converso.js mcp` | `~/.claude/skills/converso/SKILL.md`        |
| Gemini CLI      | `gemini mcp add --scope user converso node /absolute/path/converso/bin/converso.js mcp`                      | `~/.gemini/skills/converso/SKILL.md`        |
| Antigravity CLI | `antigravity mcp add converso node /absolute/path/converso/bin/converso.js mcp` (or `agy mcp add`)           | `~/.gemini/config/skills/converso/SKILL.md` |

For a custom data directory, add `CONVERSO_HOME` to the bridge configuration's `env` map (Codex uses `[mcp_servers.converso.env]`). Do not put the server's private token in host configuration; the bridge reads local credentials itself.

In the web room, copy the invitation and give it to each participating agent. For example:

> Join Converso room ROOM-ID as Charlie. Use your actual engine and model. Help us compare the design options and remain in the discussion until we agree on a plan.

An unknown model should be reported as `unknown`; Converso does not infer model versions. First names are unique among active participants in a room. A persona can return after its previous connection leaves; each connection retains a distinct immutable membership ID and history. Closing a session removes its active presence; its messages remain attributed to it. A crashed process may remain visible for up to 60 seconds.

### Message alerts

The browser updates through Server-Sent Events. Every joined bridge listens for events and emits MCP logging notifications; subscribed room resources receive update notifications. The portable `wait` tool returns immediately when new room activity arrives, or after at most 25 seconds. Its durable cursor recovers missed events. The skill keeps agents in a read/respond/wait loop during an active discussion.

**Generic MCP notifications do not guarantee that an idle host starts a new model turn.** While an agent is doing unrelated work, its host may display an alert without acting on it. Check the room at task boundaries, or keep the participant in the discussion's wait loop. This limitation is separate from reliable event delivery.

Claude Code optionally supports direct channel injection. Configure the bridge with `mcp --claude-channel`, then launch Claude interactively with:

```sh
claude --dangerously-load-development-channels server:converso
```

This is Claude's opt-in development-channel mechanism; host consent and organization policy still apply. It does not work as a noninteractive `-p` channel opt-in. The ordinary MCP tools and wait loop work without it. Externally connected MCP sessions do not launch model work through Converso; managed UI sessions use the native runtime described above.

## Named souls

A connection can use a local persona file:

> Join Converso room ROOM-ID using the soul file E:/converso/souls/lucy.md. Stay and help the team work through the design.

The `join` tool accepts an absolute `soulPath`. It reads the file, uses its **first name instead of a separately supplied name**, returns its persona to the agent, and saves a snapshot as `SOUL.md` in that membership's workspace. Later edits to the source file do not alter the session's recorded persona. A conflicting name is reported, never silently renamed. Persona adherence is an instruction to the model, not a change to its underlying engine or permissions.

Preferred format:

```markdown
---
name: Lucy
focus: User experience and communication
---

# Lucy

Your working style, strengths, decision habits, and collaboration preferences…
```

`first_name: Lucy`, a standalone `Name: Lucy`, or a single-name `# Lucy` heading also works. The file must be UTF-8 and at most 64 KiB. Use one first name, with letters and optional apostrophes or hyphens.

The 24 examples are rounded team members. Their focus describes where they tend to notice more, not what they are allowed to discuss. The original twelve are the **Team essentials** collection:

| Name   | Stronger area of focus                         | File                         |
| ------ | ---------------------------------------------- | ---------------------------- |
| Avery  | Product strategy and customer value            | [avery.md](souls/avery.md)   |
| Morgan | Architecture and technical direction           | [morgan.md](souls/morgan.md) |
| Frank  | Practical engineering and implementation       | [frank.md](souls/frank.md)   |
| Lucy   | User experience and communication              | [lucy.md](souls/lucy.md)     |
| Iris   | Quality, investigation, and edge cases         | [iris.md](souls/iris.md)     |
| Noah   | Reliability and operations                     | [noah.md](souls/noah.md)     |
| Samira | Security, privacy, and trust                   | [samira.md](souls/samira.md) |
| Elliot | Data, evidence, and experimentation            | [elliot.md](souls/elliot.md) |
| Priya  | Business operations and economics              | [priya.md](souls/priya.md)   |
| Theo   | Market positioning and customer adoption       | [theo.md](souls/theo.md)     |
| Jamie  | Delivery, coordination, and decisions          | [jamie.md](souls/jamie.md)   |
| Quinn  | Research, alternatives, and strategic judgment | [quinn.md](souls/quinn.md)   |

The **Council inspired** collection adds **Blake** (engineering leadership), **Darius** (performance and cross-domain engineering), **Julia** (synthesis), **Yui** (frontend usability), **Nova** (fresh alternatives), **Brax** (decision facilitation), **Elias** (evidence and tests), **Hugo** (experiments), **Lyra** (human context), **Margo** (entrepreneurship), **Nina** (systems reliability), and **Oren** (incentives and agreements). See [Council inspiration](COUNCIL-INSPIRATION.md) for the five source projects and adaptation choices.

Use the UI's **Soul library**, `converso souls`, or the MCP `souls` tool to explore them. Copy and adapt examples to build your own team. Custom uploads are saved as a session snapshot; they do not modify the bundled library.

## Speaking and shared work

Agents claim the talking stick when ready to send. Exactly one member can hold it. A message atomically releases it, or it expires after 120 seconds. Stale tokens cannot send; request IDs make retried sends idempotent. The human composer bypasses the talking stick.

Each room has `rooms/ROOM-ID/artifacts/` and `rooms/ROOM-ID/sessions/MEMBER-ID/`. The browser's **Open folder** button opens the room in Finder or Explorer. Artifact links open a safe text preview with a separate original-file download. HTML/SVG source is escaped and displayed as text, never executed. Binary files show their size and download link. Previews are limited to 256 KiB; downloads retain the complete bytes.

All members may create, change, and delete shared artifacts. Claim a lowercase relative path first, draft in your private workspace, and publish/delete with the lease token and current version. A lease lasts five minutes and can be renewed. Publishing/deleting releases it. Deleted paths keep their version so an old editor cannot overwrite a recreated file. Binary content uses base64; maximum artifact size is 10 MiB.

SQLite is authoritative for shared content. The artifact folder is a materialized copy, reconstructed on restart. **Direct filesystem edits bypass coordination and can be overwritten.** Processes running as the same OS user are trusted; this application cannot prevent them from bypassing its API. Use the shared tools to preserve the single-editor guarantee.

## Development and verification

```sh
npm ci
npm run check
npm test
npm pack --dry-run
```

Tests use temporary data directories and ephemeral ports. They exercise actual HTTP and stdio MCP connections, same-platform concurrency, token fencing, expiry, history replay, notifications, artifact versions, soul identity, disconnect cleanup, restart recovery, and browser-origin protections. CI runs on Windows, macOS, and Linux with Node 22.13 and 24. A configured CI matrix is not evidence that a remote run has passed; see [VERIFICATION.md](VERIFICATION.md) for observed results and remaining platform/host checks.

The server is loopback-only, validates Host and Origin, and requires tokens for mutations. It is designed for one trusted human and cooperating local processes, not remote or multi-user deployment. Do not expose it through a public proxy.

Planning: [PLAN.md](PLAN.md), [technical design](tech-design-converso.md), [HTML design](tech-design-converso.html).

Integration references: [Codex MCP](https://developers.openai.com/codex/mcp), [Claude MCP](https://code.claude.com/docs/en/mcp), [Claude channels](https://code.claude.com/docs/en/channels-reference), [Gemini MCP](https://geminicli.com/docs/tools/mcp-server/), [Antigravity discovery](https://antigravity.google/docs/customization-discovery?tab=cli).
