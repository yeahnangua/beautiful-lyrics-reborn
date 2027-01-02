import type { Database } from "./database";
import { sha256 } from "./diagnostics";
import { reportSubject, type ReportProof } from "./lyrics-auth";
import { automaticLifetime } from "./source-blocks";
import { sourceProviders } from "./source-policy";
import type { BeautifulLyrics } from "./types";

const hour = 3600_000;
const day = 24 * hour;
const reasons = new Map([["lyrics", "歌词错误"], ["timing", "时间轴不同步"], ["version", "歌曲版本不匹配"]]);

export async function automaticFeedback(db: Database, id: string, now: number, network: string,
  secret: string | undefined, token: unknown, report: {
    category: string; track: { id: string }; source: { Provider: string } | undefined; original: BeautifulLyrics;
    requestId: string; retrievedAt: string; lyricsHash: string;
  }) {
  const reason = reasons.get(report.category);
  const provider = report.source?.Provider;
  if (!reason || !provider || !sourceProviders.some(name => name === provider)) return [];
  const proof: ReportProof = { trackId: report.track.id, provider, lyricsType: report.original.Type,
    requestId: report.requestId, retrievedAt: report.retrievedAt, lyricsHash: report.lyricsHash };
  const subject = await reportSubject(secret, token, proof, now);
  if (!subject) return [];

  const key = [proof.trackId, proof.provider, proof.lyricsType];
  const [tokenKey, networkKey, group] = await Promise.all([
    sha256("report-subject:" + subject), sha256("report-network:" + network),
    sha256(JSON.stringify([...key, proof.lyricsHash, report.category]))
  ]);
  const time = new Date(now).toISOString();
  const sinceHour = new Date(now - hour).toISOString();
  const sinceDay = new Date(now - day).toISOString();
  const expires = new Date(now + automaticLifetime).toISOString();

  // All statements run in the report insertion transaction. Only the winner of
  // the submission_id conflict has this fresh id. Count actual activations, not
  // retries, duplicates, manual blocks, expired-rule reviews or protected reports.
  return [
    db.prepare(`UPDATE lyric_reports SET group_key=?,auto_block_id=(SELECT h.report_id FROM source_blocks b
      JOIN source_block_history h ON b.id=h.block_id WHERE b.spotify_id=? AND b.provider=? AND b.lyrics_type=?
        AND h.lyrics_hash=? AND h.protected_until>? ORDER BY h.protected_until DESC LIMIT 1)
      WHERE id=?`).bind(group, ...key, proof.lyricsHash, time, id),
    db.prepare(`UPDATE lyric_reports SET action=CASE
      WHEN EXISTS(SELECT 1 FROM source_blocks WHERE spotify_id=? AND provider=? AND lyrics_type=?
        AND kind='manual' AND enabled=1) THEN 'recorded'
      WHEN auto_block_id IS NOT NULL THEN 'protected'
      WHEN EXISTS(SELECT 1 FROM source_blocks WHERE spotify_id=? AND provider=? AND lyrics_type=?
        AND kind='auto' AND enabled=1) THEN 'already_blocked'
      WHEN (SELECT count(*) FROM auto_block_events WHERE token_key=? AND created_at>?) >= 5
        OR (SELECT count(*) FROM auto_block_events WHERE network_key=? AND created_at>?) >= 10
        OR (SELECT count(*) FROM auto_block_events WHERE network_key=? AND created_at>?) >= 20
        OR (SELECT count(*) FROM auto_block_events WHERE spotify_id=? AND created_at>?) >= 2
        OR (SELECT count(*) FROM auto_block_events WHERE created_at>?) >= 200 THEN 'limited'
      ELSE 'blocked' END WHERE id=?`).bind(...key, ...key,
        tokenKey, sinceHour, networkKey, sinceHour, networkKey, sinceDay, proof.trackId, sinceDay, sinceDay, id),
    db.prepare(`INSERT INTO source_blocks(id,spotify_id,provider,lyrics_type,enabled,reason,report_id,created_at,updated_at,kind,lyrics_hash,expires_at)
      SELECT ?,spotify_id,provider,?,1,?,id,?,?, 'auto',?,? FROM lyric_reports WHERE id=? AND action='blocked'
      ON CONFLICT(spotify_id,provider,lyrics_type) DO UPDATE SET enabled=1,kind='auto',reason=excluded.reason,
        report_id=excluded.report_id,updated_at=excluded.updated_at,lyrics_hash=excluded.lyrics_hash,expires_at=excluded.expires_at`)
      .bind(crypto.randomUUID(), proof.lyricsType, reason, time, time, proof.lyricsHash, expires, id),
    db.prepare(`INSERT INTO source_block_history(id,block_id,created_at,enabled,reason,report_id,kind,lyrics_hash)
      SELECT ?,id,?,1,reason,report_id,kind,lyrics_hash FROM source_blocks WHERE report_id=? AND kind='auto'`)
      .bind(crypto.randomUUID(), time, id),
    db.prepare(`INSERT INTO auto_block_events(report_id,created_at,spotify_id,token_key,network_key)
      SELECT id,created_at,spotify_id,?,? FROM lyric_reports WHERE id=? AND action='blocked'`).bind(tokenKey, networkKey, id),
    db.prepare(`UPDATE lyric_reports SET status='resolved',auto_block_id=(SELECT report_id FROM source_blocks
      WHERE spotify_id=? AND provider=? AND lyrics_type=? AND kind='auto' AND enabled=1)
      WHERE id=? AND action IN ('blocked','already_blocked')`).bind(...key, id),
    db.prepare(`INSERT INTO report_history(id,report_id,created_at,status,note)
      SELECT ?,id,created_at,status,CASE WHEN action='blocked' THEN '已自动屏蔽' ELSE '已有自动屏蔽规则' END
      FROM lyric_reports WHERE id=? AND action IN ('blocked','already_blocked')`).bind(crypto.randomUUID(), id)
  ];
}

// Derive the current state rather than replaying an obsolete action after undo.
export const reportOutcome = `CASE WHEN r.action IN ('blocked','already_blocked') AND NOT EXISTS(
    SELECT 1 FROM source_blocks b WHERE b.report_id=r.auto_block_id AND b.kind='auto' AND b.enabled=1)
    THEN 'revoked' ELSE r.action END AS action`;
export const reportSummary = `${reportOutcome},
  (SELECT report_id FROM source_blocks WHERE report_id=r.auto_block_id AND kind='auto' AND enabled=1) AS autoBlockId,
  (SELECT expires_at FROM source_blocks WHERE report_id=r.auto_block_id AND kind='auto' AND enabled=1) AS expiresAt,
  (SELECT max(protected_until) FROM source_block_history WHERE report_id=r.auto_block_id) AS protectedUntil,
  CASE WHEN r.group_key IS NULL THEN 1 ELSE (SELECT count(*) FROM lyric_reports WHERE group_key=r.group_key) END AS reportCount`;
