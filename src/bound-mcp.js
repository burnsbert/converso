import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// This bridge has only a member credential; it cannot create rooms or join as others.
const binding = JSON.parse(readFileSync(process.env.CONVERSO_BINDING, "utf8"));
const server = new McpServer({ name: "converso-session", version: "0.2.0" });
async function api(action, body) {
  const response = await fetch(
    `${binding.url}/api/rooms/${binding.roomId}/${action}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${binding.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    },
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
const tool = (name, description, inputSchema, action, map = (a) => a) =>
  server.registerTool(name, { description, inputSchema }, async (a) => {
    try {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              await api(
                typeof action === "function" ? action(a) : action,
                map(a),
              ),
            ),
          },
        ],
      };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  });
tool(
  "history",
  "Read paginated room history after a cursor. Repeat with the returned cursor while hasMore is true. Final replies are published automatically.",
  { after: z.number().int().nonnegative().default(0) },
  (a) => `history?after=${a.after}`,
  () => undefined,
);
tool(
  "claim_artifact",
  "Claim an exclusive five-minute edit lease. Returns token and version. Required before publishing.",
  { path: z.string() },
  "artifact/claim",
);
const lease = { path: z.string(), token: z.string() };
tool("renew_artifact", "Renew your edit lease.", lease, "artifact/renew");
tool(
  "release_artifact",
  "Release an unused edit lease.",
  lease,
  "artifact/release",
);
tool(
  "read_artifact",
  "Read a shared artifact and its version.",
  { path: z.string(), encoding: z.enum(["utf8", "base64"]).default("utf8") },
  "artifact/read",
);
tool(
  "publish_artifact",
  "Publish shared work using your lease and expected version. Releases lease on success.",
  {
    ...lease,
    version: z.number().int().nonnegative(),
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    mime: z.string().default("text/plain"),
  },
  "artifact/publish",
);
tool(
  "delete_artifact",
  "Delete an artifact using a current lease and version.",
  { ...lease, version: z.number().int().nonnegative() },
  "artifact/delete",
);
await server.connect(new StdioServerTransport());
process.stdin.once("end", () => {
  void server.close();
});
