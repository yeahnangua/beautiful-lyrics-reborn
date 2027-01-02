import type { Database } from "./database";
import { lyricsTypes, sourceProviders, validSpotifyId } from "./source-policy";
import type { BeautifulLyrics, SourceBlock } from "./types";

export class SourceBlockError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
type BlockRow = { id: string; spotify_id: string; provider: string; lyrics_type: BeautifulLyrics["Type"]; enabled: number;
  reason: string; report_id: string | null; created_at: string; updated_at: string;
  kind: "auto" | "manual"; expires_at: string | null };
const publicRule = (row: BlockRow) => ({ id: row.id, spotifyId: row.spotify_id, provider: row.provider, lyricsType: row.lyrics_type,
  kind: row.kind, expiresAt: row.expires_at, enabled: row.enabled === 1, reason: row.reason, reportId: row.report_id, createdAt: row.created_at, updatedAt: row.updated_at });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message: string): never => { throw new SourceBlockError(400, message); };

export async function listSourceBlocks(db: Database, url: URL) {
  const filters: string[] = [];
  const values: (string | number)[] = [];
  const add = (sql: string, ...args: (string | number)[]) => { filters.push(sql); values.push(...args); };
  for (const [param, column, valid] of [
    ["spotifyId", "spotify_id", (v: string) => validSpotifyId(v)],
    ["source", "provider", (v: string) => sourceProviders.includes(v as typeof sourceProviders[number])],
    ["lyricsType", "lyrics_type", (v: string) => lyricsTypes.includes(v as BeautifulLyrics["Type"])]
  ] as const) {
    const value = url.searchParams.get(param);
    if (value) { if (!valid(value)) invalid(`Invalid ${param}`); add(`${column}=?`, value); }
  }
  const enabled = url.searchParams.get("enabled");
  if (enabled) { if (!["true", "false"].includes(enabled)) invalid("Invalid enabled filter"); add("enabled=?", enabled === "true" ? 1 : 0); }
  const cursor = url.searchParams.get("cursor");
  if (cursor) {
    const [date, id, ...extra] = cursor.split("|");
    if (!date || !id || extra.length || !Number.isFinite(Date.parse(date)) || !uuid.test(id)) invalid("Invalid cursor");
    add("(created_at < ? OR (created_at = ? AND id < ?))", date!, date!, id!);
  }
  const rows = await db.prepare(`SELECT * FROM source_blocks ${filters.length ? "WHERE " + filters.join(" AND ") : ""}
    ORDER BY created_at DESC,id DESC LIMIT 51`).bind(...values).all<BlockRow>();
  const items = rows.results.slice(0, 50);
  const last = items.at(-1);
  return { items: items.map(publicRule), nextCursor: rows.results.length > 50 && last ? `${last.created_at}|${last.id}` : null };
}

export async function sourceBlockDetail(db: Database, id: string) {
  const row = await db.prepare("SELECT * FROM source_blocks WHERE id=?").bind(id).first<BlockRow>();
  if (!row) throw new SourceBlockError(404, "Source block not found");
  const history = await db.prepare("SELECT id,created_at,enabled,reason,report_id,kind,protected_until FROM source_block_history WHERE block_id=? ORDER BY created_at,id")
    .bind(id).all<{ id: string; created_at: string; enabled: number; reason: string; report_id: string | null; kind: string; protected_until: string | null }>();
  return { ...publicRule(row), history: history.results.map(item => ({ id: item.id, createdAt: item.created_at,
    kind: item.kind, protectedUntil: item.protected_until, enabled: item.enabled === 1, reason: item.reason, reportId: item.report_id })) };
}

export async function putSourceBlock(db: Database, input: Record<string, unknown>) {
  const { spotifyId, provider, lyricsType, enabled, reason, reportId } = input;
  if (typeof spotifyId !== "string" || !validSpotifyId(spotifyId)) invalid("Invalid Spotify ID");
  if (typeof provider !== "string" || !sourceProviders.includes(provider as typeof sourceProviders[number])) invalid("Invalid provider");
  if (typeof lyricsType !== "string" || !lyricsTypes.includes(lyricsType as BeautifulLyrics["Type"])) invalid("Invalid lyrics type");
  if (typeof enabled !== "boolean") invalid("Invalid enabled flag");
  if (typeof reason !== "string" || reason.length > 2000) invalid("Invalid or overlong reason");
  if (reportId !== undefined && (typeof reportId !== "string" || !uuid.test(reportId))) invalid("Invalid report ID");
  if (reportId !== undefined) {
    const report = await db.prepare(`SELECT r.spotify_id,r.provider,s.original FROM lyric_reports r
      JOIN report_snapshots s ON s.report_id=r.id WHERE r.id=?`).bind(reportId).first<{ spotify_id: string; provider: string; original: string }>();
    if (!report) throw new SourceBlockError(404, "Report not found");
    if (report.spotify_id !== spotifyId || report.provider !== provider || JSON.parse(report.original).Type !== lyricsType) invalid("Rule does not match report");
  }
  const now = Date.now();
  const time = new Date(now).toISOString();
  const until = new Date(now + automaticLifetime).toISOString();
  const args = [spotifyId, provider, lyricsType] as [string, string, string];
  // changes() is evaluated immediately after the conditional upsert in this D1 transaction.
  // Identical concurrent/retried PUTs create neither a duplicate rule nor a history entry.
  const results = await db.batch([
    db.prepare(`INSERT INTO source_blocks(id,spotify_id,provider,lyrics_type,enabled,reason,report_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(spotify_id,provider,lyrics_type) DO UPDATE SET
      kind='manual',expires_at=NULL,
      lyrics_hash=CASE WHEN source_blocks.kind='auto' AND source_blocks.enabled=1 AND excluded.enabled=0
        THEN source_blocks.lyrics_hash END,
      enabled=excluded.enabled,reason=excluded.reason,report_id=COALESCE(excluded.report_id,source_blocks.report_id),updated_at=excluded.updated_at
      WHERE source_blocks.kind<>'manual' OR source_blocks.enabled<>excluded.enabled OR source_blocks.reason<>excluded.reason
      OR source_blocks.report_id IS NOT COALESCE(excluded.report_id,source_blocks.report_id)`)
      .bind(crypto.randomUUID(), ...args, enabled ? 1 : 0, (reason as string).trim(), reportId ?? null, time, time),
    // Restoring an automatic rule from the source editor grants the same protection as inbox undo.
    db.prepare(`INSERT INTO source_block_history(id,block_id,created_at,enabled,reason,report_id,lyrics_hash,protected_until)
      SELECT ?,id,?,enabled,reason,report_id,lyrics_hash,CASE WHEN lyrics_hash IS NOT NULL THEN ? END FROM source_blocks
      WHERE spotify_id=? AND provider=? AND lyrics_type=? AND changes()=1`).bind(crypto.randomUUID(), time, until, ...args),
    db.prepare("SELECT * FROM source_blocks WHERE spotify_id=? AND provider=? AND lyrics_type=?").bind(...args)
  ]);
  const row = results[2]?.results[0] as BlockRow | undefined;
  if (!row) throw new Error("Missing committed source block");
  return sourceBlockDetail(db, row.id);
}

export const automaticLifetime = 30 * 86400_000;

// The initiating report identifies one activation. A stale browser tab must never
// disable a newer block, or a rule that an administrator has taken over.
export async function undoAutomaticBlock(db: Database, reportId: string, activation: unknown) {
  if (typeof activation !== "string" || !uuid.test(activation)) throw new SourceBlockError(400, "Invalid activation");
  const now = Date.now();
  const time = new Date(now).toISOString();
  const until = new Date(now + automaticLifetime).toISOString();
  const results = await db.batch([
    db.prepare(`UPDATE source_blocks SET enabled=0,updated_at=?,expires_at=NULL,reason='管理员撤销自动屏蔽'
      WHERE kind='auto' AND report_id=? AND enabled=1
        AND EXISTS(SELECT 1 FROM lyric_reports WHERE id=? AND auto_block_id=?)`)
      .bind(time, activation, reportId, activation),
    db.prepare(`INSERT INTO source_block_history(id,block_id,created_at,enabled,reason,report_id,kind,lyrics_hash,protected_until)
      SELECT ?,id,?,0,reason,report_id,'manual',lyrics_hash,? FROM source_blocks
      WHERE kind='auto' AND report_id=? AND changes()=1`).bind(crypto.randomUUID(), time, until, activation),
    db.prepare(`INSERT INTO report_history(id,report_id,created_at,status,note)
      SELECT ?,id,?,status,'管理员撤销自动屏蔽，保护同一份歌词 30 天' FROM lyric_reports
      WHERE id=? AND changes()=1`).bind(crypto.randomUUID(), time, reportId)
  ]);
  if (!results[0]?.meta.changes) throw new SourceBlockError(409, "屏蔽规则已变更，请刷新");
}

export async function reviewAutomaticBlock(db: Database, trackId: string, block: SourceBlock, changed: boolean) {
  const now = Date.now();
  const time = new Date(now).toISOString();
  const reason = changed ? "歌词已更新，自动恢复" : "歌词指纹未变，续期 30 天";
  const scope = [trackId, block.provider, block.lyricsType];
  await db.batch([
    db.prepare(`UPDATE source_blocks SET enabled=?,expires_at=?,updated_at=?,reason=?
      WHERE spotify_id=? AND provider=? AND lyrics_type=? AND enabled=1 AND kind='auto' AND lyrics_hash=? AND expires_at<=?`)
      .bind(changed ? 0 : 1, changed ? null : new Date(now + automaticLifetime).toISOString(), time, reason,
        ...scope, block.autoHash, time),
    db.prepare(`INSERT INTO source_block_history(id,block_id,created_at,enabled,reason,report_id,kind,lyrics_hash)
      SELECT ?,id,?,enabled,reason,report_id,kind,lyrics_hash FROM source_blocks
      WHERE spotify_id=? AND provider=? AND lyrics_type=? AND changes()=1`).bind(crypto.randomUUID(), time, ...scope)
  ]);
}
