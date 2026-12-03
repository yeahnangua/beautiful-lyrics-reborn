// Web-Modules
import { Maid } from "@Universal/Modules/Maid.ts"
import { lyricsLanguage, lyricsText } from "@Universal/Modules/LyricsText.ts"
import { Spotify } from "@Spices/Spicetify/Services/Session.ts"

// Spices
import {
	Song, SongChanged,
	SongLyrics, SongLyricsLoaded, HaveSongLyricsLoaded, RetrySongLyricsIfMissing
} from "@Spices/Spicetify/Services/Player/mod.ts"

// Modules
import LyricsRenderer from "../../Modules/LyricsRenderer.ts"

// Our Modules
import Icons from "./Icons.ts"
import { CreateElement } from "../Shared.ts"
import { MeasureLyricsDisplay } from "../../Modules/Metrics.ts"

// Shared Lyrics Behavior
export const CreateLyricsRenderer = (
	container: HTMLDivElement,
	maid: Maid,
	noLyricsTemplate?: string,
) => {
	const UpdateLyricsRenderer = () => {
		// Wipe our previous renderer
		maid.Clean("LyricsRenderer")
		maid.Clean("RetryLyrics")
		maid.Clean("DisplayMeasurement")

		// If we don't have lyrics we need to display that
		if (HaveSongLyricsLoaded === false) {
			if (noLyricsTemplate === undefined) {
				container.classList.remove("NoLyrics")
			}

			container.appendChild(maid.Give(CreateElement<HTMLElement>(Icons.LoadingLyrics), "LyricsRenderer"))
		} else if (SongLyrics === undefined) {
			if (noLyricsTemplate === undefined) {
				container.classList.add("NoLyrics")
			} else {
				container.appendChild(maid.Give(CreateElement<HTMLSpanElement>(noLyricsTemplate), "LyricsRenderer"))
			}
			if (Song?.Type === "Streamed") {
				const retry = maid.Give(document.createElement("button"), "RetryLyrics")
				retry.type = "button"
				retry.className = "LyricRetryButton"
				retry.textContent = lyricsText[lyricsLanguage(Spotify.Locale?.getLocale?.() ?? navigator.language)].retryLyrics
				retry.onclick = RetrySongLyricsIfMissing
				container.append(retry)
			}
		} else { // Otherwise, render our lyrics
			if (noLyricsTemplate === undefined) {
				container.classList.remove("NoLyrics")
			}

			maid.Give(
				new LyricsRenderer(container, SongLyrics),
				"LyricsRenderer"
			)
		}
		maid.Give(MeasureLyricsDisplay(container, "page", HaveSongLyricsLoaded ? SongLyrics?.Type : undefined), "DisplayMeasurement")
	}
	UpdateLyricsRenderer()
	maid.Give(SongChanged.Connect(UpdateLyricsRenderer))
	maid.Give(SongLyricsLoaded.Connect(UpdateLyricsRenderer))

	// Return the refresh method for other view controls.
	return UpdateLyricsRenderer
}
