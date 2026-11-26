// Deterministic native protocol fixture; never invokes a model.
const readline = require("node:readline");
const engine = process.argv[2];
const send = (value) => {
  const line = JSON.stringify(value) + "\n";
  process.stdout.write(line.slice(0, 7));
  process.stdout.write(line.slice(7));
};
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (engine === "codex") {
    if (m.method === "initialize") send({ id: m.id, result: {} });
    if (m.method === "thread/start")
      send({ id: m.id, result: { thread: { id: "thread-" + process.pid } } });
    if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "turn" } } });
      send({
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Do not publish this commentary.",
          },
        },
      });
      send({
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Native codex final reply",
          },
        },
      });
      send({
        method: "turn/completed",
        params: {
          threadId: m.params.threadId,
          turn: { id: "turn", status: "completed" },
        },
      });
    }
  } else if (engine === "claude") {
    if (m.type === "control_request")
      send({
        type: "control_response",
        response: {
          request_id: m.request_id,
          subtype: "success",
          response: { models: [] },
        },
      });
    if (m.type === "user")
      send({
        type: "result",
        session_id: "claude-" + process.pid,
        result: "Native claude final reply",
        is_error: false,
      });
  } else if (m.event === "user")
    send({
      event: "result",
      result: {
        conversation_id: "agy-" + process.pid,
        status: "SUCCESS",
        response: "Native antigravity final reply",
      },
    });
});
