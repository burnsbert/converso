import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export const home = resolve(
  process.env.CONVERSO_HOME || join(homedir(), ".converso"),
);
export const port = Number(process.env.CONVERSO_PORT || 4317);
export const baseUrl = `http://127.0.0.1:${port}`;
export const fileUrl = (p) => pathToFileURL(p).href;
export function ensureHome(dir = home) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
export function runtime(dir = home) {
  try {
    return JSON.parse(readFileSync(join(dir, "server.json"), "utf8"));
  } catch {
    return null;
  }
}
export function openTarget(target, folder = false) {
  let command, args;
  if (process.platform === "win32") {
    command = folder ? "explorer.exe" : "rundll32.exe";
    args = folder ? [target] : ["url.dll,FileProtocolHandler", target];
  } else {
    command = process.platform === "darwin" ? "open" : "xdg-open";
    args = [target];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
export async function request(path, body, token, url = baseUrl, method) {
  const response = await fetch(url + path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(35000),
  });
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.error || response.statusText);
    err.status = response.status;
    err.details = data.details;
    throw err;
  }
  return data;
}
