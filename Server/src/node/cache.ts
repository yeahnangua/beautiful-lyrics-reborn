import { cachePath, type OriginBinding, type OriginEnvelope } from "../cache";
import { createLyricsOrigin, type LyricsOriginEnv } from "../lyrics-origin";
import type { LyricsService } from "../service";

type Entry = { body: string; status: number; expires: number; bytes: number };
const reply = (entry: Entry, status: string) => new Response(entry.body, {
  status: entry.status, headers: { "Content-Type": "application/json", "CF-Cache-Status": status }
});

// Only the internal envelope is shared. Authentication and source policy checks
// run on every public request, even when joining an in-flight lookup.
export function localOrigin(service: LyricsService, env: LyricsOriginEnv, capacity: number): OriginBinding {
  const run = createLyricsOrigin(service);
  const entries = new Map<string, Entry>();
  const pending = new Map<string, Promise<Entry>>();
  let bytes = 0;
  function remove(key: string) {
    bytes -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
  }
  async function fill(key: string, request: Request) {
    const response = await run(request, env);
    const body = await response.text();
    const expires = response.ok && response.headers.get("Cache-Control")?.startsWith("public,")
      ? (JSON.parse(body) as OriginEnvelope).expiresAt ?? 0 : 0;
    const entry = { body, status: response.status, expires, bytes: 2 * (key.length + body.length) + 256 };
    if (expires > Date.now() && entry.bytes <= capacity) {
      while (bytes + entry.bytes > capacity) remove(entries.keys().next().value!);
      entries.set(key, entry);
      bytes += entry.bytes;
    }
    return entry;
  }
  return {
    async fetch(request, init) {
      if (init?.cache === "no-store") return run(request, env);
      const key = new URL(request.url).pathname;
      const hit = entries.get(key);
      if (hit && hit.expires > Date.now()) {
        entries.delete(key);
        entries.set(key, hit);
        return reply(hit, "HIT");
      }
      remove(key);
      let work = pending.get(key);
      if (!work) {
        work = fill(key, request).finally(() => pending.delete(key));
        pending.set(key, work);
      }
      return reply(await work, "MISS");
    },
    async purgeEntry(identity) { remove(cachePath(identity)); }
  };
}

export function perMinute(limit: number): RateLimit {
  const counts = new Map<string, number>();
  let minute = 0;
  return {
    async limit({ key }) {
      const now = Math.floor(Date.now() / 60_000);
      if (now !== minute) { counts.clear(); minute = now; }
      const count = counts.get(key) ?? 0;
      if (count >= limit || (!count && counts.size >= 100_000)) return { success: false };
      counts.set(key, count + 1);
      return { success: true };
    }
  };
}
