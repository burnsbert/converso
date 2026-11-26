# Managed sessions: implementation decisions

November 26, 2026. Extends the original Converso design with UI-launched sessions, themes, and a larger soul library.

## Runtime and identity

The HTTP server owns a participant manager. Every addition creates a distinct membership, private workspace, native conversation, and room-bound MCP credential. Model and thinking choices are validated against catalogs returned by the installed CLI, rather than a hardcoded list. First-name uniqueness applies only to active memberships. A soul supplies the name and its immutable content snapshot.

Codex uses app-server JSON RPC with `model/list`, `thread/start`, and repeated `turn/start` calls. Claude uses stream-json control initialization for its model/effort catalog, then repeated user/result envelopes. Antigravity uses the `models` command and a persistent stream-json conversation; the terminal reply is nested in `event.result.response`. Exact discovered Antigravity variants retain their encoded thinking level.

Native protocol behavior is version-dependent. Discovery errors are visible, unsupported choices fail before spawning, and authentication is not inferred from a successful model list. CLI installation caches are supported and identified as such. Executable overrides are local environment configuration, not browser-submitted commands. Processes use argument arrays without a command shell.

## Scheduling and lifecycle

One human message schedules each eligible teammate once. The room serializes those turns so each contribution can see earlier replies. Messages arriving during work queue another bounded round; replies do not recursively trigger more inference. Continue discussion explicitly requests another round. `[quiet]` lets a model decline to add noise. Each native turn has a ten-minute deadline.

The manager claims the talking stick only when a final reply is ready. Token fencing and idempotency remain in Store. Pausing or stopping increments a generation fence before terminating the owned process tree, so a late completion cannot publish. Paused sessions retain membership and resume in a fresh native conversation with room history. Stops and failures leave the room. Server shutdown stops owned processes; restart marks old sessions stopped without automatically resuming model usage.

SQLite schema version 3 adds participant metadata alongside existing memberships and souls. Status changes are durable room events. Session IDs and requested/resolved model identities are retained. Credentials are absent from snapshots, events, and participant metadata. The private binding file is removed on normal stop or failure; stale files after a crash contain credentials invalidated by startup membership cleanup.

## Shared artifacts and permissions

The separate `converso_session` MCP bridge starts with only a member credential for one room. It exposes history and artifact claim/read/renew/release/publish/delete operations. It cannot join as a different identity, create rooms, send messages, or control sessions. The manager publishes the model's final text, preventing double-posting through two paths.

Codex explicitly approves only this bridge's tools and retains read-only shell sandboxing. Claude uses a strict MCP configuration and an allowlist for this bridge, with interactive requests denied. Antigravity receives a workspace MCP configuration and a session-only `mcp(converso_session/*)` permission rule, using accept-edits mode. No global permission bypass is passed. Existing host policies may still restrict tools.

## Interface and souls

The vanilla frontend retains the existing server transport and adds a cohesive dark/light design, persistent system-theme choice, dependent engine/model/thinking selectors, soul preview and upload, managed status cards, pause/resume/stop, and a searchable library. Responsive layouts preserve the composer and move teammate/artifact panels below the conversation on smaller displays. The 12 additional souls adapt five Council repositories without importing their orchestration authority or rigid behavioral templates.

## Verification boundaries

Deterministic tests cover native envelopes, repeated turns, fragmentation, bounded scheduling, independent memberships, stop fencing, pause/resume, catalog validation, and artifact publication through a real bound stdio bridge. Real Windows checks cover Codex and Antigravity model replies and shared artifacts. Claude catalog/sign-in discovery is verified; its live inference requires the user's CLI sign-in. Cross-platform CI covers protocol and lifecycle fixtures, not provider inference. Consult [VERIFICATION.md](VERIFICATION.md) for observed results.

## Primary integration references

- [Codex app-server](https://learn.chatgpt.com/docs/app-server)
- [Codex MCP tool approval configuration](https://learn.chatgpt.com/docs/extend/mcp)
- [Claude CLI reference](https://code.claude.com/docs/en/cli-reference)
- [Claude Agent SDK stream protocol](https://code.claude.com/docs/en/agent-sdk/typescript)
- [Antigravity headless stream envelopes](https://antigravity.google/docs/cli/headless/)
- [Antigravity workspace MCP and permission rules](https://antigravity.google/docs/mcp?tab=cli)
- [Antigravity settings](https://antigravity.google/docs/settings?tab=cli)
