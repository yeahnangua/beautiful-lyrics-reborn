import { Abortable, CreateAbortScope } from "@Universal/Modules/Async.ts"
import { PluginFetch as fetch } from "@Universal/Modules/Http.ts"
import { lyricsOrigin } from "../../../AutoUpdate/LyricsOrigin.ts"
import type { LyricsProvenance } from "@Universal/Types/Lyrics.ts"

type CachedLyrics = LyricsProvenance & { Type: "Syllable" | "Line" | "Static" }
export type SourceBlock = { provider: string; lyricsType: CachedLyrics["Type"]; kind?: "auto" | "manual" }

export const CachedLyricsBlock = (lyrics: CachedLyrics, blocks: readonly SourceBlock[]) => {
  if (!blocks.length) return
  // Older entries without provenance cannot be checked against a manual rule.
  if (!lyrics.Source?.Provider) return "manual"
  const match = blocks.find(block => block.provider === lyrics.Source?.Provider && block.lyricsType === lyrics.Type)
  if (match) return match.kind === "auto" ? "auto" : "manual"
}

// Query only when reusing a local response; fresh lyrics are already filtered by the Worker.
const pendingPolicies = new Map<string, Promise<SourceBlock[]>>()
export const GetCachedLyricsBlock = async (spotifyId: string, lyrics: CachedLyrics, parent: AbortSignal) => {
  parent.throwIfAborted()
  try {
    let pending = pendingPolicies.get(spotifyId)
    if (!pending) {
      const scope = CreateAbortScope(2000)
      pending = Abortable(scope.Signal, async () => {
      const response = await fetch(`${lyricsOrigin()}/lyrics-policy/${encodeURIComponent(spotifyId)}`, {
        cache: "no-store", signal: scope.Signal
      })
      if (!response.ok) throw new Error("Source policy unavailable")
      const payload = await response.json()
      if (!Array.isArray(payload?.blocks) || !payload.blocks.every((block: unknown) => {
        if (!block || typeof block !== "object") return false
        const item = block as SourceBlock
        return typeof item.provider === "string" && ["Syllable", "Line", "Static"].includes(item.lyricsType)
      })) throw new Error("Invalid source policy")
      return payload.blocks as SourceBlock[]
      }).finally(() => { pendingPolicies.delete(spotifyId); scope.Destroy() })
      pendingPolicies.set(spotifyId, pending)
      void pending.catch(() => {})
    }
    const blocks = await Abortable(parent, () => pending!)
    return CachedLyricsBlock(lyrics, blocks)
  } catch {
    // Preserve offline playback and compatibility with older servers.
    return undefined
  } finally {
    parent.throwIfAborted()
  }
}
