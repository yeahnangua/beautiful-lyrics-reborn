import { lyricsAuthFixture } from "./lyrics-auth-fixture";
const auth = await lyricsAuthFixture("PRIVATE");
const tokenAuth = await lyricsAuthFixture();
import { readFile, readdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { Miniflare } from "miniflare";
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { feedbackResponse } from "../src/feedback";
import { cleanupFeedback, loadDiagnostics, hashLyrics } from "../src/diagnostics";
import { createWorker, type WorkerEnv } from "../src/index";
import type { RequestDiagnostics, BeautifulLyrics } from "../src/types";
import { reviewAutomaticBlock } from "../src/source-blocks";
import { loadSourcePolicy } from "../src/source-policy";
import type { LyricsService } from "../src/service";
import { unpackOrigin } from "../src/origin-storage";

let mf: Miniflare;
let db: D1Database;
let env: WorkerEnv;
const base = "https://lyrics.test";
const original: BeautifulLyrics = { Type: "Static", Lines: [{ Text: "  lyric <script>alert(1)</script>  " }] };
const providerLyrics = (): BeautifulLyrics => ({ ...structuredClone(original), Source: { Provider: "netease", Transport: "direct" } });
function payload(extra: Record<string, unknown> = {}) {
  return { submissionId: crypto.randomUUID(), track: { id: "track", name: "Song", artists: ["Artist"] },
    playbackPosition: 10, lyricsOffset: .2, extensionVersion: "5.2.2", fromCache: false, original, displayed: original, ...extra };
}
function record(extra: Partial<RequestDiagnostics> = {}): RequestDiagnostics {
  return { id: crypto.randomUUID(), track: { id: "track", name: "Song", artists: ["Artist"] },
    startedAt: new Date().toISOString(), durationMs: 12, outcome: "success",
    source: { Provider: "netease", Transport: "direct", TrackId: "123" }, attempts: [{ provider: "netease direct", stage: "syllable", startedAt: new Date().toISOString(), durationMs: 10, outcome: "success", retries: 0, upstream: [] }], ...extra };
}
async function call(path: string, method = "GET", data?: unknown, cookie?: string) {
  const headers: Record<string, string> = { "CF-Connecting-IP": "127.0.0.1" };
  if (method !== "GET") { headers["Content-Type"] = "application/json"; headers.Origin = base; }
  if (cookie) headers.Cookie = cookie;
  return (await feedbackResponse(new Request(base + path, { method, headers, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) }), env))!;
}
async function login() {
  const response = await call("/admin/api/login", "POST", { password: env.ADMIN_PASSWORD });
  expect(response.status).toBe(200);
  return response.headers.get("Set-Cookie")!.split(";")[0]!;
}
function seedDiagnostics(log: RequestDiagnostics) {
  return db.prepare(`INSERT INTO lyric_requests(id,created_at,spotify_id,song,artists,provider,outcome,data)
    VALUES(?,?,?,?,?,?,?,?)`).bind(log.id, log.startedAt, log.track.id, log.track.name,
    log.track.artists.join(", "), log.source?.Provider ?? "unknown", log.outcome, JSON.stringify(log)).run();
}
function packHistoricalOrigin(log: RequestDiagnostics): string {
  return JSON.stringify({ encoding: "gzip-base64", data: gzipSync(JSON.stringify(log)).toString("base64") });
}
async function saveLegacyDiagnostics(log: RequestDiagnostics) {
  const { attempts, ...summary } = log;
  return db.batch([
    db.prepare(`INSERT INTO lyric_requests(id,created_at,spotify_id,song,artists,provider,outcome,data)
      VALUES(?,?,?,?,?,?,?,?)`).bind(log.id, log.startedAt, log.track.id, log.track.name,
      log.track.artists.join(", "), log.source?.Provider ?? "unknown", log.outcome, JSON.stringify(summary)),
    ...attempts.map((attempt, ordinal) => db.prepare("INSERT INTO provider_attempts(request_id,ordinal,data) VALUES(?,?,?)")
      .bind(log.id, ordinal, JSON.stringify(attempt)))
  ]);
}
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: ["FEEDBACK_DB"], compatibilityDate: "2026-05-22" });
  db = await mf.getD1Database("FEEDBACK_DB") as unknown as D1Database;
  for (const file of (await readdir("migrations")).filter(file => file.endsWith(".sql")).sort()) {
    const migration = await readFile("migrations/" + file, "utf8");
    // D1 exec accepts one statement per line. Preserve SQL semantics when stripping line comments.
    await db.exec(migration.replace(/^\s*--.*$/gm, "").replace(/\n/g, " "));
  }
}, 20000);
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  env = { LYRICS_POLICY_LIMITER: { limit: async () => ({ success: true }) }, REPORT_INGRESS_LIMITER: { limit: async () => ({ success: true }) }, LOGIN_INGRESS_LIMITER: { limit: async () => ({ success: true }) }, ...auth.env, FEEDBACK_DB: db, ADMIN_PASSWORD: "test-password", ADMIN_SESSION_SECRET: "test-session-key-with-at-least-32-bytes" };
  await db.exec("DELETE FROM lyric_origin_runs;");
  await db.batch(["source_block_history", "source_blocks", "lyric_reports", "lyric_requests", "rate_limits", "admin_sessions", "diagnostic_daily_budget"].map(table => db.prepare(`DELETE FROM ${table}`)));
});

describe("source-block administration with real D1", () => {
  it("rejects throttled feedback before reading its body or accessing D1", async () => {
    const prepare = vi.fn(() => { throw Error("D1 must not run"); });
    const text = vi.fn(() => { throw Error("Body must not run"); });
    const request = new Request(base + "/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    Object.defineProperty(request, "body", { get: text });
    const response = await feedbackResponse(request, { FEEDBACK_DB: { prepare } as unknown as D1Database,
      REPORT_INGRESS_LIMITER: { limit: async () => ({ success: false }) } });
    expect(response?.status).toBe(429);
    expect(text).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
  });
  it("indexes expiration cleanup and enabled policy lookups", async () => {
    for (const [sql, index] of [
      ["SELECT key,minute FROM rate_limits WHERE minute<1 LIMIT 1000", "rate_limits_minute"],
      ["SELECT id FROM admin_sessions WHERE expires<1 LIMIT 100", "admin_sessions_expires"],
      ["SELECT provider,lyrics_type FROM source_blocks WHERE spotify_id='track' AND enabled=1", "source_blocks_active"],
    ]) expect((await db.prepare("EXPLAIN QUERY PLAN " + sql).all<{detail:string}>()).results.map(row => row.detail).join(" ")).toContain(index);
  });
  const rule = { spotifyId: "1rutoX4kIkjtKW8OqBNYFP", provider: "qqmusic", lyricsType: "Syllable", enabled: true, reason: "时间不同步" };
  it.each(["betterlyrics", "betterlyrics-qq", "betterlyrics-kugou", "unison"])("accepts feedback-linked blocks and filters for %s", async provider => {
    const cookie = await login();
    const report = await (await call("/reports", "POST", payload({
      track: { id: rule.spotifyId, name: "Song", artists: ["Artist"] },
      source: { Provider: provider, Transport: "direct" },
    }))).json() as { id: string };
    const response = await call("/admin/api/source-blocks", "PUT", { ...rule, provider, lyricsType: "Static", reportId: report.id }, cookie);
    expect(response.status).toBe(200);
    expect(await loadSourcePolicy(db, rule.spotifyId)).toEqual([{ provider, lyricsType: "Static" }]);
    const filtered = await (await call("/admin/api/reports?source=" + provider, "GET", undefined, cookie)).json() as { items: { id: string }[] };
    expect(filtered.items.map(item => item.id)).toEqual([report.id]);
  });
  it("atomically deduplicates concurrent PUTs, audits changes, and keeps feedback status independent", async () => {
    const reportData = payload({ track: { id: rule.spotifyId, name: "Song", artists: ["Artist"] },
      source: { Provider: rule.provider, Transport: "direct" }, original: { Type: "Syllable", StartTime: 0, EndTime: 1, Content: [] } });
    const report = await (await call("/reports", "POST", reportData)).json() as { id: string };
    const cookie = await login();
    const input = { ...rule, reportId: report.id };
    const responses = await Promise.all([call("/admin/api/source-blocks", "PUT", input, cookie), call("/admin/api/source-blocks", "PUT", input, cookie)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const [a, b] = await Promise.all(responses.map(response => response.json() as Promise<any>));
    expect(a.id).toBe(b.id);
    const read = async () => (await call("/admin/api/source-blocks/" + a.id, "GET", undefined, cookie)).json() as Promise<any>;
    expect((await read()).history).toHaveLength(1);
    const updated = await (await call("/admin/api/source-blocks", "PUT", { ...rule, reason: "已确认时间轴错误" }, cookie)).json() as any;
    expect(updated.id).toBe(a.id);expect(updated.reportId).toBe(report.id);expect(updated.history).toHaveLength(2);
    const restored = await (await call("/admin/api/source-blocks", "PUT", { ...rule, enabled: false, reason: "已恢复" }, cookie)).json() as any;
    expect(restored.history).toHaveLength(3);expect(restored.enabled).toBe(false);
    expect(await loadSourcePolicy(db, rule.spotifyId)).toEqual([]);
    expect((await (await call("/admin/api/reports/" + report.id, "GET", undefined, cookie)).json() as any).status).toBe("pending");
    await db.prepare("UPDATE lyric_reports SET created_at=? WHERE id=?").bind("2020-01-01T00:00:00.000Z", report.id).run();
    await cleanupFeedback(db);
    expect((await read()).history).toHaveLength(3);
    expect((await read()).reportId).toBe(report.id);
    expect((await call("/admin/api/source-blocks", "PUT", { ...rule, reason: "再次屏蔽" }, cookie)).status).toBe(200);
  });
  it("requires a session and same-origin writes and validates rule fields and report association", async () => {
    expect((await call("/admin/api/source-blocks")).status).toBe(401);
    expect((await call("/admin/api/source-blocks", "PUT", rule)).status).toBe(401);
    const cookie = await login();
    const crossOrigin = new Request(base + "/admin/api/source-blocks", { method: "PUT", headers: { Cookie: cookie, Origin: "https://other.test", "Content-Type": "application/json" }, body: JSON.stringify(rule) });
    expect((await feedbackResponse(crossOrigin, env))!.status).toBe(403);
    for (const extra of [{ spotifyId: "bad/id" }, { spotifyId: "a".repeat(101) }, { provider: "unknown" }, { lyricsType: "word" }, { enabled: 1 }, { reason: "a".repeat(2001) }, { reportId: "bad" }]) {
      expect((await call("/admin/api/source-blocks", "PUT", { ...rule, ...extra }, cookie)).status).toBe(400);
    }
    expect((await call("/admin/api/source-blocks", "PUT", { ...rule, reportId: crypto.randomUUID() }, cookie)).status).toBe(404);
    const report = await (await call("/reports", "POST", payload())).json() as { id: string };
    expect((await call("/admin/api/source-blocks", "PUT", { ...rule, reportId: report.id }, cookie)).status).toBe(400);
    expect((await call("/admin/api/source-blocks", "DELETE", {}, cookie)).status).toBe(405);
  });
  it("paginates and filters rules by track, provider, type and enabled state", async () => {
    const cookie = await login();
    await db.batch(Array.from({ length: 53 }, (_, index) => db.prepare(`INSERT INTO source_blocks
      (id,spotify_id,provider,lyrics_type,enabled,reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
      .bind(crypto.randomUUID(), "track" + index, "qqmusic", "Syllable", 1, "", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")));
    await call("/admin/api/source-blocks", "PUT", { ...rule, enabled: false }, cookie);
    const first = await (await call("/admin/api/source-blocks?source=qqmusic&lyricsType=Syllable&enabled=true", "GET", undefined, cookie)).json() as any;
    expect(first.items).toHaveLength(50);expect(first.nextCursor).toBeTruthy();
    const second = await (await call("/admin/api/source-blocks?enabled=true&cursor=" + encodeURIComponent(first.nextCursor), "GET", undefined, cookie)).json() as any;
    expect(second.items).toHaveLength(3);expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(53);
    const filtered = await (await call("/admin/api/source-blocks?spotifyId=" + rule.spotifyId + "&enabled=false", "GET", undefined, cookie)).json() as any;
    expect(filtered.items).toHaveLength(1);expect(filtered.items[0]).toMatchObject({ ...rule, enabled: false });
  });
  it("serves enabled policy pairs without notes and rejects lyrics when policy cannot be read", async () => {
    const cookie = await login();
    await call("/admin/api/source-blocks", "PUT", rule, cookie);
    await call("/admin/api/source-blocks", "PUT", { ...rule, lyricsType: "Line", enabled: false }, cookie);
    const getLyrics = vi.fn<LyricsService["getLyrics"]>(async () => providerLyrics());
    const handler = createWorker({ getLyrics });
    const fetch = (path: string) => handler.fetch!(new Request(base + path, { headers: { ...tokenAuth.headers } }), env, {} as ExecutionContext) as Promise<Response>;
    const response = await fetch("/lyrics-policy/" + rule.spotifyId);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ blocks: [{ provider: "qqmusic", lyricsType: "Syllable" }] });
    expect((await fetch("/lyrics-policy/bad%2Fid")).status).toBe(400);
    expect((await fetch("/lyrics/" + rule.spotifyId)).status).toBe(200);
    expect(getLyrics.mock.calls[0]?.[4]).toMatchObject({ sourceBlocks: [{ provider: "qqmusic", lyricsType: "Syllable" }] });
    expect((await fetch("/lyrics/otherTrack")).status).toBe(200);
    expect(getLyrics.mock.calls[1]?.[4]).toMatchObject({ sourceBlocks: [] });
    env.FEEDBACK_DB = { prepare: () => { throw Error("PRIVATE DATABASE ERROR"); } } as unknown as D1Database;
    expect((await fetch("/lyrics-policy/" + rule.spotifyId)).status).toBe(503);
    expect((await fetch("/lyrics/" + rule.spotifyId)).status).toBe(503);
    expect(getLyrics).toHaveBeenCalledTimes(2);
    env = {};
    expect((await fetch("/lyrics-policy/" + rule.spotifyId)).status).toBe(503);
  });
});

describe("automatic feedback with real local D1", () => {
  async function capture(trackId = "track") {
    const worker = createWorker({ getLyrics: async () => providerLyrics() });
    const response = await worker.fetch(new Request(base + "/lyrics/" + trackId, { headers: auth.headers }),
      env, {} as ExecutionContext);
    const lyrics = await response.json() as BeautifulLyrics;
    const { ReportToken: reportToken, RequestId: requestId, RetrievedAt: retrievedAt, LyricsHash: lyricsHash } = lyrics;
    expect(reportToken).toBeTruthy();
    return { ...payload(), track: { id: trackId, name: "Song", artists: [] }, category: "timing", source: lyrics.Source,
      requestId, retrievedAt, lyricsHash, reportToken };
  }
  async function submit(input: Record<string, unknown>) {
    const result = await call("/reports", "POST", input);
    expect(result.ok).toBe(true);
    return await result.json() as { id: string; action: string };
  }
  it("deduplicates concurrent reports, supports protected undo and rejects a stale undo", async () => {
    const input = await capture();
    const cookie = await login();
    const second = { ...input, submissionId: crypto.randomUUID() };
    const receipts = await Promise.all([submit(input), submit(second)]);
    expect(receipts.map(item => item.action).sort()).toEqual(["already_blocked", "blocked"]);
    expect(await submit(input)).toEqual(receipts[0]);
    const activation = receipts.find(item => item.action === "blocked")!.id;
    const inbox = await (await call("/admin/api/reports", "GET", undefined, cookie)).json() as any;
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ reportCount: 2, autoBlockId: activation, status: "resolved" });
    expect(await db.prepare("SELECT count(*) n FROM auto_block_events").first("n")).toBe(1);
    expect(await db.prepare("SELECT count(*) n FROM source_block_history").first("n")).toBe(1);
    expect(await loadSourcePolicy(db, "track")).toEqual([{ provider: "netease", lyricsType: "Static", autoHash: input.lyricsHash }]);
    const url = "/admin/api/reports/" + inbox.items[0].id + "/undo";
    const body = { blockId: activation };
    expect((await call(url, "POST", body)).status).toBe(401);
    const detail = await (await call(url, "POST", body, cookie)).json() as any;
    expect(detail).toMatchObject({ action: "revoked", autoBlockId: null, protectedUntil: expect.any(String) });
    expect(detail.history).toContainEqual(expect.objectContaining({ note: expect.stringContaining("撤销自动屏蔽") }));
    expect(JSON.stringify(detail)).not.toContain(input.reportToken);
    expect(detail.related).toHaveLength(1);
    expect(await loadSourcePolicy(db, "track")).toEqual([]);
    expect((await submit(input)).action).toBe("revoked");
    const protectedReport = await submit({ ...input, submissionId: crypto.randomUUID() });
    expect(protectedReport.action).toBe("protected");
    const protectedDetail = await call("/admin/api/reports/" + protectedReport.id, "GET", undefined, cookie);
    expect(await protectedDetail.json()).toMatchObject({ autoBlockId: null, protectedUntil: detail.protectedUntil });
    await db.prepare("UPDATE source_block_history SET protected_until='2000-01-01' WHERE protected_until IS NOT NULL").run();
    expect((await submit({ ...input, submissionId: crypto.randomUUID() })).action).toBe("blocked");
    expect((await call(url, "POST", body, cookie)).status).toBe(409);
    expect(await loadSourcePolicy(db, "track")).toHaveLength(1);
  });
  it("protects the restored fingerprint when an admin disables an auto rule in the source editor", async () => {
    const input = await capture();
    await submit(input);
    const rule = { spotifyId: "track", provider: "netease", lyricsType: "Static", enabled: false, reason: "reviewed" };
    const response = await call("/admin/api/source-blocks", "PUT", rule, await login());
    expect(await response.json()).toMatchObject({ enabled: false, history: expect.arrayContaining([
      expect.objectContaining({ enabled: false, protectedUntil: expect.any(String) })
    ]) });
    expect((await submit({ ...input, submissionId: crypto.randomUUID() })).action).toBe("protected");
    expect(await loadSourcePolicy(db, "track")).toEqual([]);
  });
  it("only activates the report that fits the remaining daily capacity", async () => {
    const day = "reports:" + new Date().toISOString().slice(0, 10);
    await db.prepare("INSERT INTO diagnostic_daily_budget(day,count) VALUES(?,499)").bind(day).run();
    const inputs = await Promise.all([capture("first"), capture("second")]);
    const responses = await Promise.all(inputs.map(input => call("/reports", "POST", input)));
    expect(responses.map(response => response.status).sort()).toEqual([201, 429]);
    const limited = responses.find(response => response.status === 429)!;
    expect(await limited.json()).toMatchObject({ code: "daily_limit" });
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    const accepted = inputs[responses.findIndex(response => response.status === 201)]!;
    expect((await submit(accepted)).action).toBe("blocked");
    expect(await db.prepare("SELECT count FROM diagnostic_daily_budget WHERE day=?").bind(day).first("count")).toBe(500);
    for (const table of ["lyric_reports", "report_snapshots", "source_blocks", "auto_block_events"]) {
      expect(await db.prepare("SELECT count(*) n FROM " + table).first("n")).toBe(1);
    }
  });
  it.each([
    { dimension: "token", limit: 5, ageHours: 0 },
    { dimension: "network", limit: 10, ageHours: 0 },
    { dimension: "network", limit: 20, ageHours: 2 },
    { dimension: "site", limit: 200, ageHours: 2 }
  ])("limits $dimension after $limit activations and still saves feedback", async ({ dimension, limit, ageHours }) => {
    const first = await submit(await capture("seed"));
    const created = new Date(Date.now() - ageHours * 3600_000).toISOString();
    // Fill the rolling window from a real activation, isolating the key being tested.
    await db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO lyric_reports(id,submission_id,created_at,spotify_id,song,artists,provider,category,data)
      SELECT 'prior'||n,'prior'||n,?,'song'||n,'Song','','netease','lyrics','{}' FROM seq`).bind(limit, created).run();
    await db.prepare(`INSERT INTO auto_block_events(report_id,created_at,spotify_id,token_key,network_key)
      SELECT r.id,r.created_at,r.spotify_id,CASE WHEN ?='token' THEN e.token_key ELSE r.id END,
        CASE WHEN ?='network' THEN e.network_key ELSE r.id END FROM lyric_reports r
      JOIN auto_block_events e ON e.report_id=? WHERE r.id LIKE 'prior%'`).bind(dimension, dimension, first.id).run();
    await db.prepare("DELETE FROM auto_block_events WHERE report_id=?").bind(first.id).run();
    const input = await capture();
    expect((await submit(input)).action).toBe("limited");
    expect(await loadSourcePolicy(db, "track")).toHaveLength(0);
    expect(await db.prepare("SELECT count(*) n FROM auto_block_events").first("n")).toBe(limit);
    const expired = new Date(Date.now() - (ageHours ? 25 : 2) * 3600_000).toISOString();
    await db.prepare("UPDATE auto_block_events SET created_at=?").bind(expired).run();
    expect((await submit({ ...input, submissionId: crypto.randomUUID() })).action).toBe("blocked");
  });
  it("keeps reports from a cached response after its 30-day proof expires", async () => {
    const input = await capture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(input.retrievedAt!) + 30 * 86400_000 + 1);
    try {
      expect((await submit(input)).action).toBe("recorded");
      expect(await loadSourcePolicy(db, "track")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
  it("stores legacy, mismatched and display-only reports without activating a rule", async () => {
    const input = await capture();
    for (const extra of [{ reportToken: undefined }, { category: "display" }, { lyricsHash: "a".repeat(64) },
      { source: { Provider: "spotify", Transport: "direct" } }, { requestId: crypto.randomUUID() }]) {
      expect((await submit({ ...input, submissionId: crypto.randomUUID(), ...extra })).action).toBe("recorded");
    }
    expect(await loadSourcePolicy(db, "track")).toEqual([]);
  });
  it("charges rolling quotas only for newly activated rules and preserves manual decisions", async () => {
    const input = await capture();
    const cookie = await login();
    const { id } = await submit(input);
    const manual = { spotifyId: "track", provider: "netease", lyricsType: "Static", enabled: true, reason: "manual" };
    expect((await call("/admin/api/source-blocks", "PUT", manual, cookie)).ok).toBe(true);
    expect((await call("/admin/api/reports/" + id + "/undo", "POST", { blockId: id }, cookie)).status).toBe(409);
    expect((await submit({ ...input, submissionId: crypto.randomUUID() })).action).toBe("recorded");
    expect(await loadSourcePolicy(db, "track")).toEqual([{ provider: "netease", lyricsType: "Static" }]);
    const fresh = await capture("next");
    await db.prepare("UPDATE auto_block_events SET spotify_id='next'").run();
    expect((await submit(fresh)).action).toBe("blocked");
    const other = await capture("other");
    await db.prepare("UPDATE auto_block_events SET spotify_id='other'").run();
    expect((await submit(other)).action).toBe("limited");
    expect(await loadSourcePolicy(db, "other")).toEqual([]);
  });
  it("renews unchanged expired rules and retires updated lyrics with one audit entry per change", async () => {
    await submit(await capture());
    for (const changed of [false, true]) {
      await db.prepare("UPDATE source_blocks SET expires_at='2000-01-01'").run();
      const [due] = await loadSourcePolicy(db, "track");
      expect(due?.reviewDue).toBe(true);
      await Promise.all([reviewAutomaticBlock(db, "track", due!, changed), reviewAutomaticBlock(db, "track", due!, changed)]);
      const policy = await loadSourcePolicy(db, "track");
      expect(policy).toHaveLength(changed ? 0 : 1);
      expect(policy[0]?.reviewDue).toBeUndefined();
    }
    expect(await db.prepare("SELECT count(*) n FROM source_block_history").first("n")).toBe(3);
  });
});

describe("feedback with real local D1", () => {
  it("accepts empty optional fields, preserves snapshots, handles concurrent idempotent retries", async () => {
    const data = payload({ email: "", description: "", category: "" });
    const responses = await Promise.all([call("/reports", "POST", data), call("/reports", "POST", data)]);
    expect(responses.map(response => response.status)).toEqual([201, 201]);
    const ids = await Promise.all(responses.map(response => response.json() as Promise<{ id: string }>));
    expect(ids[0]?.id).toBe(ids[1]?.id);
    const cookie = await login();
    const detail = await (await call("/admin/api/reports/" + ids[0]!.id, "GET", undefined, cookie)).json() as any;
    expect(detail.original).toEqual(original);
    expect(detail.category).toBe("other");
    expect(detail.diagnosticsAvailable).toBe(false);
    const count = await db.prepare("SELECT count(*) AS count FROM report_snapshots").first<{ count: number }>();
    expect(count?.count).toBe(1);
  });
  it.each([{ email: "bad@" }, { email: "a".repeat(255) }, { description: "a".repeat(2001) }, { category: "invalid" }, { submissionId: "invalid" }, { playbackPosition: null }, { original: { Type: "Unknown" } }])("rejects invalid report input %j", async extra => {
    expect((await call("/reports", "POST", payload(extra))).status).toBe(400);
  });
  it("limits streaming body size and IP submission rate, while permitting an idempotent retry", async () => {
    expect((await call("/reports", "POST", payload({ description: "a".repeat(1048576) }))).status).toBe(413);
    const first = payload();
    for (let i = 0; i < 5; i++) expect((await call("/reports", "POST", i === 0 ? first : payload())).status).toBe(201);
    expect((await call("/reports", "POST", payload())).status).toBe(429);
    for (let i = 0; i < 10; i++) expect((await call("/reports", "POST", payload())).status).toBe(429);
    expect((await db.prepare("SELECT count FROM rate_limits").first<{ count: number }>())?.count).toBe(5);
    expect((await call("/reports", "POST", first)).status).toBe(200);
  });
  it("copies historical diagnostics into a report and keeps the copy after cleanup", async () => {
    const log = record();
    await seedDiagnostics(log);
    const response = await call("/reports", "POST", payload({ requestId: log.id, source: log.source }));
    const { id } = await response.json() as { id: string };
    expect(await loadDiagnostics(db, log.id)).toEqual(log);
    const cookie = await login();
    let detail = await (await call("/admin/api/reports/" + id, "GET", undefined, cookie)).json() as any;
    expect(detail.diagnostics).toEqual(log);
    await db.prepare("DELETE FROM lyric_requests WHERE id=?").bind(log.id).run();
    detail = await (await call("/admin/api/reports/" + id, "GET", undefined, cookie)).json() as any;
    expect(detail.diagnostics).toEqual(log);
    expect((await db.prepare("SELECT * FROM provider_attempts").all()).results).toHaveLength(0);
  });
  it("authenticates all admin data, rejects CSRF, expires and revokes sessions", async () => {
    expect((await call("/admin/api/reports")).status).toBe(401);
    const cookie = await login();
    expect(cookie).toContain("__Host-lyrics_admin=");
    expect((await call("/admin/api/requests", "GET", undefined, cookie)).status).toBe(200);
    const hostile = await feedbackResponse(new Request(base + "/admin/api/logout", { method: "POST", headers: { Cookie: cookie, Origin: "https://evil.test" } }), env);
    expect(hostile?.status).toBe(403);
    expect(hostile?.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect((await call("/admin/api/logout", "POST", {}, cookie)).status).toBe(200);
    expect((await call("/admin/api/reports", "GET", undefined, cookie)).status).toBe(401);
    const next = await login();
    await db.prepare("UPDATE admin_sessions SET expires=0").run();
    expect((await call("/admin/api/reports", "GET", undefined, next)).status).toBe(401);
  });
  it("sets secure cookies and rate limits failed login", async () => {
    const response = await call("/admin/api/login", "POST", { password: env.ADMIN_PASSWORD });
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly; Secure; SameSite=Strict");
    for (let i = 0; i < 4; i++) expect((await call("/admin/api/login", "POST", { password: "wrong" })).status).toBe(401);
    expect((await call("/admin/api/login", "POST", { password: "wrong" })).status).toBe(429);
    for (let i = 0; i < 10; i++) expect((await call("/admin/api/login", "POST", { password: "wrong" })).status).toBe(429);
    expect((await db.prepare("SELECT count FROM rate_limits").first<{ count: number }>())?.count).toBe(5);
  });
  it("paginates 50 records without duplicates, applies filters and records processing history", async () => {
    const logs = Array.from({ length: 53 }, () => record({ startedAt: "2026-09-30T01:00:00.000Z" }));
    for (const log of logs) await seedDiagnostics(log);
    const cookie = await login();
    const page = await (await call("/admin/api/requests?q=Artist&source=netease&outcome=success&spotifyId=track", "GET", undefined, cookie)).json() as any;
    expect(page.items).toHaveLength(50);
    const second = await (await call("/admin/api/requests?cursor=" + encodeURIComponent(page.nextCursor), "GET", undefined, cookie)).json() as any;
    expect(second.items).toHaveLength(3);
    expect(new Set([...page.items, ...second.items].map(item => item.id)).size).toBe(53);
    expect((await (await call("/admin/api/requests?from=2026-10-01", "GET", undefined, cookie)).json() as any).items).toEqual([]);
    const { id } = await (await call("/reports", "POST", payload())).json() as { id: string };
    const updated = await (await call("/admin/api/reports/" + id, "PATCH", { status: "resolved", note: "Checked source" }, cookie)).json() as any;
    expect(updated.status).toBe("resolved");
    expect(updated.history).toEqual([expect.objectContaining({ status: "resolved", note: "Checked source" })]);
    const reports = await (await call("/admin/api/reports?status=resolved&category=other&q=Song", "GET", undefined, cookie)).json() as any;
    expect(reports.items[0].id).toBe(id);
    expect((await call("/admin/api/reports/" + id, "PATCH", { status: "bad" }, cookie)).status).toBe(400);
  });
  it("cleans requests older than 14 days and retains recent requests and copied feedback logs", async () => {
    const recent = record({ startedAt: new Date(Date.now() - 13 * 86400_000).toISOString() });
    await seedDiagnostics(recent);
    const old = record({ startedAt: new Date(Date.now() - 15 * 86400_000).toISOString() });
    await seedDiagnostics(old);
    const { id } = await (await call("/reports", "POST", payload({ requestId: old.id }))).json() as { id: string };
    await cleanupFeedback(db);
    expect(await loadDiagnostics(db, old.id)).toBeNull();
    expect(await loadDiagnostics(db, recent.id)).toEqual(recent);
    const report = await db.prepare("SELECT diagnostics FROM lyric_reports WHERE id=?").bind(id).first<{ diagnostics: string }>();
    expect(JSON.parse(report!.diagnostics)).toEqual(old);
    await db.prepare("UPDATE lyric_reports SET created_at=?").bind(new Date(Date.now() - 366 * 86400_000).toISOString()).run();
    await cleanupFeedback(db);
    expect((await db.prepare("SELECT * FROM report_snapshots").all()).results).toEqual([]);
  });
  it("fails explicitly without the policy database without querying lyrics or scheduling a write", async () => {
    delete env.FEEDBACK_DB;
    expect((await call("/reports", "POST", payload())).status).toBe(503);
    const pending: Promise<unknown>[] = [];
    const getLyrics = vi.fn(async () => providerLyrics());
    const handler = createWorker({ getLyrics });
    const response = await handler.fetch!(new Request(base + "/lyrics/track", { headers: { ...auth.headers } }), env, { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "source_policy_unavailable" });
    expect(getLyrics).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
    await Promise.all(pending);
  });
  it("links Workers Logs and preserves both feedback snapshots without persisting request or origin diagnostics", async () => {
    const pending: Promise<unknown>[] = [];
    const batch = vi.fn(db.batch.bind(db));
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    env.FEEDBACK_DB = { prepare: db.prepare.bind(db), batch } as unknown as D1Database;
    const handler = createWorker({ getLyrics: async () => providerLyrics() });
    let requestId: string;
    try {
      const response = await handler.fetch!(new Request(base + "/lyrics/track", { headers: { ...auth.headers } }), env,
        { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext);
      expect(response.status).toBe(200);
      const lyrics = await response.json() as BeautifulLyrics;
      requestId = lyrics.RequestId!;
      await Promise.all(pending);
      expect(batch).not.toHaveBeenCalled();
      expect(logs.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        expect.objectContaining({ event: "lyrics-query", requestId, originRunId: expect.any(String) })
      ]);
    } finally { logs.mockRestore(); }
    const displayed = { Type: "Static", Lines: [{ Text: "the displayed lyrics" }] };
    const submitted = await call("/reports", "POST", payload({ requestId, displayed }));
    expect(submitted.status).toBe(201);
    const { id } = await submitted.json() as { id: string };
    const detail = await call("/admin/api/reports/" + id, "GET", undefined, await login());
    expect(await detail.json()).toMatchObject({ requestId, original, displayed, diagnosticsAvailable: false });
  });
  it("reads both inline and legacy provider attempts", async () => {
    const log = record();
    log.attempts = Array.from({ length: 30 }, () => structuredClone(log.attempts[0]!));
    await seedDiagnostics(log);
    expect(await loadDiagnostics(db, log.id)).toEqual(log);
    expect((await db.prepare("SELECT * FROM provider_attempts").all()).results).toHaveLength(0);
    const legacy = record();
    await saveLegacyDiagnostics(legacy);
    expect(await loadDiagnostics(db, legacy.id)).toEqual(legacy);
    const { id } = await (await call("/reports", "POST", payload({ requestId: legacy.id }))).json() as { id: string };
    expect(JSON.parse((await db.prepare("SELECT diagnostics FROM lyric_reports WHERE id=?").bind(id).first<{ diagnostics: string }>())!.diagnostics)).toEqual(legacy);
  });
  it("uses indexes for historical request ID lookups and time pagination", async () => {
    const log = record();
    const timePlan = await db.prepare("EXPLAIN QUERY PLAN SELECT id FROM lyric_requests ORDER BY created_at DESC,id DESC LIMIT 51").all<{ detail: string }>();
    expect(timePlan.results.map(row => row.detail).join(" ")).toContain("requests_time");
    const idPlan = await db.prepare("EXPLAIN QUERY PLAN SELECT data FROM lyric_requests WHERE id=?").bind(log.id).all<{ detail: string }>();
    expect(idPlan.results.map(row => row.detail).join(" ")).toContain("sqlite_autoindex_lyric_requests_1");
  });
  it("does not rewrite feedback diagnostics to null when its request log is unavailable", async () => {
    const batch = vi.fn(db.batch.bind(db));
    env.FEEDBACK_DB = { prepare: db.prepare.bind(db), batch } as unknown as D1Database;
    expect((await call("/reports", "POST", payload({ requestId: crypto.randomUUID() }))).status).toBe(201);
    expect(batch).toHaveBeenCalledTimes(1);
    const saved = await db.prepare("SELECT diagnostics FROM lyric_reports").first();
    expect(saved).toEqual({ diagnostics: null });
  });
  it("keeps a legacy request until its attempts fit within the daily cleanup limit", async () => {
    const now = Date.now();
    const old = record({ startedAt: new Date(now - 15 * 86400_000).toISOString(), attempts: [] });
    await saveLegacyDiagnostics(old);
    await db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<3004)
      INSERT INTO provider_attempts(request_id,ordinal,data) SELECT ?,n,'{}' FROM ord`).bind(old.id).run();
    await cleanupFeedback(db, now);
    expect(await loadDiagnostics(db, old.id)).toMatchObject({ id: old.id, attempts: Array(5).fill({}) });
    await cleanupFeedback(db, now + 86400_000);
    expect(await loadDiagnostics(db, old.id)).toBeNull();
    expect((await db.prepare("SELECT * FROM provider_attempts").all()).results).toHaveLength(0);
  });
  it("shares the UTC daily cleanup limit across concurrent runs and resumes the next day", async () => {
    const now = Date.now();
    const oldTime = new Date(now - 15 * 86400_000).toISOString();
    const recent = record();
    await saveLegacyDiagnostics(recent);
    const report = await (await call("/reports", "POST", payload({ requestId: recent.id }))).json() as { id: string };
    await db.batch([
      db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<3004)
        INSERT INTO lyric_requests(id,created_at,spotify_id,song,artists,provider,outcome,data)
        SELECT 'expired-'||n,?,'track','Song','Artist','netease','success','{}' FROM ord`).bind(oldTime),
      db.prepare(`INSERT INTO lyric_origin_runs(id,created_at,spotify_id,data)
        SELECT id,created_at,spotify_id,'{}' FROM lyric_requests WHERE created_at=?`).bind(oldTime),
      db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<104)
        INSERT INTO lyric_reports(id,submission_id,created_at,spotify_id,song,artists,provider,category,data)
        SELECT 'expired-'||n,'submission-'||n,?,'track','Song','Artist','netease','other','{}' FROM ord`)
        .bind(new Date(now - 366 * 86400_000).toISOString()),
      db.prepare(`INSERT INTO report_snapshots(report_id,original,displayed)
        SELECT id,'{}','{}' FROM lyric_reports WHERE id LIKE 'expired-%'`),
      db.prepare(`INSERT INTO report_history(id,report_id,created_at,status,note)
        SELECT id,id,created_at,'pending','' FROM lyric_reports WHERE id LIKE 'expired-%'`),
      db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<1004)
        INSERT INTO rate_limits(key,minute,count) SELECT 'expired-'||n,0,1 FROM ord`),
      db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<104)
        INSERT INTO admin_sessions(id,expires) SELECT 'expired-'||n,0 FROM ord`),
      db.prepare("INSERT INTO admin_sessions(id,expires) VALUES('current',?)").bind(now + 2 * 86400_000)
    ]);
    await Promise.all([cleanupFeedback(db, now), cleanupFeedback(db, now)]);
    expect((await db.prepare("SELECT count(*) AS n FROM lyric_requests WHERE created_at=?").bind(oldTime).first<{ n: number }>())?.n).toBe(5);
    expect((await db.prepare("SELECT count(*) AS n FROM lyric_origin_runs").first<{ n: number }>())?.n).toBe(5);
    expect((await db.prepare("SELECT key FROM rate_limits").all()).results).toHaveLength(2);
    await cleanupFeedback(db, now + 86400_000);
    expect(await loadDiagnostics(db, recent.id)).toEqual(recent);
    expect((await db.prepare("SELECT id FROM lyric_requests").all()).results).toEqual([{ id: recent.id }]);
    expect((await db.prepare("SELECT id FROM lyric_origin_runs").all()).results).toEqual([]);
    expect((await db.prepare("SELECT request_id FROM provider_attempts").all()).results).toEqual([{ request_id: recent.id }]);
    for (const [table, column] of [["lyric_reports", "id"], ["report_snapshots", "report_id"]]) {
      expect((await db.prepare(`SELECT ${column} AS id FROM ${table}`).all()).results).toEqual([{ id: report.id }]);
    }
    expect((await db.prepare("SELECT * FROM report_history").all()).results).toHaveLength(0);
    expect((await db.prepare("SELECT key FROM rate_limits").all()).results).toHaveLength(0);
    expect((await db.prepare("SELECT id FROM admin_sessions").all()).results).toEqual([{ id: "current" }]);
  });
  it("keeps completed cleanup batches committed when a later batch fails and resumes on retry", async () => {
    await db.prepare(`WITH RECURSIVE ord(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ord WHERE n<2004)
      INSERT INTO lyric_requests(id,created_at,spotify_id,song,artists,provider,outcome,data)
      SELECT 'expired-'||n,?,'track','Song','Artist','netease','success','{}' FROM ord`)
      .bind(new Date(Date.now() - 15 * 86400_000).toISOString()).run();
    const batch = vi.fn(db.batch.bind(db)).mockImplementationOnce(db.batch.bind(db))
      .mockImplementationOnce(db.batch.bind(db))
      .mockRejectedValueOnce(new Error("database unavailable"));
    const interrupted = { prepare: db.prepare.bind(db), batch } as unknown as D1Database;
    await expect(cleanupFeedback(interrupted)).rejects.toThrow("database unavailable");
    expect((await db.prepare("SELECT count(*) AS n FROM lyric_requests").first<{ n: number }>())?.n).toBe(1005);
    await cleanupFeedback(db);
    expect((await db.prepare("SELECT count(*) AS n FROM lyric_requests").first<{ n: number }>())?.n).toBe(0);
  });
  it.each(["none", "failed", "cancelled"] as const)("logs %s lyric request outcomes without credentials", async outcome => {
    const handler = createWorker({ getLyrics: async () => { if (outcome === "failed") throw Error("PRIVATE token"); return undefined; } });
    const controller = new AbortController();
    if (outcome === "cancelled") controller.abort();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await handler.fetch!(new Request(base + "/lyrics/track?track_name=Song&artist_name=Artist", {
        headers: { ...auth.headers }, signal: controller.signal
      }), env, {} as ExecutionContext);
      expect(response.status).toBe(outcome === "failed" ? 502 : 200);
      const lines = log.mock.calls.map(([line]) => String(line));
      expect(lines.join("\n")).not.toContain("PRIVATE");
      expect(lines.map(line => JSON.parse(line))).toEqual([
        expect.objectContaining({ event: outcome === "cancelled" ? "lyrics-request" : "lyrics-query", outcome })
      ]);
    } finally { log.mockRestore(); }
  });
  it("serves lyrics with only read access to the policy database", async () => {
    const broken = { prepare: () => { throw Error("db offline"); } } as unknown as D1Database;
    env.FEEDBACK_DB = broken;
    expect((await call("/reports", "POST", payload())).status).toBe(503);
    env.FEEDBACK_DB = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async () => { throw Error("diagnostics offline"); }
    } as unknown as D1Database;
    const handler = createWorker({ getLyrics: async () => providerLyrics() });
    const response = await handler.fetch!(new Request(base + "/lyrics/track", { headers: { ...auth.headers } }), env, {} as ExecutionContext);
    expect(response.status).toBe(200);
  });
  it("hashes lyrics and timing independently of provenance", async () => {
    const lyrics = { ...original, Source: { Provider: "spotify", Transport: "direct" as const }, RequestId: crypto.randomUUID() };
    expect(await hashLyrics(lyrics)).toBe(await hashLyrics(original));
    expect(await hashLyrics(original)).not.toBe(await hashLyrics({ Type: "Static", Lines: [{ Text: "different" }] }));
    const line: BeautifulLyrics = { Type: "Line", StartTime: 1, EndTime: 2, Content: [] };
    expect(await hashLyrics(line)).not.toBe(await hashLyrics({ ...line, StartTime: 1.1 }));
  });
  it.each(["packed", "plaintext"])("archives historical %s origin diagnostics with a report", async format => {
    const requestId = crypto.randomUUID(), originId = crypto.randomUUID();
    const origin = record({ id: originId, originRunId: originId, triggerRequestId: requestId,
      startedAt: new Date(Date.now() - 15 * 86400_000).toISOString() });
    const request = record({ id: requestId, originRunId: originId, cache: "hit", attempts: [] });
    const storedOrigin = format === "packed" ? packHistoricalOrigin(origin) : JSON.stringify(origin);
    await db.prepare("INSERT INTO lyric_origin_runs(id,created_at,spotify_id,data) VALUES(?,?,?,?)")
      .bind(origin.id, origin.startedAt, origin.track.id, storedOrigin).run();
    await seedDiagnostics(request);
    const response = await call("/reports", "POST", payload({ requestId }));
    expect(response.status).toBe(201);
    const { id: reportId } = await response.json() as { id: string };
    expect(await loadDiagnostics(db, requestId)).toMatchObject({ attempts: [], origin, originStatus: "available" });
    const stored = await db.prepare("SELECT diagnostics,origin_run_id FROM lyric_reports WHERE id=?")
      .bind(reportId).first<{ diagnostics: string; origin_run_id: string }>();
    expect(stored?.origin_run_id).toBe(originId);
    expect(await unpackOrigin(JSON.parse(stored!.diagnostics).origin)).toEqual(origin);
    await cleanupFeedback(db);
    expect(await loadDiagnostics(db, requestId)).toMatchObject({ originStatus: "unavailable" });
    const detail = await (await call("/admin/api/reports/" + reportId, "GET", undefined, await login())).json() as any;
    expect(detail.diagnostics.origin).toEqual(origin);
    expect(detail.diagnostics.originStatus).toBe("available");
  });
  it("accepts feedback attributed to the existing lrc.red provider", async () => {
    const response = await call("/reports", "POST", payload({ source: { Provider: "lrc.red", Transport: "direct", TrackId: "USABC2400001" } }));
    expect(response.status).toBe(201);
    const row = await db.prepare("SELECT provider FROM lyric_reports").first<{ provider: string }>();
    expect(row?.provider).toBe("lrc.red");
  });
  it("round-trips complete Unicode diagnostics and keeps older plaintext origins readable", async () => {
    const origin = record({ track: { id: "track", name: "成都 🎵", artists: ["赵雷"] } });
    origin.attempts = Array.from({ length: 20 }, () => structuredClone(origin.attempts[0]!));
    const packed = packHistoricalOrigin(origin);
    expect(packed.length).toBeLessThan(JSON.stringify(origin).length / 2);
    expect(await unpackOrigin(JSON.parse(packed))).toEqual(origin);
    expect(await unpackOrigin(origin)).toEqual(origin);
    await expect(unpackOrigin({ encoding: "gzip-base64", data: "broken" })).rejects.toThrow();
  });
});
