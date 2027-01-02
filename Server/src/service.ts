import { hashLyrics } from "./diagnostics";
import { RequestScheduler } from "./providers/request-scheduler";
import { matchedTitle } from "./providers/matched-title";
import { abortable, requestScope } from "./providers/request";
import { Delay, FirstQualified } from "../../Universal/Modules/Async";
import { candidateSource, isSourceBlocked, providerName } from "./source-policy";
import type { BeautifulLyrics, ProviderClients, RequestContext, SpotifyClientContext, TrackMetadata, ProviderAttempt, LyricsSource } from "./types";

function isLiveTitle(title: string): boolean {
  return /\b(?:live|concert)\b|演唱[会會]|现[场場]|實況|实况/i.test(title);
}

type Candidate = readonly [string, BeautifulLyrics];
export type LyricsService = {
  getLyrics(trackId: string, accessToken: string, suppliedTrackMetadata?: TrackMetadata,
    clientContext?: SpotifyClientContext, context?: RequestContext): Promise<BeautifulLyrics | undefined>;
};

export function createLyricsService(providers: ProviderClients): LyricsService {
  return {
    async getLyrics(trackId, accessToken, suppliedTrackMetadata, clientContext, context = {}) {
      context = { ...context, scheduler: context.scheduler ?? new RequestScheduler() };
      const staticLyrics = new Map<string, BeautifulLyrics>();
      let savedLine: Candidate | undefined;
      let lineProbe: { scope: ReturnType<typeof requestScope>; spotify: Promise<Candidate>; lrclib?: Promise<Candidate> } | undefined;
      let metadata = suppliedTrackMetadata;
      const blocks = context.sourceBlocks ?? [];
      const fallbackRank = { Static: 1, Line: 2, Syllable: 3 };
      let fallback: Candidate | undefined;
      let fallbackAttempt: ProviderAttempt | undefined;
      const finish = (result: Candidate | undefined) => {
        if (!result || context.signal?.aborted) return undefined;
        const lyrics = structuredClone(result[1]);
        const source: LyricsSource = candidateSource(result[0], lyrics);
        if (!source.MatchedTitle && matchedTitle(result[1])) source.MatchedTitle = matchedTitle(result[1])!;
        lyrics.Source = source;
        if (context.diagnostics) {
          const selected = result === fallback ? fallbackAttempt : [...context.diagnostics.attempts].reverse()
            .find(attempt => attempt.provider === result[0] && attempt.outcome === "success" && attempt.lyricsType === lyrics.Type);
          if (selected) selected.selected = true;
          context.diagnostics.source = source;
          context.diagnostics.track = metadata ?? context.diagnostics.track;
        }
        return lyrics;
      };
      const run = async (name: string, request: (scope: RequestContext) => Promise<BeautifulLyrics | undefined>,
        scope: RequestContext, stage: ProviderAttempt["stage"] = "syllable"): Promise<Candidate> => {
        const started = Date.now();
        const attempt: ProviderAttempt = { provider: name, stage, startedAt: new Date(started).toISOString(),
          durationMs: 0, outcome: "pending", retries: 0, upstream: [] };
        context.diagnostics?.attempts.push(attempt);
        try {
          // These paths can only return one type. Mixed-type paths must still run.
          const onlyType = name === "betterlyrics-kugou" ? "Line"
            : ["qq music", "kugou direct", "netease direct"].includes(name)
              ? (stage === "line" ? "Line" : "Syllable") : undefined;
          if (onlyType && isSourceBlocked(blocks, providerName(name), onlyType)) {
            attempt.outcome = "blocked";
            attempt.blockAction = "skipped";
            attempt.lyricsType = onlyType;
            throw new Error("Source blocked");
          }
          const lyrics = await abortable(() => request({ ...scope, trace: attempt }), scope.signal!);
          scope.signal?.throwIfAborted();
          attempt.outcome = lyrics ? "success" : attempt.upstream.some(event => event.outcome === "timeout") ? "timeout"
            : attempt.upstream.some(event => event.outcome === "failed") ? "failed" : "none";
          if (!lyrics) throw new Error("No usable lyrics");
          attempt.lyricsType = lyrics.Type;
          attempt.source = candidateSource(name, lyrics);
          if (isSourceBlocked(blocks, attempt.source.Provider, lyrics.Type)) {
            attempt.outcome = "blocked";
            attempt.blockAction = "filtered";
            throw new Error("Source blocked");
          }
          const candidate: Candidate = [name, lyrics];
          // A reported rendition may only win after every unreported type has failed.
          const automatic = blocks.find(block => block.autoHash && block.provider === attempt.source!.Provider
            && block.lyricsType === lyrics.Type);
          if (automatic) {
            const changed = automatic.reviewDue && await hashLyrics(lyrics) !== automatic.autoHash;
            if (automatic.reviewDue) context.onSourceReview?.(automatic, !!changed);
            if (!changed) {
              if (!fallback || fallbackRank[lyrics.Type] > fallbackRank[fallback[1].Type]) {
                fallback = candidate;
                fallbackAttempt = attempt;
              }
              attempt.outcome = "blocked";
              attempt.blockAction = "filtered";
              throw new Error("Reported source");
            }
          }
          if (lyrics.Type === "Static") staticLyrics.set(name, lyrics);
          if (stage === "syllable" && lyrics.Type === "Line") {
            savedLine ??= candidate;
            lineProbe?.scope.cancel();
          }
          return candidate;
        } catch (error) {
          if (scope.signal?.aborted) {
            attempt.outcome = scope.signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
          } else if (attempt.outcome === "pending") {
            attempt.outcome = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "failed";
            // Arbitrary upstream error messages can contain credentials or URLs.
            attempt.error = error instanceof SyntaxError ? "Invalid upstream payload" : "Provider request failed";
          }
          throw new Error("No usable lyrics");
        } finally { attempt.durationMs = Date.now() - started; }
      };
      const first = (candidates: Promise<Candidate>[], accept: (lyrics: BeautifulLyrics) => boolean) =>
        FirstQualified(candidates, candidate => accept(candidate[1]));

      const deferLowYield = (candidates: Promise<Candidate>[], signal: AbortSignal, accept: (lyrics: BeautifulLyrics) => boolean) =>
        Promise.race([first(candidates.slice(), accept), Delay(450, signal)]).then(winner => {
          signal.throwIfAborted();
          if (winner) throw new Error("Timed lyrics already available");
        });

      if (metadata?.lookup === "apple") {
        const scope = requestScope(10_000, context);
        try { return finish(await run("applemusic", request => providers.applemusic.getLyrics(metadata!, request), scope)); }
        catch { return finish(fallback); }
        finally { scope.cancel(); scope.dispose(); }
      }

      // Metadata and every syllable source share the same 15-second budget.
      const syllable = requestScope(15_000, context);
      const syllableCandidates: Promise<Candidate>[] = [];
      let winner: Candidate | undefined;
      let probedLine: Candidate | undefined;
      const rememberProbe = (candidate: Candidate) => {
        // When both probes are ready the existing line race prefers Spotify.
        if (candidate[1].Type === "Line" && (!probedLine || candidate[0] === "spotify")) probedLine = candidate;
      };
      const spotifyLine = (scope: RequestContext) => run("spotify",
        request => providers.spotify.getLyrics(trackId, accessToken, clientContext, request), scope, "line");
      const lrclibLine = (track: TrackMetadata, scope: RequestContext) => run("lrclib",
        request => providers.lrclib.getLyrics(track, request), scope, "line");
      const timer = setTimeout(() => {
        if (syllable.signal.aborted || savedLine) return;
        const scope = requestScope(10_000, context);
        const spotify = spotifyLine(scope);
        const lrclib = metadata ? lrclibLine(metadata, scope) : undefined;
        lineProbe = { scope, spotify, ...(lrclib ? { lrclib } : {}) };
        void spotify.then(rememberProbe, () => {});
        void lrclib?.then(rememberProbe, () => {});
      }, 1_250);
      const stopLineProbe = () => {
        if (!lineProbe) return;
        lineProbe.scope.cancel();
        lineProbe.scope.dispose();
        return Promise.allSettled([lineProbe.spotify, lineProbe.lrclib]);
      };
      try {
        const metadataStarted = Date.now();
        const metadataAttempt: ProviderAttempt = { provider: "spotify", stage: "metadata", startedAt: new Date(metadataStarted).toISOString(), durationMs: 0, outcome: "pending", retries: 0, upstream: [] };
        if (!metadata) context.diagnostics?.attempts.push(metadataAttempt);
        const metadataPromise = abortable(async () => metadata ??
          providers.spotify.getTrackMetadata(trackId, accessToken, clientContext, { ...syllable, trace: metadataAttempt }), syllable.signal)
          .catch(() => {
            metadataAttempt.outcome = syllable.signal.aborted ? (syllable.signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled") : "failed";
            return undefined;
          }).then(value => {
            metadataAttempt.durationMs = Date.now() - metadataStarted;
            if (metadataAttempt.outcome === "pending") metadataAttempt.outcome = value ? "success"
              : metadataAttempt.upstream.some(event => event.outcome === "timeout") ? "timeout"
              : metadataAttempt.upstream.some(event => event.outcome === "failed") ? "failed" : "none";
            if (!syllable.signal.aborted) {
              metadata = value;
              if (value && context.diagnostics) context.diagnostics.track = value;
            }
            return value;
          });
        const withMetadata = (request: (track: TrackMetadata, scope: RequestContext) => Promise<BeautifulLyrics | undefined>) =>
          async (scope: RequestContext) => {
            const track = await metadataPromise;
            syllable.signal.throwIfAborted();
            if (!track && scope.trace) scope.trace.reason = "metadata_unavailable";
            return track ? request(track, scope) : undefined;
          };
        const candidates = syllableCandidates;
        candidates.push(
          run("spicylyrics", scope => providers.spicylyrics.getLyrics({ id: trackId, name: "", artists: [] }, scope), syllable),
          run("kugou direct", withMetadata((t, scope) => providers.kugou.getSyllableLyrics(t, scope)), syllable),
          run("applemusic", withMetadata((t, scope) => providers.applemusic.getLyrics(t, scope)), syllable),
          run("lrc.red", withMetadata((t, scope) => providers.lrcred.getLyrics(t, scope)), syllable)
        );
        if (providers.betterlyrics) {
          const betterlyrics = providers.betterlyrics;
          candidates.push(
            run("betterlyrics", withMetadata((t, scope) => betterlyrics.getLyrics(t, scope)), syllable),
            run("betterlyrics-qq", withMetadata((t, scope) => betterlyrics.getQqLyrics(t, scope)), syllable)
          );
        }
        if (providers.unison) {
          const unison = providers.unison;
          candidates.push(run("unison", async scope => {
            const track = await metadataPromise;
            syllable.signal.throwIfAborted();
            return unison.getLyrics(track ?? { id: trackId, name: "", artists: [] }, scope);
          }, syllable));
        }
        const deferred = deferLowYield(candidates, syllable.signal, lyrics => lyrics.Type === "Syllable");
        candidates.push(
          deferred.then(() => run("qq music", withMetadata((t, scope) => providers.qqmusic.getSyllableLyrics(t, scope)), syllable)),
          deferred.then(() => run("netease direct", withMetadata((t, scope) => providers.netease.getSyllableLyrics(t, scope)), syllable))
        );
        winner = await first(candidates, lyrics => lyrics.Type === "Syllable");
        // Prefer a studio alternative only when the requested recording is known
        // to be non-live. An ID-matched live recording must keep its own timings.
        if (winner && metadata?.name.trim() && !isLiveTitle(metadata.name)
            && isLiveTitle(matchedTitle(winner[1]) ?? metadata.name)) {
          const alternativeScope = requestScope(2_000, syllable);
          try {
            const alternative = await abortable(() => Promise.any(candidates.map(async candidate => {
              const result = await candidate;
              if (result[1].Type !== "Syllable" || isLiveTitle(matchedTitle(result[1]) ?? metadata?.name ?? "")) {
                throw new Error("Not a studio syllable result");
              }
              return result;
            })).catch(() => undefined), alternativeScope.signal).catch(() => undefined);
            winner = alternative ?? winner;
          } finally { alternativeScope.dispose(); }
        }
      } finally {
        clearTimeout(timer);
        syllable.cancel(); syllable.dispose();
        await Promise.allSettled(syllableCandidates);
        // Only consider lines after the syllable race. A ready fallback needs no further requests.
        winner ??= savedLine ?? probedLine;
        if (winner || context.signal?.aborted) await stopLineProbe();
      }
      if (winner) return finish(winner);
      if (context.signal?.aborted) return undefined;

      // Static responses are saved, never allowed to win against a pending line search.
      const line = requestScope(10_000, context);
      const lineCandidates: Promise<Candidate>[] = [];
      try {
        const candidates = lineCandidates;
        candidates.push(lineProbe?.spotify ?? spotifyLine(line));
        if (metadata) {
          const knownTrack = metadata;
          candidates.push(
            run("kugou direct", scope => providers.kugou.getLineLyrics(knownTrack, scope), line, "line"),
            lineProbe?.lrclib ?? lrclibLine(knownTrack, line)
          );
          if (providers.betterlyrics) {
            const betterlyrics = providers.betterlyrics;
            candidates.push(run("betterlyrics-kugou", scope => betterlyrics.getKugouLyrics(knownTrack, scope), line, "line"));
          }
          const deferred = deferLowYield(candidates, line.signal, lyrics => lyrics.Type !== "Static");
          candidates.push(
            deferred.then(() => run("qq music", scope => providers.qqmusic.getLineLyrics(knownTrack, scope), line, "line")),
            deferred.then(() => run("netease direct", scope => providers.netease.getLineLyrics(knownTrack, scope), line, "line"))
          );
        }
        const winner = await first(candidates, lyrics => lyrics.Type !== "Static");
        if (winner) return finish(winner);
      } finally {
        line.cancel(); line.dispose();
        await stopLineProbe();
        await Promise.allSettled(lineCandidates);
      }
      if (context.signal?.aborted) return undefined;

      const staticOrder = ["spicylyrics", "unison", "spotify", "lrc.red", "betterlyrics", "lrclib"];
      for (const source of staticOrder) {
        const lyrics = staticLyrics.get(source);
        if (lyrics?.Type === "Static") return finish([source, lyrics]);
      }
      return finish(fallback);
    }
  };
}
