import type { DatabaseSync } from "node:sqlite";
import { statisticsResponse } from "../index";
import type { MetricRow, statisticsQueries } from "../metrics";
import { transaction } from "./database";

type Group = keyof ReturnType<typeof statisticsQueries> | "summary";
type Bucket = {
  count: number; ms: number; second: number; selected: number;
  since: string; histogram: Record<string, number>;
};
const dayMs = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function merge(target: Bucket, source: Bucket) {
  target.count += source.count;
  target.ms += source.ms;
  target.second += source.second;
  target.selected += source.selected;
  for (const [ms, count] of Object.entries(source.histogram)) {
    target.histogram[ms] = (target.histogram[ms] ?? 0) + count;
  }
}

function latency(bucket: Bucket) {
  let count = 0, p50Ms = 0, p95Ms = 0;
  // Integer keys iterate in ascending order.
  for (const [ms, n] of Object.entries(bucket.histogram)) {
    if (count < bucket.count * .5) p50Ms = Number(ms);
    if (count < bucket.count * .95) p95Ms = Number(ms);
    count += n;
  }
  return { avgMs: bucket.ms / bucket.count, p50Ms, p95Ms };
}

// Batch daily aggregates instead of storing one row per client/provider event.
// Only bounded dashboard dimensions are retained, never arbitrary build IDs.
export function statistics(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_metrics (
    day TEXT, category TEXT, dimensions TEXT, data TEXT, PRIMARY KEY(day,category,dimensions)
  ) WITHOUT ROWID`);
  const get = db.prepare("SELECT data FROM daily_metrics WHERE day=? AND category=? AND dimensions=?");
  const put = db.prepare("INSERT OR REPLACE INTO daily_metrics VALUES(?,?,?,?)");
  const dirty = new Map<string, { day: string; group: Group; dimensions: string; bucket: Bucket }>();
  const cache = new Map<number, { expires: number; response: Response }>();
  function flush() {
    if (!dirty.size) return;
    transaction(db, () => {
      for (const { day, group, dimensions, bucket } of dirty.values()) {
        put.run(day, group, dimensions, JSON.stringify(bucket));
      }
    });
    dirty.clear();
  }
  function record(group: Group, fields: MetricRow, [ms = 0, second = 0, selected = 0]: number[] = []) {
    const day = date(Date.now());
    const dimensions = JSON.stringify(fields);
    const key = day + group + dimensions;
    let row = dirty.get(key);
    if (!row) {
      if (dirty.size >= 4096) flush();
      const old = get.get(day, group, dimensions);
      const bucket: Bucket = old ? JSON.parse(String(old.data)) :
        { count: 0, ms: 0, second: 0, selected: 0, since: new Date().toISOString(), histogram: {} };
      row = { day, group, dimensions, bucket };
      dirty.set(key, row);
    }
    const b = row.bucket;
    b.count++;
    b.ms += ms;
    b.second += second;
    b.selected += selected;
    // Round to two significant digits to bound the percentile histogram.
    const bin = Number(Math.round(ms).toPrecision(2));
    b.histogram[bin] = (b.histogram[bin] ?? 0) + 1;
  }
  const metrics: AnalyticsEngineDataset = {
    writeDataPoint(event) {
      const [origin = "", kind = "", , a = "", b = "", c = "", d = "", e = "", reason = ""] =
        event?.blobs?.map(String) ?? [];
      const timings = event?.doubles;
      if (origin === "auth") return record("auth", { operation: kind, outcome: a, status: b });
      if (origin === "client") {
        record("client", { kind, source: a, outcome: b, lyricsType: c, view: d, mode: e, reason }, timings);
      } else if (kind === "request") {
        record("server", { outcome: a, lyricsType: b }, timings);
        record("cache", { cache: c, outcome: a, lyricsType: b, cacheVersion: d }, timings);
      } else if (kind === "origin") {
        record("origins", { cacheVersion: d, outcome: a }, timings);
      } else if (kind === "provider") {
        record("providers", { provider: a, transport: b, stage: c, outcome: d, reason }, timings);
        if (["success", "none", "failed", "timeout"].includes(d)) record("providerLatency", { provider: a, transport: b }, timings);
      }
      if (["request", "session", "fullscreen_first", "lyrics_load", "fullscreen_load"].includes(kind)) {
        record("trend", { day: date(Date.now()), origin, kind, dimension: a });
      }
      if ((kind === "request" && a !== "cancelled") || ["lyrics_load", "lyrics_display", "fullscreen_load"].includes(kind)) {
        record("latency", { origin, kind }, timings);
      }
    }
  };
  const outcomes: AnalyticsEngineDataset = {
    writeDataPoint(event) { record("summary", { outcome: String(event?.blobs?.[0]) }); }
  };
  function read(days: number) {
    const previous = cache.get(days);
    if (previous && previous.expires > Date.now()) {
      return previous.response.clone();
    }
    flush();
    const groups = new Map<string, { group: Group; fields: MetricRow; bucket: Bucket }>();
    for (const row of db.prepare("SELECT * FROM daily_metrics WHERE day>=? ORDER BY day").iterate(date(Date.now() - (days - 1) * dayMs))) {
      const key = String(row.category) + row.dimensions;
      const bucket: Bucket = JSON.parse(String(row.data));
      const old = groups.get(key);
      if (old) merge(old.bucket, bucket);
      else groups.set(key, { group: row.category as Group, fields: JSON.parse(String(row.dimensions)), bucket });
    }
    const summary: { outcome: string; n: number }[] = [];
    const details: Record<Exclude<Group, "summary">, MetricRow[]> = {
      auth: [], server: [], providers: [], client: [], cache: [], trend: [], latency: [], origins: [], providerLatency: []
    };
    for (const { group, fields, bucket } of groups.values()) {
      if (group === "summary") { summary.push({ outcome: String(fields.outcome), n: bucket.count }); continue; }
      details[group].push({
        ...fields, count: bucket.count,
        ...(group === "auth" || group === "trend" ? {} : latency(bucket)),
        ...(group === "client" || group === "server" ? { since: bucket.since } : {}),
        ...(group === "providers" ? { retries: bucket.second, selected: bucket.selected } : {}),
        ...(group === "origins" ? { upstreamRequests: bucket.second } : {})
      });
    }
    const result = statisticsResponse(days, summary, { available: true, ...details });
    cache.set(days, { expires: Date.now() + 600_000, response: result.clone() });
    return result;
  }
  return {
    metrics, outcomes, flush, read,
    cleanup() { db.prepare("DELETE FROM daily_metrics WHERE day<?").run(date(Date.now() - 89 * dayMs)); }
  };
}
