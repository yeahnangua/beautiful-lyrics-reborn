import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createServerApp } from "../src/node/server";
import { createLyricsAuth } from "../src/lyrics-auth";
import { feedbackDatabase, openDatabase } from "../src/node/database";
import { spotifyClientHeaders, spotifyProbeBody } from "./lyrics-auth-fixture";

let data: string, base: string, server: ReturnType<typeof createServerApp>;
const origin = "https://lyrics.example";
const admin = { adminPassword: "local-test", adminSecret: "a".repeat(32) };
const getLyrics = vi.fn(async () => ({
  Type: "Static" as const, Lines: [{ Text: "Test fixture" }],
  Source: { Provider: "netease", Transport: "direct" as const }
}));
const auth = createLyricsAuth(async () => Response.json(spotifyProbeBody));

async function start(extra = {}) {
  server = createServerApp({ data, migrations: "migrations", releases: data, origin, ...admin, ...extra }, { getLyrics }, auth);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing server address");
  base = "http://127.0.0.1:" + address.port;
}
async function stop() {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
}
beforeEach(async () => {
  getLyrics.mockClear();
  data = mkdtempSync(join(tmpdir(), "blr-"));
  await start();
});
afterEach(async () => {
  await stop();
  rmSync(data, { recursive: true, force: true });
});
const call = (path: string, value: unknown, headers = {}, method = "POST") => fetch(base + path, {
  method, headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(value)
});

it("verifies sessions, shares only authenticated fills and retains the session key and statistics after restart", async () => {
  const Authorization = "Bearer fixture";
  const session = await call("/auth/lyrics-session", {}, { Authorization, ...spotifyClientHeaders });
  expect(session.status).toBe(200);
  const headers = { Authorization, "X-Lyrics-Session": (await session.json() as { token: string }).token };
  const lyrics = () => fetch(base + "/lyrics/abc", { headers });
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const original = getLyrics.getMockImplementation()!;
  getLyrics.mockImplementationOnce(async () => { await gate; return original(); });
  const pending = Promise.all([lyrics(), lyrics()]);
  await vi.waitFor(() => expect(getLyrics).toHaveBeenCalledTimes(1));
  ready();
  const [first, second] = await pending;
  expect(first.headers.get("X-Lyrics-Cache")).toBe("miss");
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ Type: "Static", RequestId: expect.any(String) });
  expect((await lyrics()).headers.get("X-Lyrics-Cache")).toBe("hit");
  expect(getLyrics).toHaveBeenCalledTimes(1);
  expect((await fetch(base + "/lyrics/abc")).status).toBe(401);
  expect((await call("/metrics", { schema: 1, events: [{ kind: "session", version: "dev" }] })).status).toBe(204);
  await stop();
  await start();
  const stats = await (await fetch(base + "/stats")).json();
  expect(stats).toMatchObject({ total: 3, static: { count: 3 }, metrics: {
    available: true, client: [{ kind: "session", count: 1 }], origins: [{ count: 1 }],
    cache: expect.arrayContaining([expect.objectContaining({ cache: "hit" })])
  } });
  expect((await lyrics()).status).toBe(200);
  expect(getLyrics).toHaveBeenCalledTimes(2);
});

it("persists reports, source policies and their transaction history across restarts", async () => {
  const snapshot = { Type: "Static", Lines: [{ Text: "Fixture" }] };
  const report = { submissionId: crypto.randomUUID(), track: { id: "xyz", name: "Fixture", artists: ["Artist"] },
    playbackPosition: 0, lyricsOffset: 0, extensionVersion: "5.4.0", fromCache: false, original: snapshot, displayed: snapshot };
  expect((await call("/reports", report)).status).toBe(201);
  const credentials = { password: admin.adminPassword };
  expect((await call("/admin/api/login", credentials, { Origin: base })).status).toBe(403);
  const login = await call("/admin/api/login", credentials);
  expect(login.status).toBe(200);
  const Cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
  const policy = { spotifyId: "xyz", provider: "netease", lyricsType: "Static", enabled: true, reason: "fixture" };
  const update = await call("/admin/api/source-blocks", policy, { Cookie }, "PUT");
  expect(update.status).toBe(200);
  expect(await update.json()).toMatchObject({ history: [expect.objectContaining({ reason: "fixture" })] });
  await stop();
  await start();
  expect((await call("/reports", report)).status).toBe(200);
  expect(await (await fetch(base + "/lyrics-policy/xyz")).json()).toEqual({ blocks: [{ provider: "netease", lyricsType: "Static" }] });
});

it("serves both release URLs and rejects arbitrary files in the same directory", async () => {
  const file = "beautiful-lyrics-reborn." + "a".repeat(16) + ".mjs";
  writeFileSync(join(data, file), "content");
  writeFileSync(join(data, "latest.json"), "{}");
  for (const prefix of ["/Release/", "/extension/"]) {
    const result = await fetch(base + prefix + file);
    expect(result.headers.get("Cache-Control")).toContain("immutable");
    expect(await result.text()).toBe("content");
    expect((await fetch(base + prefix + "latest.json")).headers.get("Cache-Control")).toBe("no-store");
    expect((await fetch(base + prefix + "session.key")).status).toBe(404);
  }
  expect((await fetch(base + "/Release/" + file, { method: "HEAD" })).headers.get("Content-Length")).toBe("7");
  expect((await fetch(base + "/healthz")).status).toBe(200);
});

it("ignores forged forwarding headers by default and enforces the original ingress limits", async () => {
  for (let i = 0; i <= 10; i++) {
    const res = await fetch(base + "/stats", { headers: { "CF-Connecting-IP": "192.0.2." + i, "X-Real-IP": "192.0.2." + i } });
    expect(res.status).toBe(i === 10 ? 429 : 200);
    await res.text();
  }
  expect((await call("/metrics", "x".repeat(17000))).status).toBe(413);
});

it("rolls back an entire failed SQLite batch", async () => {
  const storage = openDatabase(":memory:", "migrations");
  try {
    const db = feedbackDatabase(storage);
    const insert = db.prepare("INSERT INTO admin_sessions VALUES(?,?)").bind("one", 123);
    await expect(db.batch([insert, insert])).rejects.toThrow();
    expect(await db.prepare("SELECT * FROM admin_sessions").first()).toBeNull();
  } finally { storage.close(); }
});
