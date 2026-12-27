import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isReleaseFile } from "../../Extension/Tasks/ReleaseFiles.mjs";

const directory = process.env.RELEASE_DIR || "../Extension/Builds/Release";
const manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
const files = new Map();
for (const name of readdirSync(directory)) {
  if (name === "latest.json" || name === "beautiful-lyrics-reborn.mjs") continue;
  if (!isReleaseFile(name)) throw Error("Unexpected release file: " + name);
  const digest = createHash("sha256").update(readFileSync(join(directory, name))).digest("hex");
  if (!name.includes("." + digest.slice(0, 16) + ".")) throw Error("Invalid asset hash: " + name);
  files.set(name, digest);
}
for (const entry of [manifest, manifest.fullscreen, ...Object.values(manifest.fullscreen.assets ?? {})]) {
  if (!files.has(entry.file) || files.get(entry.file) !== entry.sha256) {
    throw Error("Missing or invalid " + entry.file + ". Run node Extension/Tasks/PrepareRelease.mjs from the repository root.");
  }
}
console.log("Verified", files.size, "release assets for", manifest.version);
