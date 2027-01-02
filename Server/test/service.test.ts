import { lyricsAuthFixture } from "./lyrics-auth-fixture";
const workerAuth = await lyricsAuthFixture();
import { contentEqual } from "./lyrics-content";
import { describe, expect, it, vi } from "vitest";
import worker, { createWorker } from "../src/index";
import { createLyricsService } from "../src/service";
import { feedbackDatabase, openDatabase } from "../src/node/database";
import { localOrigin } from "../src/node/cache";
import { withMatchedTitle } from "../src/providers/matched-title";
import type { BeautifulLyrics, ProviderClients, RequestDiagnostics, SourceBlock } from "../src/types";
import { sourceProviders, lyricsTypes } from "../src/source-policy";

function createProviders(): ProviderClients {
  return {
    /*
    amlldb: {
      getSyllableLyrics: vi.fn().mockResolvedValue(undefined),
      getLineLyrics: vi.fn().mockResolvedValue(undefined)
    },
    */
    qqmusic: {
      getSyllableLyrics: vi.fn().mockResolvedValue(undefined),
      getLineLyrics: vi.fn().mockResolvedValue(undefined)
    },
    kugou: {
      getSyllableLyrics: vi.fn().mockResolvedValue(undefined),
      getLineLyrics: vi.fn().mockResolvedValue(undefined)
    },
    netease: {
      getSyllableLyrics: vi.fn().mockResolvedValue(undefined),
      getLineLyrics: vi.fn().mockResolvedValue(undefined)
    },
    spicylyrics: {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    },
    applemusic: {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    },
    lrcred: {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    },
    spotify: {
      getLyrics: vi.fn().mockResolvedValue(undefined),
      getTrackMetadata: vi.fn().mockResolvedValue(undefined)
    },
    lrclib: {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    }
  };
}

function wordLyrics(text: string) {
  return {
    Type: "Syllable" as const,
    StartTime: 1,
    EndTime: 2,
    Content: [{
      Type: "Vocal" as const,
      OppositeAligned: false,
      Lead: { StartTime: 1, EndTime: 2, Syllables: [
        { Text: text, StartTime: 1, EndTime: 2, IsPartOfWord: false }
      ] }
    }]
  };
}

describe("per-type source blocks", () => {
  it("Apple supplements query only Apple and still enforce source policy", async () => {
    const providers = createProviders();
    vi.mocked(providers.applemusic.getLyrics).mockResolvedValue(wordLyrics("apple"));
    const track = { id:"track",name:"Song",artists:["Artist"],appleMusicId:"123",lookup:"apple" as const };
    expect(await createLyricsService(providers).getLyrics("track","token",track)).toMatchObject({Type:"Syllable",Source:{Provider:"applemusic"}});
    expect(providers.qqmusic.getSyllableLyrics).not.toHaveBeenCalled();
    expect(providers.spotify.getTrackMetadata).not.toHaveBeenCalled();
    expect(await createLyricsService(providers).getLyrics("track","token",track,undefined,{sourceBlocks:[{provider:"applemusic",lyricsType:"Syllable"}]})).toBeUndefined();
  });
  const track = { id: "track", name: "Song", artists: ["Artist"] };
  const line = { Type: "Line" as const, StartTime: 1, EndTime: 2, Content: [] };
  const plain = { Type: "Static" as const, Lines: [{ Text: "fallback" }] };
  it("switches sources from a cached report and rechecks the real upstream fingerprint on SQLite", async ({ onTestFinished }) => {
    const storage = openDatabase(":memory:", "migrations");
    onTestFinished(() => storage.close());
    const allow = { limit: async () => ({ success: true }) };
    const runtime = { ...workerAuth.env, FEEDBACK_DB: feedbackDatabase(storage), LYRICS_CACHE_MODE: "local" as const,
      REPORT_INGRESS_LIMITER: allow, LYRICS_POLICY_LIMITER: allow };
    const providers = createProviders();
    const upstream = vi.mocked(providers.netease.getSyllableLyrics).mockResolvedValue(wordLyrics("reported"));
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(plain);
    const service = createLyricsService(providers);
    const origin = localOrigin(service, runtime, 1024 * 1024);
    const app = createWorker(service, undefined, { origin: () => origin });
    const base = "https://lyrics.test";
    async function lookup(cache: string) {
      const response = await app.fetch(new Request(base + "/lyrics/track?track_name=Song&artist_name=Artist",
        { headers: workerAuth.headers }), runtime);
      expect(response.headers.get("X-Lyrics-Cache")).toBe(cache);
      return await response.json() as BeautifulLyrics;
    }
    const first = await lookup("miss");
    const { ReportToken: reportToken, ...original } = await lookup("hit");
    expect(first.ReportToken).toBeTruthy();
    expect(reportToken).not.toBe(first.ReportToken);
    const report = { submissionId: crypto.randomUUID(), track, category: "lyrics", original, displayed: original,
      requestId: original.RequestId, retrievedAt: original.RetrievedAt, lyricsHash: original.LyricsHash,
      source: original.Source, reportToken, playbackPosition: 0, lyricsOffset: 0, extensionVersion: "test", fromCache: true };
    const submit = () => app.fetch(new Request(base + "/reports", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(report) }), runtime).then(res => res.json());
    const [saved, retry] = await Promise.all([submit(), submit()]);
    expect(saved).toMatchObject({ action: "blocked" });
    expect(retry).toEqual(saved);
    expect(storage.prepare("SELECT count FROM diagnostic_daily_budget WHERE day LIKE 'reports:%'").get()).toMatchObject({ count: 1 });
    const policy = () => app.fetch(new Request(base + "/lyrics-policy/track"), runtime).then(res => res.json());
    expect(await policy()).toEqual({ blocks: [{ provider: "netease", lyricsType: "Syllable", kind: "auto" }] });
    expect((await lookup("miss")).Source?.Provider).toBe("spotify");
    expect((await lookup("hit")).Source?.Provider).toBe("spotify");

    const expire = () => storage.exec("UPDATE source_blocks SET expires_at='2000-01-01'");
    expire();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(undefined);
    expect(await lookup("bypass")).toMatchObject({ ReportFallback: true, Source: { Provider: "netease" } });
    expect(storage.prepare("SELECT expires_at FROM source_blocks").get()?.expires_at).not.toBe("2000-01-01");
    expire();
    upstream.mockResolvedValue(wordLyrics("corrected"));
    const fixed = await lookup("bypass");
    expect(fixed.LyricsHash).not.toEqual(original.LyricsHash);
    expect(fixed.ReportFallback).toBeUndefined();
    expect(await policy()).toEqual({ blocks: [] });
    expect(await submit()).toMatchObject({ action: "revoked" });
    expect(storage.prepare("SELECT count(*) n FROM source_block_history").get()).toMatchObject({ n: 3 });
  });

  it("prefers any allowed rendition over a reported one, retaining the latter as a last resort", async () => {
    const providers = createProviders();
    vi.mocked(providers.netease.getSyllableLyrics).mockResolvedValue(wordLyrics("reported"));
    vi.mocked(providers.spotify.getLyrics).mockResolvedValueOnce(plain);
    const service = createLyricsService(providers);
    const block = { provider: "netease", lyricsType: "Syllable" as const, autoHash: "a".repeat(64) };
    const lookup = (reviewDue: boolean, onSourceReview = vi.fn()) => service.getLyrics("track", "token", track,
      undefined, { sourceBlocks: [{ ...block, reviewDue }], onSourceReview });
    expect(await lookup(false)).toMatchObject({ Type: "Static", Source: { Provider: "spotify" } });
    expect(await lookup(false)).toMatchObject({ Type: "Syllable", Source: { Provider: "netease" } });
    const review = vi.fn();
    expect(await lookup(true, review)).toMatchObject({ Type: "Syllable" });
    expect(review).toHaveBeenCalledWith({ ...block, reviewDue: true }, true);
  });
  it("skips blocked direct syllables and retains line fallback", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(line);
    const diagnostics: RequestDiagnostics = { id: "test", track, startedAt: new Date().toISOString(), durationMs: 0, outcome: "pending", attempts: [] };
    const sourceBlocks: SourceBlock[] = [{ provider: "netease", lyricsType: "Syllable" }];
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined, { sourceBlocks, diagnostics });
    expect(result).toMatchObject({ Type: "Line", Source: { Provider: "spotify", Transport: "direct" } });
    expect(providers.netease.getSyllableLyrics).not.toHaveBeenCalled();
    expect(diagnostics.attempts).toContainEqual(expect.objectContaining({ provider: "netease direct", outcome: "blocked", blockAction: "skipped", upstream: [] }));
  });
  it.each(["spicylyrics", "applemusic", "lrcred"] as const)("retains %s line results from the syllable race when only syllables are blocked", async provider => {
    const providers = createProviders();
    const source = provider === "lrcred" ? "lrc.red" : provider;
    vi.mocked(providers[provider].getLyrics).mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined,
      { sourceBlocks: [{ provider: source, lyricsType: "Syllable" }] });
    expect(result).toMatchObject({ Type: "Line", Source: { Provider: source } });
    expect(providers[provider].getLyrics).toHaveBeenCalledTimes(1);
  });
  it.each(["spicylyrics", "applemusic", "lrcred"] as const)("filters blocked %s line results before any fallback can reuse them", async provider => {
    const providers = createProviders();
    const source = provider === "lrcred" ? "lrc.red" : provider;
    vi.mocked(providers[provider].getLyrics).mockResolvedValue(line);
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue(plain);
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined,
      { sourceBlocks: [{ provider: source, lyricsType: "Line" }] });
    expect(result).toMatchObject({ Type: "Static", Source: { Provider: "lrclib" } });
  });
  it("blocks Spotify lines while still requesting Spotify metadata", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getTrackMetadata).mockResolvedValue(track);
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(line);
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics("track", "token", undefined, undefined,
      { sourceBlocks: [{ provider: "spotify", lyricsType: "Line" }] });
    expect(providers.spotify.getTrackMetadata).toHaveBeenCalled();
    expect(result?.Source?.Provider).toBe("lrclib");
  });
  it("does not reuse blocked static results", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(plain);
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue(plain);
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined,
      { sourceBlocks: [{ provider: "spotify", lyricsType: "Static" }] });
    expect(result).toMatchObject({ Type: "Static", Source: { Provider: "lrclib" } });
  });
  it("returns no lyrics when every available result is blocked", async () => {
    const providers = createProviders();
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue(wordLyrics("blocked"));
    vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue(plain);
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(line);
    const sourceBlocks = sourceProviders.flatMap(provider => lyricsTypes.map(lyricsType => ({ provider, lyricsType })));
    expect(await createLyricsService(providers).getLyrics("track", "token", track, undefined, { sourceBlocks })).toBeUndefined();
  });
  it("uses an unblocked syllable source immediately", async () => {
    vi.useFakeTimers();
    try {
      const providers = createProviders();
      vi.mocked(providers.netease.getSyllableLyrics).mockResolvedValue(wordLyrics("fallback"));
      const pending = createLyricsService(providers).getLyrics("track", "token", track, undefined,
        { sourceBlocks: [{ provider: "qqmusic", lyricsType: "Syllable" }] });
      let settled = false; void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect((await pending)?.Source?.Provider).toBe("netease");
      expect(providers.qqmusic.getSyllableLyrics).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("Better Lyrics and Unison service integration", () => {
  const track = { id: "track", name: "Song", artists: ["Artist"], durationSeconds: 180 };
  const line = { Type: "Line" as const, StartTime: 1, EndTime: 2,
    Content: [{ Type: "Vocal" as const, Text: "line", StartTime: 1, EndTime: 2, OppositeAligned: false }] };
  const plain = { Type: "Static" as const, Lines: [{ Text: "plain" }] };
  function sources() {
    const providers = createProviders();
    return { ...providers, betterlyrics: {
      getLyrics: vi.fn().mockResolvedValue(undefined),
      getQqLyrics: vi.fn().mockResolvedValue(undefined),
      getKugouLyrics: vi.fn().mockResolvedValue(undefined)
    }, unison: { getLyrics: vi.fn().mockResolvedValue(undefined) } };
  }
  it("selects Better Lyrics QQ syllables despite a TTML failure and cancels pending sources", async () => {
    const providers = sources();
    providers.betterlyrics.getLyrics.mockRejectedValue(new Error("Cache-only API unavailable"));
    providers.betterlyrics.getQqLyrics.mockResolvedValue(wordLyrics("QQ words"));
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockImplementation(() => new Promise(() => {}));
    const diagnostics: RequestDiagnostics = { id: "better-qq", track, startedAt: "test", durationMs: 0, outcome: "pending", attempts: [] };
    const result = await createLyricsService(providers).getLyrics(track.id, "token", track, undefined, { diagnostics });
    expect(result).toMatchObject({ Type: "Syllable", Source: { Provider: "betterlyrics-qq" } });
    expect(diagnostics.attempts).toContainEqual(expect.objectContaining({ provider: "betterlyrics-qq", selected: true }));
    expect(providers.qqmusic.getSyllableLyrics).not.toHaveBeenCalled();
    expect(providers.netease.getSyllableLyrics).not.toHaveBeenCalled();
    expect(providers.betterlyrics.getKugouLyrics).not.toHaveBeenCalled();
  });
  it("retains line-only TTML from the syllable phase without requesting it twice", async () => {
    const providers = sources();
    providers.betterlyrics.getLyrics.mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics(track.id, "token", track, undefined,
      { sourceBlocks: [{ provider: "betterlyrics", lyricsType: "Syllable" }] });
    expect(result).toMatchObject({ Type: "Line", Source: { Provider: "betterlyrics" } });
    expect(providers.betterlyrics.getLyrics).toHaveBeenCalledTimes(1);
    expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
    expect(providers.lrclib.getLyrics).not.toHaveBeenCalled();
    expect(providers.kugou.getLineLyrics).not.toHaveBeenCalled();
    expect(providers.betterlyrics.getKugouLyrics).not.toHaveBeenCalled();
  });
  it("uses Better Lyrics KuGou as a line fallback when the word endpoints fail", async () => {
    const providers = sources();
    providers.betterlyrics.getKugouLyrics.mockResolvedValue(line);
    expect(await createLyricsService(providers).getLyrics(track.id, "token", track))
      .toMatchObject({ Type: "Line", Source: { Provider: "betterlyrics-kugou" } });
  });
  it("skips a blocked Better Lyrics KuGou request and filters a blocked QQ result", async () => {
    const providers = sources();
    providers.betterlyrics.getQqLyrics.mockResolvedValue(wordLyrics("blocked"));
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics(track.id, "token", track, undefined,
      { sourceBlocks: [{ provider: "betterlyrics-qq", lyricsType: "Syllable" }, { provider: "betterlyrics-kugou", lyricsType: "Line" }] });
    expect(result?.Source?.Provider).toBe("lrclib");
    expect(providers.betterlyrics.getKugouLyrics).not.toHaveBeenCalled();
  });
  it("preserves Unison line fallback when only its syllables are blocked", async () => {
    const providers = sources();
    providers.unison.getLyrics.mockResolvedValue(line);
    expect(await createLyricsService(providers).getLyrics(track.id, "token", track, undefined,
      { sourceBlocks: [{ provider: "unison", lyricsType: "Syllable" }] }))
      .toMatchObject({ Type: "Line", Source: { Provider: "unison" } });
  });
  it("does not let Unison plain lyrics beat pending timed lyrics", async () => {
    const providers = sources();
    providers.unison.getLyrics.mockResolvedValue(plain);
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(line);
    expect(await createLyricsService(providers).getLyrics(track.id, "token", track))
      .toMatchObject({ Type: "Line", Source: { Provider: "spotify" } });
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(undefined);
    expect(await createLyricsService(providers).getLyrics(track.id, "token", track))
      .toMatchObject({ Type: "Static", Source: { Provider: "unison" } });
  });
  it("still queries Unison by Spotify ID when metadata is unavailable", async () => {
    const providers = sources();
    providers.unison.getLyrics.mockResolvedValue(wordLyrics("community"));
    expect(await createLyricsService(providers).getLyrics(track.id, "token"))
      .toMatchObject({ Type: "Syllable", Source: { Provider: "unison" } });
    expect(providers.unison.getLyrics).toHaveBeenCalledWith({ id: track.id, name: "", artists: [] }, expect.anything());
    expect(providers.betterlyrics.getLyrics).not.toHaveBeenCalled();
  });
});

describe("lyrics service", () => {
  it("selects Apple Music syllables using client metadata before line fallbacks", async () => {
    const providers = createProviders();
    const track = { id: "track", name: "Song", artists: ["Artist"], appleMusicId: "183919743", appleMusicTitle: "Song" };
    const diagnostics: RequestDiagnostics = { id: "apple", track, startedAt: "test", durationMs: 0, outcome: "pending", attempts: [] };
    vi.mocked(providers.applemusic.getLyrics).mockResolvedValue(wordLyrics("Apple syllables"));
    const lyrics = await createLyricsService(providers).getLyrics("track", "token", track, undefined, { diagnostics });
    expect(lyrics).toMatchObject({ Type: "Syllable", Source: { Provider: "applemusic", Transport: "lyrically" } });
    expect(providers.applemusic.getLyrics).toHaveBeenCalledWith(track, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
    expect(diagnostics.attempts).toContainEqual(expect.objectContaining({ provider: "applemusic", stage: "syllable", outcome: "success", selected: true }));
  });

  it("does not reactivate the removed generic proxy client", async () => {
    const legacyRequest = vi.fn().mockRejectedValue(new Error("Removed proxy must never be called"));
    const providers = {
      ...createProviders(),
      lyrically: Object.fromEntries([
        "getLyrics", "getAppleMusicLyrics", "getKugouLyrics", "getNeteaseLyrics",
        "getYouTubeLyrics", "getDeezerLyrics", "getGeniusLyrics"
      ].map(method => [method, legacyRequest]))
    };
    const track = { id: "track", name: "Song", artists: ["Artist"] };
    const diagnostics: RequestDiagnostics = { id: "no-proxy", track, startedAt: new Date().toISOString(), durationMs: 0, outcome: "pending", attempts: [] };
    expect(await createLyricsService(providers).getLyrics("track", "token", track, undefined, { diagnostics })).toBeUndefined();
    expect(legacyRequest).not.toHaveBeenCalled();
    expect(diagnostics.attempts.map(attempt => attempt.provider).sort()).toEqual([
      "spicylyrics", "qq music", "kugou direct", "netease direct", "applemusic", "lrc.red", "spotify", "lrclib",
      "qq music", "kugou direct", "netease direct"
    ].sort());
    expect(diagnostics.attempts.some(attempt => attempt.stage === "static")).toBe(false);
  });

  it.each(["Song (Live)", "Song 演唱會", "Song 现场版"])(
    "waits for a non-live syllable result when the first match is %s",
    async (liveTitle) => {
      vi.useFakeTimers();
      try {
        const providers = createProviders();
        let resolveAlternative!: (lyrics: ReturnType<typeof wordLyrics>) => void;
        const live = withMatchedTitle(wordLyrics("live"), liveTitle);
        const studio = withMatchedTitle(wordLyrics("studio"), "Song");
        vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue(live);
        vi.mocked(providers.kugou.getSyllableLyrics).mockReturnValue(new Promise((resolve) => {
          resolveAlternative = resolve;
        }));
        const request = createLyricsService(providers).getLyrics("track", "token", {
          id: "track", name: "Song", artists: ["Artist"]
        });
        let settled = false;
        void request.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(settled).toBe(false);
        resolveAlternative(studio);
        await expect(request).resolves.toEqual(contentEqual(studio));
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(["Song (Live)", "Song 演唱會", "Song 现场版"])("keeps ID-matched lyrics when the requested recording is %s", async title => {
    const providers = createProviders();
    const live = wordLyrics("correct live recording");
    vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue(live);
    vi.mocked(providers.applemusic.getLyrics).mockResolvedValue(withMatchedTitle(wordLyrics("studio"), "Song"));
    const result = await createLyricsService(providers).getLyrics("track", "token", { id: "track", name: title, artists: ["Artist"] });
    expect(result).toEqual(contentEqual(live));
    expect(result?.Source?.Provider).toBe("spicylyrics");
  });

  it("does not replace a live match when requested recording metadata is unavailable", async () => {
    const providers = createProviders();
    const live = withMatchedTitle(wordLyrics("live"), "Song (Live)");
    vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue(live);
    providers.unison = { getLyrics: vi.fn().mockResolvedValue(withMatchedTitle(wordLyrics("studio"), "Song")) };
    expect(await createLyricsService(providers).getLyrics("track", "token")).toEqual(contentEqual(live));
  });

  it("returns the live syllable result after two seconds when other providers are still pending", async () => {
    vi.useFakeTimers();
    try {
      const providers = createProviders();
      const live = withMatchedTitle(wordLyrics("live"), "Song (Live)");
      vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue(live);
      vi.mocked(providers.kugou.getSyllableLyrics).mockReturnValue(new Promise(() => {}));
      const request = createLyricsService(providers).getLyrics("track", "token", {
        id: "track", name: "Song", artists: ["Artist"]
      });
      let settled = false;
      void request.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(request).resolves.toEqual(contentEqual(live));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["kugou", "netease"] as const)("uses %s direct word lyrics before the line fallback", async (source) => {
    const providers = createProviders();
    const lyrics = {
      Type: "Syllable" as const,
      StartTime: 1,
      EndTime: 2,
      Content: [{
        Type: "Vocal" as const,
        OppositeAligned: false,
        Lead: {
          StartTime: 1,
          EndTime: 2,
          Syllables: [{ Text: "word", StartTime: 1, EndTime: 2, IsPartOfWord: false }]
        }
      }]
    };
    vi.mocked(providers[source].getSyllableLyrics).mockResolvedValue(lyrics);
    const metadata = { id: "track", name: "Song", artists: ["Artist"] };
    expect(await createLyricsService(providers).getLyrics("track", "token", metadata)).toEqual(contentEqual(lyrics));
    expect(providers[source].getSyllableLyrics).toHaveBeenCalledWith(metadata, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
  });

  it("keeps line fallbacks working when direct providers fail", async () => {
    const providers = createProviders();
    vi.mocked(providers.kugou.getSyllableLyrics).mockRejectedValue(new Error("KuGou unavailable"));
    vi.mocked(providers.netease.getSyllableLyrics).mockRejectedValue(new Error("NetEase unavailable"));
    const lyrics = { Type: "Line" as const, StartTime: 1, EndTime: 2, Content: [] };
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(lyrics);
    expect(await createLyricsService(providers).getLyrics("track", "token", {
      id: "track", name: "Song", artists: ["Artist"]
    })).toEqual(contentEqual(lyrics));
  });

  it("preserves provider text without decoding literal entities twice", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "you&apos;re &amp; I&#39;m" }]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Static",
      Lines: [{ Text: "you&apos;re &amp; I&#39;m" }]
    }));
  });

  it("returns Spotify static lyrics when no metadata is available for fallbacks", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "Spotify lyric" }]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Static",
      Lines: [{ Text: "Spotify lyric" }]
    }));
    expect(providers.spotify.getTrackMetadata).toHaveBeenCalledWith("track", "token", undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providers.lrclib.getLyrics).not.toHaveBeenCalled();
  });

  /*
  it("returns AMLLDB syllable lyrics before trying Spotify", async () => {
    const providers = createProviders();
    vi.mocked(providers.amlldb.getSyllableLyrics).mockResolvedValue({
      Type: "Syllable",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          OppositeAligned: false,
          Lead: {
            StartTime: 1,
            EndTime: 2,
            Syllables: [
              {
                Text: "你",
                StartTime: 1,
                EndTime: 2,
                IsPartOfWord: false
              }
            ]
          }
        }
      ]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual({
      Type: "Syllable",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          OppositeAligned: false,
          Lead: {
            StartTime: 1,
            EndTime: 2,
            Syllables: [
              {
                Text: "你",
                StartTime: 1,
                EndTime: 2,
                IsPartOfWord: false
              }
            ]
          }
        }
      ]
    });
    expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
  });
  */

  it("returns the first available syllable lyrics without waiting for slower syllable providers", async () => {
    const providers = createProviders();
    let resolveSpicyLyrics!: (lyrics: undefined) => void;
    vi.mocked(providers.spicylyrics.getLyrics).mockReturnValue(
      new Promise((resolve) => {
        resolveSpicyLyrics = resolve;
      })
    );
    const qqMusicLyrics = {
      Type: "Syllable" as const,
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal" as const,
          OppositeAligned: false,
          Lead: {
            StartTime: 1,
            EndTime: 2,
            Syllables: [
              {
                Text: "你",
                StartTime: 1,
                EndTime: 2,
                IsPartOfWord: false
              }
            ]
          }
        }
      ]
    };
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue(qqMusicLyrics);

    const service = createLyricsService(providers);
    const request = service.getLyrics("track", "token", {
      id: "track",
      name: "Song",
      artists: ["Artist"]
    });
    await expect(request).resolves.toEqual(contentEqual(qqMusicLyrics));
    resolveSpicyLyrics(undefined);
  });

  it("prefers QQ Music syllable lyrics before Spotify line lyrics", async () => {
    const providers = createProviders();
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue({
      Type: "Syllable",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          OppositeAligned: false,
          Lead: {
            StartTime: 1,
            EndTime: 2,
            Syllables: [
              {
                Text: "你",
                StartTime: 1,
                EndTime: 2,
                IsPartOfWord: false
              }
            ]
          }
        }
      ]
    });
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    });

    const service = createLyricsService(providers);
    await expect(
      service.getLyrics("track", "token", {
        id: "track",
        name: "Song",
        artists: ["Artist"]
      })
    ).resolves.toEqual(contentEqual({
      Type: "Syllable",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          OppositeAligned: false,
          Lead: {
            StartTime: 1,
            EndTime: 2,
            Syllables: [
              {
                Text: "你",
                StartTime: 1,
                EndTime: 2,
                IsPartOfWord: false
              }
            ]
          }
        }
      ]
    }));
    expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
  });

  it("prefers Spicy Lyrics syllables before other syllable providers", async () => {
    const providers = createProviders();
    vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue({
      ...wordLyrics("spicy"),
      Source: { Provider: "spicylyrics", Transport: "direct", TrackId: "track" }
    });
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockReturnValue(new Promise(() => {}));
    const result = await createLyricsService(providers).getLyrics("track", "token", { id: "track", name: "Song", artists: ["Artist"] });
    expect(result?.Source).toEqual({ Provider: "spicylyrics", Transport: "direct", TrackId: "track" });
    expect(result).toMatchObject({ Content: [{ Lead: { Syllables: [{ Text: "spicy" }] } }] });
  });

  it("honours a Spicy Lyrics source block and falls through to another syllable source", async () => {
    const providers = createProviders();
    vi.mocked(providers.spicylyrics.getLyrics).mockResolvedValue({
      ...wordLyrics("spicy"),
      Source: { Provider: "spicylyrics", Transport: "direct", TrackId: "track" }
    });
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue(wordLyrics("qq"));
    const result = await createLyricsService(providers).getLyrics("track", "token", { id: "track", name: "Song", artists: ["Artist"] }, undefined,
      { sourceBlocks: [{ provider: "spicylyrics", lyricsType: "Syllable" }] });
    expect(result?.Source?.Provider).toBe("qqmusic");
    expect(result).toMatchObject({ Content: [{ Lead: { Syllables: [{ Text: "qq" }] } }] });
  });

  it("returns the first available line lyrics without waiting for slower line providers", async () => {
    const providers = createProviders();
    vi.mocked(providers.lrclib.getLyrics).mockReturnValue(new Promise(() => {}));
    const spotifyLyrics = {
      Type: "Line" as const,
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal" as const,
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    };
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(spotifyLyrics);

    const service = createLyricsService(providers);
    const request = service.getLyrics("track", "token", {
      id: "track",
      name: "Song",
      artists: ["Artist"]
    });
    await expect(request).resolves.toEqual(contentEqual(spotifyLyrics));
    expect(vi.mocked(providers.lrclib.getLyrics).mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("stops syllable lookups after 15 seconds and starts the line race", async () => {
    vi.useFakeTimers();
    try {
      const providers = createProviders();
      vi.mocked(providers.qqmusic.getSyllableLyrics).mockReturnValue(new Promise(() => {}));
      const spotifyLyrics = {
        Type: "Line" as const,
        StartTime: 1,
        EndTime: 2,
        Content: [
          {
            Type: "Vocal" as const,
            Text: "Spotify line",
            StartTime: 1,
            EndTime: 2,
            OppositeAligned: false
          }
        ]
      };
      vi.mocked(providers.spotify.getLyrics).mockResolvedValue(spotifyLyrics);

      const service = createLyricsService(providers);
      const request = service.getLyrics("track", "token", {
        id: "track",
        name: "Song",
        artists: ["Artist"]
      });

      let settled = false;
      void request.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1_249);
      expect(providers.spotify.getLyrics).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(providers.spotify.getLyrics).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(13_749);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(request).resolves.toEqual(contentEqual(spotifyLyrics));
      expect(providers.qqmusic.getSyllableLyrics).toHaveBeenCalled();
      expect(providers.kugou.getLineLyrics).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefers Spotify line lyrics over LRCLIB line lyrics", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    }));
    expect(providers.spotify.getTrackMetadata).toHaveBeenCalledWith("track", "token", undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providers.lrclib.getLyrics).not.toHaveBeenCalled();
  });

  it("uses direct Spotify line lyrics when syllable sources miss", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "Spotify line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    }));
    expect(providers.spotify.getLyrics).toHaveBeenCalledWith("track", "token", undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("prefers LRCLIB line lyrics over Spotify static lyrics", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "Spotify static" }]
    });
    vi.mocked(providers.spotify.getTrackMetadata).mockResolvedValue({
      id: "track",
      name: "Song",
      artists: ["Artist"]
    });
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "LRCLIB line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Line",
      StartTime: 1,
      EndTime: 2,
      Content: [
        {
          Type: "Vocal",
          Text: "LRCLIB line",
          StartTime: 1,
          EndTime: 2,
          OppositeAligned: false
        }
      ]
    }));
  });

  it("prefers Spotify static lyrics over LRCLIB static lyrics", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "Spotify static" }]
    });
    vi.mocked(providers.spotify.getTrackMetadata).mockResolvedValue({
      id: "track",
      name: "Song",
      artists: ["Artist"]
    });
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "LRCLIB static" }]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Static",
      Lines: [{ Text: "Spotify static" }]
    }));
  });

  it("falls back to LRCLIB when Spotify lyrics are missing", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(undefined);
    vi.mocked(providers.spotify.getTrackMetadata).mockResolvedValue({
      id: "track",
      name: "Song",
      artists: ["Artist"]
    });
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "Fallback lyric" }]
    });

    const service = createLyricsService(providers);
    await expect(service.getLyrics("track", "token")).resolves.toEqual(contentEqual({
      Type: "Static",
      Lines: [{ Text: "Fallback lyric" }]
    }));
    expect(providers.lrclib.getLyrics).toHaveBeenCalledWith({
      id: "track",
      name: "Song",
      artists: ["Artist"]
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("uses supplied track metadata for LRCLIB fallback before fetching Spotify metadata", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(undefined);
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue({
      Type: "Static",
      Lines: [{ Text: "Fallback lyric" }]
    });

    const service = createLyricsService(providers);
    await expect(
      service.getLyrics("track", "token", {
        id: "track",
        name: "Song",
        artists: ["Artist"],
        album: "Album",
        durationSeconds: 123,
        isrc: "USABC2400001"
      })
    ).resolves.toEqual(contentEqual({
      Type: "Static",
      Lines: [{ Text: "Fallback lyric" }]
    }));

    expect(providers.spotify.getTrackMetadata).not.toHaveBeenCalled();
    expect(providers.lrclib.getLyrics).toHaveBeenCalledWith({
      id: "track",
      name: "Song",
      artists: ["Artist"],
      album: "Album",
      durationSeconds: 123,
      isrc: "USABC2400001"
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("passes Spotify client context to the Spotify provider", async () => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockResolvedValue(undefined);
    vi.mocked(providers.spotify.getTrackMetadata).mockResolvedValue(undefined);

    const service = createLyricsService(providers);
    await service.getLyrics("track", "token", undefined, {
      appPlatform: "Linux_x86_64",
      appVersion: "1.2.99.999"
    });

    expect(providers.spotify.getLyrics).toHaveBeenCalledWith("track", "token", {
      appPlatform: "Linux_x86_64",
      appVersion: "1.2.99.999"
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});

describe("provider race completion", () => {
  const track = { id: "track", name: "Song", artists: ["Artist"] };

  it.each(["Line", "Static", "none"] as const)("finishes a %s fallback without an artificial delay after all syllable sources miss", async type => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      const lyrics = type === "Line"
        ? { Type: "Line" as const, StartTime: 0, EndTime: 1, Content: [] }
        : type === "Static" ? { Type: "Static" as const, Lines: [{ Text: "fallback" }] } : undefined;
      vi.mocked(p.spotify.getLyrics).mockResolvedValue(lyrics);
      const result = createLyricsService(p).getLyrics("track", "token", track);
      let settled = false; void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      if (lyrics) expect(await result).toEqual(contentEqual(lyrics));
      else expect(await result).toBeUndefined();
      expect(p.spotify.getLyrics).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("worker route", () => {
  const env = workerAuth.env;
  const context = {} as ExecutionContext;

  it("returns 401 when authorization is missing", async () => {
    const response = await worker.fetch?.(new Request("http://localhost:8787/lyrics/track"), env, context);
    expect(response).toBeDefined();
    if (response === undefined) {
      throw new Error("Worker fetch handler is missing");
    }

    expect(response.status).toBe(401);
  });

  it("returns 404 for unknown routes", async () => {
    const response = await worker.fetch?.(new Request("http://localhost:8787/nope"), env, context);
    expect(response).toBeDefined();
    if (response === undefined) {
      throw new Error("Worker fetch handler is missing");
    }

    expect(response.status).toBe(404);
  });

  it("returns an empty body when no provider finds lyrics", async () => {
    const injectedWorker = createWorker({
      getLyrics: vi.fn().mockResolvedValue(undefined)
    });

    const response = await injectedWorker.fetch?.(
      new Request("http://localhost:8787/lyrics/track", {
        headers: {
          ...workerAuth.headers
        }
      }),
      env,
      context
    );

    expect(response).toBeDefined();
    if (response === undefined) {
      throw new Error("Worker fetch handler is missing");
    }

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
  });

  it("passes query track metadata to the lyrics service", async () => {
    const service = {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    };
    const injectedWorker = createWorker(service);

    const response = await injectedWorker.fetch?.(
      new Request(
        "http://localhost:8787/lyrics/track?track_name=Song&artist_name=Artist&album_name=Album&duration=123&isrc=USABC2400001",
        {
          headers: {
            ...workerAuth.headers
          }
        }
      ),
      env,
      context
    );

    expect(response).toBeDefined();
    if (response === undefined) {
      throw new Error("Worker fetch handler is missing");
    }

    expect(service.getLyrics).toHaveBeenCalledWith(
      "track",
      "token",
      {
        id: "track",
        name: "Song",
        artists: ["Artist"],
        album: "Album",
        durationSeconds: 123,
        isrc: "USABC2400001"
      },
      undefined, expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("passes the client matched Apple Music title with its id", async () => {
    const service = { getLyrics: vi.fn().mockResolvedValue(undefined) };
    const injectedWorker = createWorker(service);
    await injectedWorker.fetch?.(
      new Request("http://localhost:8787/lyrics/track?track_name=Song&artist_name=Artist&apple_id=123&apple_title=Song%20(Live)", {
        headers: { ...workerAuth.headers }
      }),
      env,
      context
    );
    expect(service.getLyrics).toHaveBeenCalledWith("track", "token", {
      id: "track", name: "Song", artists: ["Artist"], appleMusicId: "123", appleMusicTitle: "Song (Live)"
    }, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("passes Spotify client context headers to the lyrics service", async () => {
    const service = {
      getLyrics: vi.fn().mockResolvedValue(undefined)
    };
    const injectedWorker = createWorker(service);

    const response = await injectedWorker.fetch?.(
      new Request("http://localhost:8787/lyrics/track", {
        headers: {
          ...workerAuth.headers,
          "X-Spotify-App-Platform": "Linux_x86_64",
          "X-Spotify-App-Version": "1.2.99.999"
        }
      }),
      env,
      context
    );

    expect(response).toBeDefined();
    if (response === undefined) {
      throw new Error("Worker fetch handler is missing");
    }

    expect(service.getLyrics).toHaveBeenCalledWith("track", "token", undefined, {
      appPlatform: "Linux_x86_64",
      appVersion: "1.2.99.999"
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});


describe("bounded quality phases", () => {
  const track = { id: "track", name: "Song", artists: ["Artist"] };
  const plain = { Type: "Static" as const, Lines: [{ Text: "plain" }] };
  const lineLyrics = { Type: "Line" as const, StartTime: 1, EndTime: 2,
    Content: [{ Type: "Vocal" as const, Text: "line", StartTime: 1, EndTime: 2, OppositeAligned: false }] };
  it.each([true, false])("skips line probes when a saved line is waiting for words (words found: %s)", async found => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.lrcred.getLyrics).mockResolvedValue(lineLyrics);
      vi.mocked(p.spicylyrics.getLyrics).mockImplementation(() => new Promise(resolve =>
        setTimeout(() => resolve(found ? wordLyrics("word") : undefined), 3000)));
      const result = createLyricsService(p).getLyrics("track", "token", track);
      let settled = false;
      void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await result)?.Source?.Provider).toBe(found ? "spicylyrics" : "lrc.red");
      expect(p.spotify.getLyrics).not.toHaveBeenCalled();
      expect(p.lrclib.getLyrics).not.toHaveBeenCalled();
      expect(p.kugou.getLineLyrics).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("prefers a saved line over a completed probe and cancels the remaining probe", async () => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.lrcred.getLyrics).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(lineLyrics), 2500)));
      vi.mocked(p.spotify.getLyrics).mockResolvedValue(lineLyrics);
      vi.mocked(p.lrclib.getLyrics).mockReturnValue(new Promise(() => {}));
      const result = createLyricsService(p).getLyrics("track", "token", track);
      await vi.advanceTimersByTimeAsync(2500);
      expect((await result)?.Source?.Provider).toBe("lrc.red");
      expect(p.spotify.getLyrics).toHaveBeenCalledTimes(1);
      expect(vi.mocked(p.lrclib.getLyrics).mock.calls[0]![1]?.signal?.aborted).toBe(true);
      expect(p.kugou.getLineLyrics).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("holds an early static result until a later syllable result arrives", async () => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.spicylyrics.getLyrics).mockResolvedValue(plain);
      vi.mocked(p.qqmusic.getSyllableLyrics).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(wordLyrics("word")), 14_000)));
      const result = createLyricsService(p).getLyrics("track", "token", track);
      let settled = false; void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(13_999); expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect((await result)?.Type).toBe("Syllable");
      expect(p.spotify.getLyrics).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it("waits for a late line instead of returning an early static result", async () => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.spotify.getLyrics).mockResolvedValue(plain);
      vi.mocked(p.lrclib.getLyrics).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(lineLyrics), 9_000)));
      const result = createLyricsService(p).getLyrics("track", "token", track);
      let settled = false; void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(8_999); expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(await result).toEqual(contentEqual(lineLyrics));
    } finally { vi.useRealTimers(); }
  });
  it("returns saved static after the line deadline", async () => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.spotify.getLyrics).mockReturnValue(new Promise(() => {}));
      vi.mocked(p.lrclib.getLyrics).mockResolvedValue(plain);
      const result = createLyricsService(p).getLyrics("track", "token", track);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toEqual(contentEqual(plain));
      expect(vi.mocked(p.spotify.getLyrics).mock.calls[0]![3]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("ends after the word deadline when the early line probe already timed out", async () => {
    vi.useFakeTimers();
    try {
      const p = createProviders();
      vi.mocked(p.qqmusic.getSyllableLyrics).mockReturnValue(new Promise(() => {}));
      vi.mocked(p.spotify.getLyrics).mockReturnValue(new Promise(() => {}));
      const result = createLyricsService(p).getLyrics("track", "token", track);
      let settled = false; void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(14_999); expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(await result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("cancels on disconnect without starting the following phases", async () => {
    const p = createProviders(); const controller = new AbortController();
    vi.mocked(p.qqmusic.getSyllableLyrics).mockReturnValue(new Promise(() => {}));
    const result = createLyricsService(p).getLyrics("track", "token", track, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(p.qqmusic.getSyllableLyrics).toHaveBeenCalled());
    controller.abort(); expect(await result).toBeUndefined();
    expect(p.spotify.getLyrics).not.toHaveBeenCalled();
  });
});

describe("direct line fallback", () => {
  const track = { id: "track", name: "Song", artists: ["Artist"] };
  const line = { Type: "Line" as const, StartTime: 1, EndTime: 2, Content: [] };
  const sources = ["qqmusic", "kugou", "netease"] as const;

  it.each(sources)("uses %s lines when Spotify and LRCLIB fail", async source => {
    const providers = createProviders();
    vi.mocked(providers.spotify.getLyrics).mockRejectedValue(new Error("Rate limited"));
    vi.mocked(providers.lrclib.getLyrics).mockRejectedValue(new Error("Rate limited"));
    vi.mocked(providers[source].getLineLyrics).mockResolvedValue(line);
    const diagnostics: RequestDiagnostics = { id: "line-test", track, startedAt: "test", durationMs: 0, outcome: "pending", attempts: [] };
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined, { diagnostics });
    expect(result).toMatchObject({ Type: "Line", Source: { Provider: source, Transport: "direct" } });
    expect(diagnostics.attempts).toContainEqual(expect.objectContaining({
      stage: "line", outcome: "success", selected: true, source: expect.objectContaining({ Provider: source })
    }));
  });

  it.each(sources)("keeps %s line fallback when its syllables are blocked", async source => {
    const providers = createProviders();
    vi.mocked(providers[source].getLineLyrics).mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined,
      { sourceBlocks: [{ provider: source, lyricsType: "Syllable" }] });
    expect(result?.Type).toBe("Line");
    expect(providers[source].getSyllableLyrics).not.toHaveBeenCalled();
    expect(providers[source].getLineLyrics).toHaveBeenCalled();
  });

  it.each(sources)("skips blocked %s lines and preserves other line sources", async source => {
    const providers = createProviders();
    vi.mocked(providers[source].getLineLyrics).mockResolvedValue(line);
    vi.mocked(providers.lrclib.getLyrics).mockResolvedValue(line);
    const result = await createLyricsService(providers).getLyrics("track", "token", track, undefined,
      { sourceBlocks: [{ provider: source, lyricsType: "Line" }] });
    expect(result?.Source?.Provider).toBe("lrclib");
    expect(providers[source].getLineLyrics).not.toHaveBeenCalled();
  });

  it("never starts line requests when a syllable source wins", async () => {
    const providers = createProviders();
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue(wordLyrics("word"));
    expect((await createLyricsService(providers).getLyrics("track", "token", track))?.Type).toBe("Syllable");
    for (const source of sources) expect(providers[source].getLineLyrics).not.toHaveBeenCalled();
  });

  it("bounds all new line sources by the shared 10-second deadline", async () => {
    vi.useFakeTimers();
    try {
      const providers = createProviders();
      for (const source of sources) vi.mocked(providers[source].getLineLyrics).mockReturnValue(new Promise(() => {}));
      const result = createLyricsService(providers).getLyrics("track", "token", track);
      let settled = false; void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(9_999); expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(await result).toBeUndefined();
      for (const source of sources) expect(vi.mocked(providers[source].getLineLyrics).mock.calls[0]![1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("provider attempt diagnostics", () => {
  const diagnostics = (): import("../src/types").RequestDiagnostics => ({ id: crypto.randomUUID(), track: { id: "track", name: "Song", artists: ["Artist"] }, startedAt: new Date().toISOString(), durationMs: 0, outcome: "pending", attempts: [] });
  it("records the winner, failures and losing cancellations without leaked errors", async () => {
    const providers = createProviders();
    const record = diagnostics();
    vi.mocked(providers.qqmusic.getSyllableLyrics).mockResolvedValue({ Type: "Syllable", StartTime: 1, EndTime: 2, Content: [], Source: { Provider: "qqmusic", Transport: "direct", TrackId: "123" } });
    vi.mocked(providers.kugou.getSyllableLyrics).mockRejectedValue(new Error("https://private.test?accesskey=SECRET"));
    vi.mocked(providers.netease.getSyllableLyrics).mockImplementation(() => new Promise(() => {}));
    const lyrics = await createLyricsService(providers).getLyrics("track", "token", record.track, undefined, { diagnostics: record });
    await Promise.resolve();
    expect(lyrics?.Source).toEqual(record.source);
    expect(record.attempts.find(attempt => attempt.provider === "qq music")).toMatchObject({ outcome: "success", stage: "syllable", lyricsType: "Syllable", source: lyrics?.Source });
    expect(record.attempts.find(attempt => attempt.provider === "kugou direct")).toMatchObject({ outcome: "failed", error: "Provider request failed" });
    expect(record.attempts.find(attempt => attempt.provider === "netease direct")?.outcome).toBe("cancelled");
    expect(record.attempts.some(attempt => attempt.outcome === "pending")).toBe(false);
    expect(JSON.stringify(record)).not.toMatch(/SECRET|accesskey|private\.test/);
  });
  it("records all pending sources as cancelled when the client aborts", async () => {
    const providers = createProviders();
    for (const provider of [providers.qqmusic, providers.kugou, providers.netease]) vi.mocked(provider.getSyllableLyrics).mockImplementation(() => new Promise(() => {}));
    vi.mocked(providers.spicylyrics.getLyrics).mockImplementation(() => new Promise(() => {}));
    vi.mocked(providers.applemusic.getLyrics).mockImplementation(() => new Promise(() => {}));
    vi.mocked(providers.lrcred.getLyrics).mockImplementation(() => new Promise(() => {}));
    const record = diagnostics(), controller = new AbortController();
    const pending = createLyricsService(providers).getLyrics("track", "token", record.track, undefined, { diagnostics: record, signal: controller.signal });
    await Promise.resolve();controller.abort();
    expect(await pending).toBeUndefined();
    expect(record.attempts).toHaveLength(4);
    expect(providers.qqmusic.getSyllableLyrics).not.toHaveBeenCalled();
    expect(providers.netease.getSyllableLyrics).not.toHaveBeenCalled();
    expect(record.attempts.every(attempt => attempt.outcome === "cancelled")).toBe(true);
  });
});
