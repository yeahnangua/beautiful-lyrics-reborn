import type { Database } from "./database";
import type { BeautifulLyrics, LyricsSource, SourceBlock } from "./types";

export { sourceProviders } from "./source-providers";
export const lyricsTypes = ["Syllable", "Line", "Static"] as const;
export const validSpotifyId = (value: string): boolean => /^[a-zA-Z0-9]+$/.test(value) && value.length <= 100;

export function providerName(name: string): string {
  const aliases: Record<string, string> = { "qq music": "qqmusic" };
  return aliases[name] ?? name.replace(/ direct$/, "");
}

export function candidateSource(name: string, lyrics: BeautifulLyrics): LyricsSource {
  return lyrics.Source ?? {
    Provider: providerName(name),
    Transport: providerName(name) === "applemusic" ? "lyrically" : "direct"
  };
}

export function isSourceBlocked(blocks: readonly SourceBlock[], provider: string, type: BeautifulLyrics["Type"]): boolean {
  return blocks.some(block => !block.autoHash && block.provider === provider && block.lyricsType === type);
}

export async function loadSourcePolicy(db: Database | undefined, spotifyId: string): Promise<SourceBlock[]> {
  if (!db) return [];
  const rows = await db.prepare(`SELECT provider,lyrics_type,kind,lyrics_hash,expires_at FROM source_blocks
    WHERE spotify_id=? AND enabled=1 ORDER BY provider,lyrics_type`)
    .bind(spotifyId).all<{ provider: string; lyrics_type: BeautifulLyrics["Type"]; kind: string; lyrics_hash: string; expires_at: string }>();
  const now = new Date().toISOString();
  return rows.results.map(row => ({ provider: row.provider, lyricsType: row.lyrics_type,
    ...(row.kind === "auto" ? { autoHash: row.lyrics_hash, ...(row.expires_at <= now ? { reviewDue: true } : {}) } : {}) }));
}
