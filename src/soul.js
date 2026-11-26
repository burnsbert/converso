import { readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function parseSoul(content, filename = "SOUL.md") {
  if (typeof content !== "string" || Buffer.byteLength(content) > 65536)
    throw new Error("SOUL.md must be UTF-8 text up to 64 KiB");
  const front = content
    .replace(/^\uFEFF/, "")
    .match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  let name = front
    ?.match(
      /^(?:first_name|firstName|name):\s*['"]?([^\r\n'"]+)['"]?\s*$/im,
    )?.[1]
    ?.trim();
  name ||= content.match(
    /^(?:\*\*)?(?:First name|Name)(?:\*\*)?:\s*(?:\*\*)?([\p{L}\p{M}'-]+)(?:\*\*)?\s*$/imu,
  )?.[1];
  name ||= content.match(/^#\s+([\p{L}\p{M}'-]+)\s*$/mu)?.[1];
  if (!name || name.length > 40 || !/^\p{L}[\p{L}\p{M}'-]*$/u.test(name))
    throw new Error(
      "SOUL.md needs one first name: YAML first_name: Lucy (or name: Lucy), Name: Lucy, or a # Lucy heading",
    );
  return { name, filename: basename(filename), content };
}
export function loadSoul(path) {
  if (!isAbsolute(path))
    throw new Error("soulPath must be an absolute local path");
  return parseSoul(readFileSync(path, "utf8"), path);
}
export function exampleSouls({ includeContent = false } = {}) {
  const dir = new URL("../souls/", import.meta.url);
  return readdirSync(dir)
    .filter((n) => n.endsWith(".md"))
    .map((filename) => {
      const path = fileURLToPath(new URL(filename, dir)),
        soul = loadSoul(path);
      return {
        id: filename,
        name: soul.name,
        focus: soul.content.match(/^focus: (.+)$/m)?.[1],
        collection:
          soul.content.match(/^collection: (.+)$/m)?.[1] || "Team essentials",
        ...(includeContent ? { content: soul.content } : {}),
        path,
        fileUrl: pathToFileURL(path).href,
      };
    });
}
