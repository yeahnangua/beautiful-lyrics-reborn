import { Maid } from "@Universal/Modules/Maid.ts"
import { PluginFetch as fetch } from "@Universal/Modules/Http.ts"
import { lyricsOrigin } from "../../Spices/AutoUpdate/LyricsOrigin.ts"
import { CreateAbortScope } from "@Universal/Modules/Async.ts"
import { Song, SongDetails, SongLyrics, SongProviderLyrics, SongLyricsFromCache, HaveSongLyricsLoaded, SongChanged, SongLyricsLoaded, Timestamp } from "@Spices/Spicetify/Services/Player/mod.ts"
import { Spotify, SpotifyPlayer } from "@Spices/Spicetify/Services/Session.ts"
import { GetLyricsOffset } from "./LyricsOffset.ts"
import Build from "../../build.json" with { type: "json" }
import { lyricsLanguage, lyricsText } from "@Universal/Modules/LyricsText.ts"
import { GetBuildId } from "./BuildId.ts"
import "../Stylings/LyricsFeedback.scss"

export const LyricsFeedbackButton = `<button class="ViewControl LyricsFeedbackButton" type="button" title="Report lyrics problem" aria-label="Report lyrics problem" disabled><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 21V3m0 1c5-4 9 4 15 0v10c-6 4-10-4-15 0"/></svg></button>`
let activeDialog: HTMLDialogElement | undefined
// Capture all song-dependent state synchronously, before the user starts typing.
export const CaptureLyricsFeedback = () => {
  if (Song?.Type !== "Streamed" || !HaveSongLyricsLoaded || !SongLyrics || !SongProviderLyrics) return undefined
  const currentTrack = SpotifyPlayer.data?.item
  const details = SongDetails?.IsLocal === false ? SongDetails : undefined
  const name = details?.Name || currentTrack?.name || Song.Id
  const artists = details?.Artists.map(artist => artist.Name) ?? currentTrack?.artists?.map(artist => artist.name).filter((name): name is string => !!name) ?? []
  return structuredClone({ submissionId: crypto.randomUUID(), track: { id: Song.Id, name, artists },
    source: SongProviderLyrics.Source, requestId: SongProviderLyrics.RequestId, retrievedAt: SongProviderLyrics.RetrievedAt, lyricsHash: SongProviderLyrics.LyricsHash,
    playbackPosition: Timestamp, lyricsOffset: GetLyricsOffset(), extensionVersion: Build.Version, extensionBuild: GetBuildId(),
    fromCache: SongLyricsFromCache, original: SongProviderLyrics, displayed: SongLyrics })
}
export const BindLyricsFeedbackButton = (container: HTMLElement, maid: Maid) => {
  const button = container.querySelector<HTMLButtonElement>(".LyricsFeedbackButton")!
  const labels = () => lyricsText[lyricsLanguage(Spotify.Locale?.getLocale?.() ?? navigator.language)]
  const update = () => {
    const { feedback } = labels()
    button.title = feedback
    button.setAttribute("aria-label", feedback)
    button.hidden = Song?.Type !== "Streamed" || (HaveSongLyricsLoaded && !SongLyrics)
    button.disabled = !HaveSongLyricsLoaded || !SongLyrics || !SongProviderLyrics
  }
  maid.Give(SongChanged.Connect(update))
  maid.Give(SongLyricsLoaded.Connect(update))
  update()
  const dialogs = new Set<() => void>()
  maid.Give(() => { for (const close of dialogs) close() })
  const open = () => {
    const captured = CaptureLyricsFeedback()
    if (!captured) return
    activeDialog?.close()
    const dialog = document.createElement("dialog")
    dialog.className = "BeautifulLyricsFeedback"
    dialog.setAttribute("aria-labelledby", "BeautifulLyricsFeedbackTitle")
    const t = labels()
    dialog.innerHTML = `<form><h2 id="BeautifulLyricsFeedbackTitle">${t.feedback}</h2><p class="Track"></p><p class="Hint">${t.hint}</p>
      <label>${t.category}<select name="category"><option value="other">${t.other}</option><option value="lyrics">${t.lyrics}</option><option value="timing">${t.timing}</option><option value="version">${t.version}</option><option value="display">${t.display}</option></select></label>
      <label>${t.details}<textarea name="description" maxlength="2000" rows="4" placeholder="${t.detailsHint}"></textarea></label>
      <label>${t.email}<input name="email" type="email" maxlength="254" autocomplete="email" placeholder="${t.emailHint}"></label>
      <p class="Status" role="status" aria-live="polite"></p><div class="Actions"><button class="Cancel" type="button">${t.cancel}</button><button class="Submit" type="submit">${t.submit}</button></div></form>`
    dialog.querySelector(".Track")!.textContent = captured.track.name + (captured.track.artists.length ? " · " + captured.track.artists.join(", ") : "")
    const form = dialog.querySelector("form")!
    const submit = dialog.querySelector<HTMLButtonElement>(".Submit")!
    const cancel = dialog.querySelector<HTMLButtonElement>(".Cancel")!
    const status = dialog.querySelector<HTMLElement>(".Status")!
    const controller = new AbortController()
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      controller.abort()
      dialog.remove()
      dialogs.delete(close)
      if (activeDialog === dialog) activeDialog = undefined
      if (button.isConnected) button.focus()
    }
    const close = () => { dialog.close(); cleanup() }
    dialogs.add(close)
    dialog.addEventListener("close", cleanup, { once: true })
    cancel.addEventListener("click", close)
    form.addEventListener("submit", async event => {
      event.preventDefault()
      if (submit.disabled || closed) return
      submit.disabled = true
      status.textContent = t.sending
      const fields = new FormData(form)
      const scope = CreateAbortScope(15_000, controller.signal)
      try {
        const response = await fetch(lyricsOrigin() + "/reports", { method: "POST", headers: { "Content-Type": "application/json" }, signal: scope.Signal,
          body: JSON.stringify({ ...captured, category: fields.get("category"), description: fields.get("description"), email: fields.get("email") }) })
        if (response.status === 429) {
          status.textContent = t.rateLimited
          submit.disabled = false
          return
        }
        if (!response.ok) throw new Error(t.failed)
        const result = await response.json()
        if (typeof result.id !== "string") throw new Error(t.failed)
        if (closed) return
        status.textContent = `${t.saved} · ${result.id}`
        for (const field of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")) field.disabled = true
        submit.hidden = true
        cancel.textContent = t.done
      } catch (error) {
        if (closed) return
        status.textContent = error instanceof Error && error.name === "TimeoutError" ? t.timedOut : t.failed
        submit.disabled = false
      } finally { scope.Destroy() }
    })
    document.body.append(dialog)
    activeDialog = dialog
    dialog.showModal()
    dialog.querySelector<HTMLSelectElement>("select")!.focus()
  }
  button.addEventListener("click", open)
  maid.Give(() => button.removeEventListener("click", open))
}
