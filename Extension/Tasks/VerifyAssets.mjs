import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isReleaseFile } from "./ReleaseFiles.mjs";

const directory = process.env.RELEASE_DIR || fileURLToPath(new URL("../Builds/Release/", import.meta.url));
const entries = readdirSync(directory, { withFileTypes: true });
if (entries.some(entry => !entry.isFile())) throw Error("Expected regular release files");
const manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
const loader = readFileSync(join(directory, "beautiful-lyrics-reborn.mjs"), "utf8");
if (!loader.includes(JSON.stringify(manifest))) throw Error("Stable loader and manifest disagree");
const files = new Map();
for (const { name } of entries) {
  if (name === "latest.json" || name === "beautiful-lyrics-reborn.mjs") continue;
  if (!isReleaseFile(name)) throw Error("Unexpected release file: " + name);
  const digest = createHash("sha256").update(readFileSync(join(directory, name))).digest("hex");
  if (!name.includes("." + digest.slice(0, 16) + ".")) throw Error("Invalid asset hash: " + name);
  files.set(name, digest);
}
for (const entry of [manifest, manifest.fullscreen, ...Object.values(manifest.fullscreen.assets ?? {})]) {
  if (!files.has(entry.file) || files.get(entry.file) !== entry.sha256) {
    throw Error("Missing or invalid " + entry.file);
  }
}
console.log("Verified", files.size, "release assets for", manifest.version);
