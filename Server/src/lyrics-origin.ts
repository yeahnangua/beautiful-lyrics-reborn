import { Abortable, CreateAbortScope } from "../../Universal/Modules/Async";
import { cacheTtlMs, emptyLyricsTtlMs, isCacheableLyrics, lyricsCacheVersion, originBudgetMs, readOriginRequest, stripRequestFields, type OriginEnvelope } from "./cache";
import { hashLyrics, logLyricsQuery } from "./diagnostics";
import { recordProviderMetrics, type MetricsEnv } from "./metrics";
import type { Database } from "./database";
import { reviewAutomaticBlock } from "./source-blocks";
import { isSourceBlocked } from "./source-policy";
import type { LyricsService } from "./service";
import type { BeautifulLyrics, RequestDiagnostics } from "./types";

export type LyricsOriginEnv = MetricsEnv & { SPICY_LYRICS_KEY?: string; FEEDBACK_DB?: Database };

export function keepAlive(ctx: Pick<ExecutionContext, "waitUntil"> | undefined, pending: Promise<unknown>): void {
  // Consumers may stop waiting, but one disconnected caller must not cancel a
  // bounded fill shared by the other requests waiting in Workers Cache.
  if (ctx?.waitUntil) ctx.waitUntil(pending.catch(() => {}));
}

function confirmedAbsence(record: RequestDiagnostics): boolean {
  // Require an explicit catalog miss, independent of Spotify account/market restrictions.
  return record.attempts.some(attempt => attempt.provider !== "spotify" && attempt.stage !== "metadata"
      && attempt.outcome === "none" && attempt.upstream.some(event => event.outcome === "none"))
    && record.attempts.every(attempt => attempt.outcome !== "failed" && attempt.outcome !== "timeout"
      && attempt.outcome !== "cancelled" && attempt.outcome !== "pending"
      && (!attempt.reason || attempt.reason === "not_configured" || attempt.reason === "apple_music_id_unavailable"));
}

export function createLyricsOrigin(service: LyricsService) {
  return async function originFetch(request: Request, env: LyricsOriginEnv): Promise<Response> {
    let input;
    try { input = await readOriginRequest(request); }
    catch { return new Response("Invalid internal request", { status: 400, headers: { "Cache-Control": "no-store" } }); }
    const started = Date.now();
    const record: RequestDiagnostics = {
      id: input.originRunId ?? crypto.randomUUID(), triggerRequestId: input.triggerRequestId,
      track: input.metadata ?? { id: input.trackId, name: "", artists: [] },
      startedAt: new Date(started).toISOString(), durationMs: 0, outcome: "pending", cache: "miss",
      attempts: [], sourceBlocks: input.sourceBlocks, sourcePolicyStatus: "applied", cacheVersion: lyricsCacheVersion
    };
    record.originRunId = record.id;
    const scope = CreateAbortScope(Math.max(0, Math.min(originBudgetMs, input.deadline - started)));
    let lyrics: BeautifulLyrics | undefined;
    const reviews: Promise<void>[] = [];
    let failed = false;
    try {
      lyrics = await Abortable(scope.Signal, () => service.getLyrics(input.trackId, input.accessToken, input.metadata,
        input.clientContext, { signal: scope.Signal, deadline: scope.Deadline, diagnostics: record, sourceBlocks: input.sourceBlocks,
          onSourceReview(block, changed) {
            if (env.FEEDBACK_DB) reviews.push(reviewAutomaticBlock(env.FEEDBACK_DB, input.trackId, block, changed)
              .catch(() => console.warn("Automatic source review failed")));
          },
          ...(env.SPICY_LYRICS_KEY ? { spicyLyricsKey: env.SPICY_LYRICS_KEY } : {}) }));
      scope.Signal.throwIfAborted();
      if (lyrics) {
        lyrics = stripRequestFields(lyrics);
        if (!isCacheableLyrics(lyrics) || !lyrics.Source || isSourceBlocked(input.sourceBlocks, lyrics.Source.Provider, lyrics.Type)) {
          throw new Error("Unusable source");
        }
        record.source = lyrics.Source;
        record.lyricsHash = await hashLyrics(lyrics);
      }
      record.outcome = lyrics ? "success" : "none";
    } catch {
      record.outcome = "failed";
      failed = true;
      lyrics = undefined;
    } finally {
      scope.Destroy();
      await Promise.all(reviews);
      record.durationMs = Date.now() - started;
      logLyricsQuery(record, lyrics?.Type);
      recordProviderMetrics(env, record);
    }
    const generatedAt = Date.now();
    const ttl = lyrics ? cacheTtlMs(lyrics.Type, lyrics.Source?.Provider)
      : !failed && confirmedAbsence(record) ? emptyLyricsTtlMs : undefined;
    const envelope: OriginEnvelope = {
      schema: lyricsCacheVersion, trackId: input.trackId, metadataHash: input.metadataHash, policyHash: input.policyHash,
      outcome: failed ? "failed" : lyrics ? "success" : "none", originRunId: record.id, generatedAt,
      ...(lyrics ? { lyrics, lyricsHash: record.lyricsHash! } : {}),
      ...(ttl === undefined ? {} : { expiresAt: generatedAt + ttl })
    };
    return Response.json(envelope, {
      status: failed ? 502 : 200,
      headers: { "Cache-Control": ttl === undefined ? "no-store" : "public, max-age=" + ttl / 1000 + ", must-revalidate" }
    });
  };
}
