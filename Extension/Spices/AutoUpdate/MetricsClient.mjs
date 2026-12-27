import { lyricsOrigin } from "./LyricsOrigin.ts";

// Fixed dimensions only; events never contain song, account, token or session identifiers.
export function createMetricsClient(runtime = globalThis, version = "unknown", getBuild) {
  let queue = [], sending = false, stopped = false;
  const flush = async (leaving = false) => {
    if (sending || !queue.length || stopped) return;
    const batch = queue.splice(0, 20);
    // Older loaders expose the verified build after module evaluation.
    const build = getBuild?.();
    const events = build ? batch.map(event => ({ ...event, build })) : batch;
    sending = true;
    try {
      await runtime.fetch(lyricsOrigin(runtime) + "/metrics", {
        method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "beautiful-lyrics-reborn" },
        body: JSON.stringify({ schema: 1, events }), keepalive: leaving,
        signal: AbortSignal.timeout(5000), credentials: "omit",
      });
    } catch { /* Best effort, no retries or persistent queue. */ }
    finally { sending = false; }
  };
  const allowed = new Set(["session", "fullscreen_first", "lyrics_load", "lyrics_display", "fullscreen_load", "fullscreen_mode"]);
  // Each flush is a billed Worker request; pagehide and a full batch still flush at once.
  const timer = runtime.setInterval(() => void flush(), 10 * 60 * 1000);
  const leave = () => void flush(true);
  runtime.addEventListener?.("pagehide", leave);
  return {
    emit(kind, dimensions = {}) {
      if (stopped || !allowed.has(kind)) return;
      const event = { kind, version };
      for (const key of ["durationMs", "source", "outcome", "lyricsType", "view", "mode", "reason"]) {
        if (dimensions[key] !== undefined) event[key] = dimensions[key];
      }
      if (queue.length < 100) queue.push(event);
      if (queue.length >= 20) void flush();
    },
    flush,
    destroy() { void flush(true); stopped = true; queue = []; runtime.clearInterval(timer); runtime.removeEventListener?.("pagehide", leave); },
  };
}
