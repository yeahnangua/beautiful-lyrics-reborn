import { readFile, readdir } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheIdentity, cachePath, cacheTtlMs, createOriginRequest, readOriginRequest, trackCachePrefix,
  type OriginBinding, type OriginEnvelope } from "../src/cache";
import { createLyricsOrigin } from "../src/lyrics-origin";
import { lyricsCacheVersion } from "../src/cache-version";
import { createWorker, type WorkerEnv } from "../src/index";
import { putSourceBlock } from "../src/source-blocks";
import { createLyricsService, type LyricsService } from "../src/service";
import { convertLrcToLineLyrics } from "../src/convert/lrc";
import type { BeautifulLyrics, RequestDiagnostics } from "../src/types";
import { lyricsAuthFixture } from "./lyrics-auth-fixture";

const auth = await lyricsAuthFixture();
const otherAuth = await lyricsAuthFixture("OTHER_TOKEN");
const metadata = { id: "track", name: "成都", artists: ["赵雷"], durationSeconds: 100 };
const lyrics: BeautifulLyrics = {
  Type: "Syllable", StartTime: 0, EndTime: 2,
  Source: { Provider: "lrc.red", Transport: "direct", TrackId: "USABC2400001" },
  Attribution: { provider: "lrc.red", source: "lrc.red" },
  Content: [{ Type: "Vocal", OppositeAligned: false,
    Lead: { StartTime: 0, EndTime: 2, Syllables: [{ Text: "LYRIC_BODY_SECRET", StartTime: 0, EndTime: 2, IsPartOfWord: false }] } }]
};
let mf: Miniflare;
let db: D1Database;
let background: Promise<unknown>[];
let ctx: ExecutionContext;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}",
    d1Databases: ["FEEDBACK_DB"], compatibilityDate: "2026-05-22" });
  db = await mf.getD1Database("FEEDBACK_DB") as unknown as D1Database;
  for (const file of (await readdir("migrations")).filter(file => file.endsWith(".sql")).sort()) {
    await db.exec((await readFile("migrations/" + file, "utf8")).replace(/^\s*--.*$/gm, "").replace(/\r?\n/g, " "));
  }
}, 20_000);
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await db.exec("DELETE FROM lyric_reports; DELETE FROM lyric_requests; DELETE FROM lyric_origin_runs; " +
    "DELETE FROM source_block_history; DELETE FROM source_blocks;");
  background = [];
  ctx = { waitUntil: (promise: Promise<unknown>) => background.push(promise) } as unknown as ExecutionContext;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => { await drain(); vi.restoreAllMocks(); });
async function drain() { while (background.length) await Promise.all(background.splice(0)); }
function request(extra: Record<string, string> = {}, headers: HeadersInit = auth.headers, signal?: AbortSignal) {
  const url = new URL("https://lyrics.test/lyrics/track");
  for (const [key, value] of Object.entries({ track_name: metadata.name, artist_name: metadata.artists[0]!,
    duration: String(metadata.durationSeconds), ...extra })) url.searchParams.set(key, value);
  return new Request(url, { headers, ...(signal ? { signal } : {}) });
}
function withStatus(response: Response, status: string) {
  const headers = new Headers(response.headers);
  headers.set("CF-Cache-Status", status);
  return new Response(response.clone().body, { status: response.status, headers });
}
/** Emulates the cache boundary, not Cloudflare itself; production gets a real smoke test. */
function cacheFixture(service: LyricsService, overrides: Partial<WorkerEnv> = {}) {
  const points = vi.fn();
  const env: WorkerEnv = { LYRICS_REFRESH_LIMITER: { limit: async () => ({ success: true }) }, ...auth.env, FEEDBACK_DB: db, METRICS: { writeDataPoint: points } as unknown as AnalyticsEngineDataset, ...overrides };
  const run = createLyricsOrigin(service);
  const entries = new Map<string, { response: Response; until: number }>();
  const inflight = new Map<string, Promise<Response>>();
  const fetch = vi.fn(async (req: Request, init?: { cache?: "no-store" }): Promise<Response> => {
    if (init?.cache === "no-store") return withStatus(await run(req, env), "BYPASS");
    const key = new URL(req.url).pathname;
    const cached = entries.get(key);
    if (cached && cached.until > Date.now()) return withStatus(cached.response, "HIT");
    let pending = inflight.get(key);
    if (!pending) {
      pending = run(req, env).then(response => {
        const maxAge = /public, max-age=(\d+)/.exec(response.headers.get("Cache-Control") ?? "");
        if (maxAge && response.status === 200) entries.set(key, { response: response.clone(), until: Date.now() + Number(maxAge[1]) * 1000 });
        return response;
      });
      inflight.set(key, pending);
      const same = pending;
      void pending.finally(() => { if (inflight.get(key) === same) inflight.delete(key); }).catch(() => {});
    }
    return withStatus(await pending, "MISS");
  });
  const purgeEntry = vi.fn(async (identity: Parameters<typeof cachePath>[0]) => {
    entries.delete(cachePath(identity));
  });
  const binding: OriginBinding = { fetch, purgeEntry };
  const worker = createWorker(service, undefined, { origin: () => binding });
  return { env, worker, entries, fetch, purgeEntry, points,
    call: (req = request(), value = env) => worker.fetch!(req as Request<unknown, IncomingRequestCfProperties>, value, ctx) as Promise<Response> };
}
function successfulService() {
  return { getLyrics: vi.fn<LyricsService["getLyrics"]>(async (_id, _token, _metadata, _client, context) => {
    context!.diagnostics!.attempts.push({ provider: "lrc.red", stage: "syllable", startedAt: new Date().toISOString(),
      durationMs: 1, outcome: "success", lyricsType: "Syllable", selected: true, retries: 0, upstream: [],
      source: lyrics.Source! });
    return structuredClone({ ...lyrics, RequestId: "OLD_REQUEST_SECRET", RetrievedAt: "old", LyricsHash: "old" });
  }) };
}
function queryLogs(event = "lyrics-query"): Array<Record<string, any>> {
  return vi.mocked(console.log).mock.calls.map(call => JSON.parse(String(call[0]))).filter(value => value.event === event);
}

describe("Workers Cache content and request boundary", () => {
  it("refreshes Unison lyrics and contributor credits after ten minutes", async () => {
    const community: BeautifulLyrics = { ...lyrics,
      Source: { Provider: "unison", Transport: "direct", LyricsId: "123" },
      Attribution: { provider: "unison", source: "unison", songId: "Ugr4KKK_SqY",
        submitter: { id: "curator", username: "Original", url: "https://unison.betterlyrics.org/curator/curator" } }
    };
    const service = { getLyrics: vi.fn(async () => structuredClone(community)) };
    const fixture = cacheFixture(service);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await fixture.call()).headers.get("X-Lyrics-Cache")).toBe("miss");
      expect((await fixture.call()).headers.get("X-Lyrics-Cache")).toBe("hit");
      expect(service.getLyrics).toHaveBeenCalledTimes(1);
      const cached = [...fixture.entries.values()][0]!;
      const envelope = await cached.response.clone().json() as OriginEnvelope;
      expect(envelope.expiresAt! - envelope.generatedAt).toBe(600_000);
      expect(cached.response.headers.get("Cache-Control")).toBe("public, max-age=600, must-revalidate");
      if (community.Attribution?.provider !== "unison") throw new Error("Expected Unison credit");
      community.Attribution.submitter.username = "Updated";
      vi.setSystemTime(Date.now() + 600_001);
      const refreshed = await fixture.call();
      expect(refreshed.headers.get("X-Lyrics-Cache")).toBe("miss");
      expect(await refreshed.json()).toMatchObject({ Attribution: { submitter: { username: "Updated" } } });
      expect(service.getLyrics).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not cache community lyrics whose submitter credit is missing", async () => {
    const { Attribution: _credit, ...uncredited } = lyrics;
    const service = { getLyrics: vi.fn(async (): Promise<BeautifulLyrics> => ({ ...uncredited,
      Source: { Provider: "unison", Transport: "direct" } })) };
    const fixture = cacheFixture(service);
    const result = await fixture.call();
    expect(result.status).toBe(502);
    expect(fixture.entries.size).toBe(0);
    expect(result.headers.get("Cache-Control")).toContain("no-store");
  });

  it("does not reuse content from earlier source-policy namespaces", async () => {
    const service = successfulService(), fixture = cacheFixture(service);
    await fixture.call();
    const [currentPath, cached] = [...fixture.entries][0]!;
    const envelope = await cached.response.clone().json() as OriginEnvelope;
    expect(lyricsCacheVersion).toBeGreaterThan(4);
    expect(currentPath).toMatch(new RegExp(`^/lyrics-body/v${lyricsCacheVersion}/`));
    fixture.entries.clear();
    for (const version of [1, 2, 3, 4]) {
      fixture.entries.set(currentPath.replace(`/v${lyricsCacheVersion}/`, `/v${version}/`), {
        response: Response.json({ ...envelope, schema: version }), until: cached.until
      });
    }
    const response = await fixture.call();
    expect(response.headers.get("X-Lyrics-Cache")).toBe("miss");
    expect(await response.json()).toMatchObject({ Source: lyrics.Source });
    expect(service.getLyrics).toHaveBeenCalledTimes(2);
    expect(fixture.entries.has(currentPath)).toBe(true);
  });

  it("shares cache across users, gives each response a new ID, and logs a hit without re-counting providers", async () => {
    const service = successfulService(), fixture = cacheFixture(service);
    const firstResponse = await fixture.call();
    const first = await firstResponse.json() as BeautifulLyrics;
    const secondResponse = await fixture.call(request({}, { ...otherAuth.headers, "X-Spotify-App-Version": "another-client" }));
    const second = await secondResponse.json() as BeautifulLyrics;
    await drain();
    expect(firstResponse.headers.get("X-Lyrics-Cache")).toBe("miss");
    expect(secondResponse.headers.get("X-Lyrics-Cache")).toBe("hit");
    expect(service.getLyrics).toHaveBeenCalledTimes(1);
    expect(second.RequestId).not.toBe(first.RequestId);
    expect(second.LyricsHash).toBe(first.LyricsHash);
    expect(secondResponse.headers.get("Cache-Control")).toBe("private, no-store");
    expect(secondResponse.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    const logs = queryLogs();
    expect(logs).toHaveLength(2);
    expect(queryLogs("lyrics-request")).toEqual([]);
    expect(logs[0]!.requestId).toBe(first.RequestId);
    expect(logs[0]!.message).toMatch(/\| ✅ \| 来源：lrc.red \| 逐字 \| \d+ms$/);
    expect(logs[0]!.message).not.toContain("命中缓存");
    expect(logs[1]!.message).toMatch(/\| ✅ \| 命中缓存 \| 来源：lrc.red \| 逐字 \| \d+ms$/);
    expect(logs[1]!.requestId).toBe(second.RequestId);
    expect(logs[1]!.originRunId).toBe(logs[0]!.originRunId);
    expect(logs[1]!.queries).toEqual([]);
    expect(JSON.stringify(logs)).not.toMatch(/LYRIC_BODY_SECRET|OLD_REQUEST_SECRET|OTHER_TOKEN/);
    const points = fixture.points.mock.calls.map(call => call[0] as AnalyticsEngineDataPoint);
    expect(points.filter(point => point.indexes?.[0] === "server:request")).toHaveLength(2);
    expect(points.filter(point => String(point.indexes?.[0]).startsWith("provider:"))).toHaveLength(1);
    expect((await db.prepare("SELECT id FROM lyric_requests").all()).results).toEqual([]);
    expect((await db.prepare("SELECT id FROM lyric_origin_runs").all()).results).toEqual([]);
    expect((await db.prepare("SELECT name FROM sqlite_master WHERE name='lyrics_cache'").all()).results).toEqual([]);
  });

  it("keeps provenance, credentials and generated attribution rows out of the cache", async () => {
    const service = successfulService(), fixture = cacheFixture(service);
    for (let index = 0; index < 2; index++) {
      const body = await (await fixture.call()).json() as BeautifulLyrics;
      expect(body.Type).toBe("Syllable");
      if (body.Type !== "Syllable") throw Error("Wrong lyric type");
      expect(body.Content).toHaveLength(2);
      expect(body.Content[1]).toMatchObject({ IsAttribution: true,
        Lead: { StartTime: 99.9, EndTime: 100, Syllables: [expect.objectContaining({ Text: "Lyrics via lrc.red" })] } });
    }
    const stored = [...fixture.entries.values()][0]!;
    const envelope = await stored.response.clone().json() as OriginEnvelope;
    expect(envelope.lyrics).toMatchObject({ Content: lyrics.Type === "Syllable" ? lyrics.Content : [], Attribution: lyrics.Attribution });
    expect(envelope.expiresAt! - envelope.generatedAt).toBe(30 * 86_400_000);
    expect(stored.response.headers.get("Cache-Control")).toBe("public, max-age=2592000, must-revalidate");
    expect(JSON.stringify(envelope)).not.toMatch(/RequestId|RetrievedAt|LyricsHash|triggerRequestId|OLD_REQUEST_SECRET/);
    expect(JSON.stringify(envelope)).not.toContain(auth.session.token);
    expect(service.getLyrics.mock.results).toHaveLength(1);
  });

  it("uses one integer duration for the cache identity and internal query context", async () => {
    const first = await cacheIdentity("track", { ...metadata, durationSeconds: 234.56 }, []);
    const second = await cacheIdentity("track", { ...metadata, durationSeconds: 234.587 }, []);
    expect(first.identity).toEqual(second.identity);
    expect(first.metadata?.durationSeconds).toBe(235);
    expect(second.metadata?.durationSeconds).toBe(235);
    expect(cachePath(first.identity)).toMatch(new RegExp(`^/lyrics-body/v${lyricsCacheVersion}/`));
    const internal = createOriginRequest(first.identity, { metadata: first.metadata!, sourceBlocks: [],
      deadline: Date.now() + 1000, triggerRequestId: crypto.randomUUID() }, "token");
    expect((await readOriginRequest(internal)).metadata?.durationSeconds).toBe(235);
    const below = await cacheIdentity("track", { ...metadata, durationSeconds: 234.49 }, []);
    const above = await cacheIdentity("track", { ...metadata, durationSeconds: 234.51 }, []);
    expect(below.identity.metadataHash).not.toBe(above.identity.metadataHash);
  });

  it("omits durations that round to zero and retains positive rounded values", async () => {
    const { durationSeconds: _duration, ...withoutDuration } = metadata;
    const missing = await cacheIdentity("track", withoutDuration, []);
    const tiny = await cacheIdentity("track", { ...metadata, durationSeconds: 0.49 }, []);
    expect(tiny.identity).toEqual(missing.identity);
    expect(tiny.metadata).not.toHaveProperty("durationSeconds");
    expect((await cacheIdentity("track", { ...metadata, durationSeconds: 0.5 }, [])).metadata?.durationSeconds).toBe(1);
  });

  it("shares normalized lyric bodies while preserving each request's precise attribution timing", async () => {
    const getLyrics = vi.fn<LyricsService["getLyrics"]>(async (_id, _token, track) => ({
      ...convertLrcToLineLyrics("[00:01.00]First\n[03:50.00]Last", track?.durationSeconds)!,
      Source: { Provider: "lrc.red", Transport: "direct" }, Attribution: { provider: "lrc.red", source: "lrc.red" }
    }));
    const fixture = cacheFixture({ getLyrics });
    const first = await (await fixture.call(request({ duration: "234.56" }))).json() as BeautifulLyrics;
    const response = await fixture.call(request({ duration: "234.587" }));
    const second = await response.json() as BeautifulLyrics;
    expect(response.headers.get("X-Lyrics-Cache")).toBe("hit");
    expect(getLyrics).toHaveBeenCalledTimes(1);
    expect(getLyrics.mock.calls[0]?.[2]?.durationSeconds).toBe(235);
    expect(second.LyricsHash).toBe(first.LyricsHash);
    expect(second.RequestId).not.toBe(first.RequestId);
    expect(first.Type).toBe("Line");
    expect(second.Type).toBe("Line");
    if (first.Type !== "Line" || second.Type !== "Line") throw Error("Expected line lyrics");
    expect(first.Content.at(-1)).toMatchObject({ IsAttribution: true, EndTime: 234.56 });
    expect(second.Content.at(-1)).toMatchObject({ IsAttribution: true, EndTime: 234.587 });
    const stored = await [...fixture.entries.values()][0]!.response.clone().json() as OriginEnvelope;
    expect(stored.schema).toBe(lyricsCacheVersion);
    expect(stored.lyrics).toMatchObject({ Type: "Line", EndTime: 235 });
  });

  it("canonicalizes metadata and policy while separating Apple Music and duration variants", async () => {
    const blocks = [{ provider: "qqmusic", lyricsType: "Line" as const }, { provider: "netease", lyricsType: "Syllable" as const }];
    const first = await cacheIdentity("track", metadata, blocks);
    const same = await cacheIdentity("track", { ...metadata, name: " 成都 " }, [...blocks].reverse().concat(blocks[0]!));
    expect(first.identity).toEqual(same.identity);
    expect((await cacheIdentity("track", { ...metadata, appleMusicId: "123", appleMusicTitle: "成都" }, blocks)).identity.metadataHash)
      .not.toBe(first.identity.metadataHash);
    const fixture = cacheFixture(successfulService());
    for (const extra of [{}, { apple_id: "123", apple_title: "成都" }, { duration: "101" }]) await fixture.call(request(extra));
    expect(fixture.entries.size).toBe(3);
    expect(fixture.fetch).toHaveBeenCalledTimes(3);
  });

  it("constructs a private UTF-8 context without inheriting browser cache/auth directives", async () => {
    const fixture = cacheFixture(successfulService());
    await fixture.call(request({}, { ...auth.headers, "Cache-Control": "no-store", Cookie: "PRIVATE_COOKIE",
      "If-None-Match": "private-etag", "X-Forwarded-Host": "attacker.invalid" }));
    const internal = fixture.fetch.mock.calls[0]![0];
    expect(internal.url).toMatch(new RegExp(`/lyrics-body/v${lyricsCacheVersion}/track/[a-f0-9]{64}/[a-f0-9]{64}$`));
    for (const header of ["Authorization", "X-Lyrics-Session", "Cookie", "Cache-Control", "If-None-Match", "X-Forwarded-Host"]) {
      expect(internal.headers.has(header)).toBe(false);
    }
    expect(await readOriginRequest(internal)).toMatchObject({ metadata, accessToken: "token" });
  });

  it("changes the key after moderation and queries an allowed alternative", async () => {
    const service = successfulService(), fixture = cacheFixture(service);
    await fixture.call();
    await putSourceBlock(db, { spotifyId: "track", provider: "lrc.red", lyricsType: "Syllable", enabled: true, reason: "wrong timing" });
    service.getLyrics.mockImplementation(async (_id, _token, _metadata, _client, context) => {
      expect(context?.sourceBlocks).toEqual([{ provider: "lrc.red", lyricsType: "Syllable" }]);
      return { Type: "Static", Lines: [{ Text: "alternative" }], Source: { Provider: "lrclib", Transport: "direct" } };
    });
    const response = await fixture.call();
    expect(await response.json()).toMatchObject({ Source: { Provider: "lrclib" }, Type: "Static" });
    expect(response.headers.get("X-Lyrics-Cache")).toBe("miss");
    expect(service.getLyrics).toHaveBeenCalledTimes(2);
    expect(new URL(fixture.fetch.mock.calls[0]![0].url).pathname).not.toBe(new URL(fixture.fetch.mock.calls[1]![0].url).pathname);
  });

  it("does not use a warmed cache when authorization, rate limits or policy checks fail", async () => {
    const fixture = cacheFixture(successfulService());
    await fixture.call();
    expect((await fixture.call(request({}, {}))).status).toBe(401);
    const limited = { ...fixture.env, LYRICS_TOKEN_LIMITER: { limit: async () => ({ success: false }) } as RateLimit };
    expect((await fixture.call(request(), limited)).status).toBe(429);
    const { FEEDBACK_DB: _db, ...withoutPolicy } = fixture.env;
    const missing = await fixture.call(request(), withoutPolicy);
    expect(missing.status).toBe(503);
    expect(missing.headers.get("Retry-After")).toBe("5");
    expect(await missing.json()).toMatchObject({ code: "source_policy_unavailable" });
    const broken = { ...fixture.env, FEEDBACK_DB: { prepare: () => { throw Error("PRIVATE_DB_ERROR"); } } as unknown as D1Database };
    expect((await fixture.call(request(), broken)).status).toBe(503);
    expect(fixture.fetch).toHaveBeenCalledTimes(1);
    expect(queryLogs()).toHaveLength(1);
  });

  it("short-caches confirmed misses and lets a deliberate refresh recover a newly available lyric", async () => {
    const found = successfulService();
    const service = { getLyrics: vi.fn<LyricsService["getLyrics"]>(async (_id, _token, _metadata, _client, context) => {
      context!.diagnostics!.attempts.push({
        provider: "lrc.red", stage: "syllable", startedAt: new Date().toISOString(), durationMs: 1,
        outcome: "none", retries: 0, upstream: [{ endpoint: "lrc.red/search", durationMs: 1, status: 200, outcome: "none", result: "no_results" }]
      });
      return undefined;
    }) };
    const fixture = cacheFixture(service);
    const first = await fixture.call();
    const second = await fixture.call();
    expect(first.headers.get("X-Lyrics-Result")).toBe("none");
    expect(second.headers.get("X-Lyrics-Cache")).toBe("hit");
    expect(second.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.getLyrics).toHaveBeenCalledTimes(1);

    expect((await fixture.call(request({ refresh: "1" }))).headers.get("X-Lyrics-Cache")).toBe("hit");
    expect(service.getLyrics).toHaveBeenCalledTimes(1);
    for (const item of fixture.entries.values()) {
      const envelope = await item.response.json() as { generatedAt: number };
      envelope.generatedAt -= 61_000;
      item.response = Response.json(envelope, { headers: item.response.headers });
    }
    service.getLyrics.mockImplementation(found.getLyrics);
    const refreshed = await fixture.call(request({ refresh: "1" }));
    expect(refreshed.headers.get("X-Lyrics-Cache")).toBe("bypass");
    expect((await refreshed.json() as BeautifulLyrics).Type).toBe("Syllable");
    expect(fixture.purgeEntry).toHaveBeenCalledTimes(1);
    expect((await fixture.call()).headers.get("X-Lyrics-Cache")).toBe("miss");
  });

  it("rejects a rate-limited public policy request before reading D1", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const fixture = cacheFixture(successfulService(), { LYRICS_POLICY_LIMITER: { limit } });
    const response = await fixture.call(new Request("https://lyrics.test/lyrics-policy/track"));
    expect(limit).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(["none", "failed"] as const)("does not cache or retry a normal %s origin result", async outcome => {
    const service = { getLyrics: vi.fn(async () => { if (outcome === "failed") throw Error("UPSTREAM_SECRET"); return undefined; }) };
    const fixture = cacheFixture(service);
    for (let index = 0; index < 2; index++) {
      const response = await fixture.call();
      expect(response.status).toBe(outcome === "none" ? 200 : 502);
      if (outcome === "none") expect(await response.text()).toBe("");
    }
    expect(service.getLyrics).toHaveBeenCalledTimes(2);
    expect(fixture.fetch).toHaveBeenCalledTimes(2);
    expect(fixture.entries.size).toBe(0);
    expect(queryLogs()).toHaveLength(2);
    expect(queryLogs()[0]!.message).toContain(outcome === "none" ? "| ❌ |" : "| 查询失败 |");
    expect(JSON.stringify(queryLogs())).not.toMatch(/未命中缓存|未找到歌词|UPSTREAM_SECRET/);
  });

  it.each(["expired", "hash", "policy", "provenance", "empty", "old schema"] as const)("rejects %s cached content and recovers once without a hit log", async fault => {
    const service = successfulService(), fixture = cacheFixture(service);
    await fixture.call();
    const cached = [...fixture.entries.values()][0]!;
    const entry = await cached.response.clone().json() as OriginEnvelope;
    if (fault === "expired") { entry.generatedAt -= 31 * 86_400_000; entry.expiresAt! -= 31 * 86_400_000; }
    if (fault === "hash") entry.lyricsHash = "0".repeat(64);
    if (fault === "policy") entry.policyHash = "0".repeat(64);
    if (fault === "provenance") entry.lyrics!.RequestId = "replayed";
    if (fault === "empty") { entry.outcome = "none"; delete entry.lyrics; delete entry.lyricsHash; delete entry.expiresAt; }
    if (fault === "old schema") Object.assign(entry, { schema: entry.schema - 1 });
    cached.response = Response.json(entry);
    cached.until = Infinity;
    const response = await fixture.call();
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Lyrics-Cache")).toBe("bypass");
    expect(fixture.fetch).toHaveBeenCalledTimes(3);
    expect(fixture.fetch.mock.calls[2]?.[1]).toEqual({ cache: "no-store" });
    expect(fixture.purgeEntry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ trackId: "track" }));
    expect(service.getLyrics).toHaveBeenCalledTimes(2);
    expect(queryLogs()).toHaveLength(2);
    expect(queryLogs().every(log => !log.message.includes("命中缓存"))).toBe(true);
  });

  it("bounds cache infrastructure recovery to one attempt and keeps the original deadline", async () => {
    const fixture = cacheFixture(successfulService());
    fixture.fetch.mockRejectedValueOnce(Error("cache unavailable"));
    const response = await fixture.call();
    expect(response.status).toBe(200);
    expect(fixture.fetch).toHaveBeenCalledTimes(2);
    const first = await readOriginRequest(fixture.fetch.mock.calls[0]![0]);
    const second = await readOriginRequest(fixture.fetch.mock.calls[1]![0]);
    expect(second.deadline).toBe(first.deadline);
    expect(second.triggerRequestId).toBe(first.triggerRequestId);
    expect(fixture.purgeEntry).not.toHaveBeenCalled();
    fixture.fetch.mockRejectedValue(Error("cache still unavailable"));
    expect((await fixture.call()).status).toBe(502);
    expect(fixture.fetch).toHaveBeenCalledTimes(4);
    expect(fixture.purgeEntry).not.toHaveBeenCalled();
  });

  it("rejects oversized metadata before reading policy and never purges a healthy sibling", async () => {
    const fixture = cacheFixture(successfulService());
    await fixture.call(request({ apple_id: "1" }));
    await fixture.call(request({ apple_id: "2" }));
    expect(fixture.entries.size).toBe(2);
    const bad = [...fixture.entries.values()][0]!;
    bad.response = Response.json({ broken: true });
    await fixture.call(request({ apple_id: "1" }));
    await drain();
    expect(fixture.entries.size).toBe(1);
    const count = fixture.fetch.mock.calls.length;
    expect((await fixture.call(request({ track_name: "x".repeat(501) }))).status).toBe(400);
    expect(fixture.fetch).toHaveBeenCalledTimes(count);
    expect(fixture.purgeEntry).toHaveBeenCalledTimes(1);
  });

  it("uses no-store on every internal call when caching is switched off", async () => {
    const service = successfulService(), fixture = cacheFixture(service, { LYRICS_CACHE_MODE: "off" });
    for (let index = 0; index < 2; index++) expect((await fixture.call()).headers.get("X-Lyrics-Cache")).toBe("bypass");
    expect(service.getLyrics).toHaveBeenCalledTimes(2);
    expect(fixture.entries.size).toBe(0);
    expect(fixture.fetch.mock.calls.every(call => call[1]?.cache === "no-store")).toBe(true);
  });

  it("collapses simultaneous fills without duplicating origin logs or provider statistics", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const service = successfulService();
    const original = service.getLyrics.getMockImplementation()!;
    service.getLyrics.mockImplementation(async (...args) => { await hold; return original(...args); });
    const fixture = cacheFixture(service);
    const pending = Array.from({ length: 5 }, () => fixture.call());
    await vi.waitFor(() => expect(fixture.fetch).toHaveBeenCalledTimes(5));
    release();
    const bodies = await Promise.all((await Promise.all(pending)).map(response => response.json() as Promise<BeautifulLyrics>));
    await drain();
    expect(new Set(bodies.map(body => body.RequestId)).size).toBe(5);
    expect(service.getLyrics).toHaveBeenCalledTimes(1);
    expect(queryLogs()).toHaveLength(1);
    const [origin] = queryLogs();
    const summaries = queryLogs("lyrics-request");
    expect(summaries).toHaveLength(4);
    expect(new Set([origin!.requestId, ...summaries.map(log => log.requestId)])).toEqual(new Set(bodies.map(body => body.RequestId)));
    expect(summaries.every(log => log.originRunId === origin!.originRunId)).toBe(true);
    expect((await db.prepare("SELECT id FROM lyric_requests").all()).results).toEqual([]);
    expect((await db.prepare("SELECT id FROM lyric_origin_runs").all()).results).toEqual([]);
    expect(fixture.points.mock.calls.filter(call => String(call[0].indexes?.[0]).startsWith("provider:"))).toHaveLength(1);
  });

  it("keeps a shared fill alive after its first caller cancels", async () => {
    let release!: () => void, sourceSignal: AbortSignal | undefined;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const service = { getLyrics: vi.fn<LyricsService["getLyrics"]>(async (_id, _token, _meta, _client, context) => {
      sourceSignal = context?.signal; await hold; return structuredClone(lyrics);
    }) };
    const fixture = cacheFixture(service), controller = new AbortController();
    const first = fixture.call(request({}, auth.headers, controller.signal));
    const second = fixture.call();
    try {
      // The cache binding starts before the origin finishes decoding its request.
      await vi.waitFor(() => {
        expect(fixture.fetch).toHaveBeenCalledTimes(2);
        expect(service.getLyrics).toHaveBeenCalledTimes(1);
      });
      controller.abort();
      expect(await (await first).text()).toBe("");
      expect(sourceSignal?.aborted).toBe(false);
    } finally {
      release();
    }
    expect((await second).status).toBe(200);
    expect(service.getLyrics).toHaveBeenCalledTimes(1);
    await drain();
    expect(queryLogs("lyrics-request").filter(log => log.outcome === "cancelled")).toHaveLength(1);
  });

  it("bounds a non-cooperative provider to the remaining origin budget", async () => {
    const context = await cacheIdentity("track", metadata, []);
    const internal = createOriginRequest(context.identity, { metadata, sourceBlocks: [], deadline: Date.now() + 40,
      triggerRequestId: crypto.randomUUID() }, "token");
    const origin = createLyricsOrigin({ getLyrics: async () => new Promise(() => {}) });
    const response = await origin(internal, {});
    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each([false, true])("preserves full provider stage budgets and the final fallback (static=%s)", async staticFallback => {
    const hang = () => new Promise<undefined>(() => {});
    const timed = { getSyllableLyrics: vi.fn(hang), getLineLyrics: vi.fn(hang) };
    const service = createLyricsService({
      spotify: { getTrackMetadata: async () => metadata, getLyrics: hang },
      qqmusic: timed, kugou: timed, netease: timed,
      spicylyrics: { getLyrics: async () => undefined },
      applemusic: { getLyrics: async () => undefined },
      lrcred: { getLyrics: async () => undefined },
      lrclib: { getLyrics: async () => staticFallback
        ? { Type: "Static", Lines: [{ Text: "fallback after a complete search" }], Source: { Provider: "lrclib", Transport: "direct" } }
        : undefined }
    });
    const fixture = cacheFixture(service, { FEEDBACK_DB: auth.env.FEEDBACK_DB });
    const dispatch = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementationOnce(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 200));
      return dispatch(...args);
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const pending = fixture.call();
      await vi.waitFor(() => expect(timed.getSyllableLyrics).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(25_000);
      const response = await pending;
      expect(response.status).toBe(200);
      if (staticFallback) expect(await response.json()).toMatchObject({ Type: "Static", Source: { Provider: "lrclib" } });
      else expect(await response.text()).toBe("");
      const log = queryLogs()[0]!;
      expect(log.outcome).toBe(staticFallback ? "success" : "none");
      expect(log.queries).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: "syllable", outcome: "timeout", durationMs: 15_000 }),
        expect.objectContaining({ stage: "line", outcome: "timeout", durationMs: 10_000 })
      ]));
    } finally { vi.useRealTimers(); }
  });

  it("does not expose the internal entrypoint over public HTTP", async () => {
    const fixture = cacheFixture(successfulService());
    const identity = (await cacheIdentity("track", metadata, [])).identity;
    const response = await fixture.call(new Request("https://lyrics.test" + cachePath(identity), { headers: auth.headers }));
    expect(response.status).toBe(404);
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("keeps the configured freshness limits by lyric type", () => {
    expect(cacheTtlMs("Syllable")).toBe(30 * 86_400_000);
    expect(cacheTtlMs("Line")).toBe(14 * 86_400_000);
    expect(cacheTtlMs("Static")).toBe(3 * 86_400_000);
  });
});
