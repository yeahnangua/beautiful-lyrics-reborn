// Run against a fresh, isolated container. Never send real Spotify credentials.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const base = process.argv[2] || "http://127.0.0.1:8787";
const request = (path, options) => fetch(new URL(path, base), { signal: AbortSignal.timeout(15000), ...options });
assert.deepEqual(await (await request("/healthz")).json(), { ok: true });
assert.equal((await request("/lyrics/abc")).status, 401);
assert.equal((await request("/auth/lyrics-session", { method: "POST" })).status, 401);
assert.deepEqual(await (await request("/lyrics-policy/abc")).json(), { blocks: [] });
assert.equal((await request("/admin")).status, 200);
assert.equal((await request("/")).status, 200);
assert.equal((await request("/metrics", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ schema: 1, events: [{ kind: "session", version: "dev" }] }) })).status, 204);
const stats = await (await request("/stats")).json();
assert.equal(stats.metrics.available, true);
assert.ok(stats.metrics.client.some(row => row.kind === "session"));
const manifestPath = process.argv[3];
if (!manifestPath) {
  console.log("Server routes verified");
  process.exit(0);
}
const manifest = JSON.parse(readFileSync(manifestPath));
for (const prefix of ["/Release/", "/extension/"]) {
  const latest = await request(prefix + "latest.json");
  assert.equal(latest.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await latest.json(), manifest);
}
for (const file of [manifest, manifest.fullscreen, ...Object.values(manifest.fullscreen.assets)]) {
  const response = await request("/Release/" + file.file);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /immutable/);
  assert.equal(createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"), file.sha256);
}
console.log("Server routes and all current extension assets verified for", manifest.version);
