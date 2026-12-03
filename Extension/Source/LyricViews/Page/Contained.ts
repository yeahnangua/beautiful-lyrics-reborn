import { BindLyricsFeedbackButton, LyricsFeedbackButton } from "../../Modules/LyricsFeedback.ts"
import { lyricsLanguage, lyricsText } from "@Universal/Modules/LyricsText.ts"
// Styles
import "./style.scss"

// Web-Modules
import { Maid, Giveable } from "@Universal/Modules/Maid.ts"
import { Timeout } from "@Universal/Modules/Scheduler.ts"

// Spices
import {
	Spotify,
	SpotifyHistory
} from "@Spices/Spicetify/Services/Session.ts"
import { Song, SongChanged } from "@Spices/Spicetify/Services/Player/mod.ts"

// Modules
import {
	LyricsOffsetStep, LyricsOffsetChanged,
	AdjustLyricsOffset, SetLyricsOffset, GetLyricsOffsetString
} from "../../Modules/LyricsOffset.ts"

// Our Modules
import { CreateLyricsRenderer } from "./Shared.ts"
import { CreateElement, ApplyDynamicBackground } from "../Shared.ts"

// Templates
const Container = `
	<div class="BeautifulLyricsPage Contained">
		<div class="Content"></div>
	</div>
`
const Header = `
	<div class="ViewControls">
		${LyricsFeedbackButton}
		<button id="Github" class="ViewControl">
			<svg role="img" height="16" width="16" aria-hidden="true" viewBox="0 0 16 16" data-encore-id="icon" class="Svg-sc-ytk21e-0 Svg-img-16-icon">
				<path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.55 7.55 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8z"></path>
			</svg>
		</button>
		<button id="Cinema" class="ViewControl">
			<svg role="img" height="16" width="16" aria-hidden="true" viewBox="0 0 16 16" data-encore-id="icon" class="Svg-sc-ytk21e-0 Svg-img-16-icon">
				<path d="M14.55 1c.8 0 1.45.65 1.45 1.45V7h-1.5V2.5h-13v11h5.507V15H1.45C.65 15 0 14.35 0 13.55V2.45C0 1.65.65 1 1.45 1h13.1z"></path><path d="M16 9.757a.75.75 0 0 0-.75-.75H9.068L6.56 6.5h1.385a.75.75 0 1 0 0-1.5H4v3.946a.75.75 0 0 0 1.5 0V7.561l3.076 3.075v3.614c0 .414.336.75.75.75h5.925a.75.75 0 0 0 .75-.75V9.757z"></path>
			</svg>
		</button>
		<div class="LyricsOffsetControl">
			<button id="LyricsOffset" class="ViewControl">
				<svg role="img" height="16" width="16" aria-hidden="true" viewBox="0 0 16 16" data-encore-id="icon" class="Svg-sc-ytk21e-0 Svg-img-16-icon">
					<path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8z"></path>
					<path d="M8 3.25a.75.75 0 0 1 .75.75v3.69l2.28 2.28a.75.75 0 1 1-1.06 1.06L7.47 8.53A.75.75 0 0 1 7.25 8V4A.75.75 0 0 1 8 3.25z"></path>
				</svg>
			</button>
			<div class="LyricsOffsetPopup">
				<button class="Step Decrease">
					<svg role="img" height="16" width="16" aria-hidden="true" viewBox="0 0 16 16">
						<path d="M1.5 8a.75.75 0 0 1 .75-.75h11.5a.75.75 0 0 1 0 1.5H2.25A.75.75 0 0 1 1.5 8z"></path>
					</svg>
				</button>
				<button class="Value"></button>
				<button class="Step Increase">
					<svg role="img" height="16" width="16" aria-hidden="true" viewBox="0 0 16 16">
						<path d="M8 1.5a.75.75 0 0 1 .75.75v5h5a.75.75 0 0 1 0 1.5h-5v5a.75.75 0 0 1-1.5 0v-5h-5a.75.75 0 0 1 0-1.5h5v-5A.75.75 0 0 1 8 1.5z"></path>
					</svg>
				</button>
			</div>
		</div>
	</div>
`.trim()
const NoLyrics = () => `<span class="NoLyrics">${lyricsText[lyricsLanguage(Spotify.Locale?.getLocale?.() ?? navigator.language)].missing}</span>`

// Query Constants
const HeaderQuery = ".main-view-container__scroll-node-child-spacer, .main-view-container__scroll-node-child"

// Store where we last were before a Page opened
let LastPageLocation: (string | undefined)

// Class
export default class PageView implements Giveable {
	// Private Properties
	private readonly Maid = new Maid()

	// Public Properties
	public readonly Closed = this.Maid.Destroyed

	// Constructor
	constructor(page: HTMLDivElement, isLegacy: boolean) {
		// Determine our last-page
		const lastPage = SpotifyHistory.entries[SpotifyHistory.entries.length - 2]
		if ((lastPage !== undefined) && (lastPage.pathname.startsWith("/BeautifulLyrics") === false)) {
			LastPageLocation = lastPage.pathname
		}

		// Create our container/header
		const container = this.Maid.Give(CreateElement<HTMLDivElement>(Container))
		const header = this.Maid.Give(CreateElement<HTMLDivElement>(Header))
		BindLyricsFeedbackButton(header, this.Maid)

		// Apply our dynamic background
		ApplyDynamicBackground(container, this.Maid)

		// Handle lyric-rendering changes
		const content = container.querySelector<HTMLDivElement>(".Content")!
		const UpdateLyricsRenderer = CreateLyricsRenderer(content, this.Maid, NoLyrics())

		// Handle our controls
		{
			// Grab our controls
			const githubButton = header.querySelector<HTMLButtonElement>("#Github")!
			const changeButton = header.querySelector<HTMLButtonElement>("#Cinema")!
			const offsetControl = header.querySelector<HTMLDivElement>(".LyricsOffsetControl")!

			// Handle our lyrics-offset button/popup
			{
				const offsetButton = offsetControl.querySelector<HTMLButtonElement>("#LyricsOffset")!
				const decreaseButton = offsetControl.querySelector<HTMLButtonElement>(".Decrease")!
				const increaseButton = offsetControl.querySelector<HTMLButtonElement>(".Increase")!
				const valueButton = offsetControl.querySelector<HTMLButtonElement>(".Value")!

				// Create our tooltips
				const tooltips = [
					Spotify.Tippy(offsetButton, { ...Spotify.TippyProps, content: "Adjust Lyrics Timing" }),
					Spotify.Tippy(decreaseButton, { ...Spotify.TippyProps, content: `Delay Lyrics ${LyricsOffsetStep}s` }),
					Spotify.Tippy(increaseButton, { ...Spotify.TippyProps, content: `Advance Lyrics ${LyricsOffsetStep}s` }),
					Spotify.Tippy(valueButton, { ...Spotify.TippyProps, content: "Reset" })
				]
				this.Maid.Give(() => tooltips.forEach(tooltip => tooltip.destroy()))

				// Handle displaying our current offset
				const UpdateValue = () => valueButton.textContent = GetLyricsOffsetString()
				UpdateValue()
				this.Maid.Give(LyricsOffsetChanged.Connect(UpdateValue))

				// Handle opening/closing our popup
				const SetPopupOpen = (isOpen: boolean) => offsetControl.classList.toggle("Open", isOpen)
				offsetButton.addEventListener(
					"click",
					() => SetPopupOpen(offsetControl.classList.contains("Open") === false)
				)

				const OnPointerDown = (event: PointerEvent) => {
					if (offsetControl.contains(event.target as Node) === false) {
						SetPopupOpen(false)
					}
				}
				const OnKeyDown = (event: KeyboardEvent) => {
					if (event.key === "Escape") {
						SetPopupOpen(false)
					}
				}
				document.addEventListener("pointerdown", OnPointerDown)
				document.addEventListener("keydown", OnKeyDown)
				this.Maid.Give(() => document.removeEventListener("pointerdown", OnPointerDown))
				this.Maid.Give(() => document.removeEventListener("keydown", OnKeyDown))

				// Handle adjusting our offset
				decreaseButton.addEventListener("click", () => AdjustLyricsOffset(-LyricsOffsetStep))
				increaseButton.addEventListener("click", () => AdjustLyricsOffset(LyricsOffsetStep))
				valueButton.addEventListener("click", () => SetLyricsOffset(0))
			}

			// Handle our github button
			{
				const githubTooltip = Spotify.Tippy(
					githubButton,
					{
						...Spotify.TippyProps,
						content: "Star this project? It helps a lot. ❤️"
					}
				)
				this.Maid.Give(() => githubTooltip.destroy())

				githubButton.addEventListener(
					"click",
					() => globalThis.open("https://github.com/yeahnangua/beautiful-lyrics-reborn", "_blank", "noopener,noreferrer")
				)
			}

			// Handle our change button
			{
				const changeTooltip = Spotify.Tippy(
					changeButton,
					{
						...Spotify.TippyProps,
						content: "Enter Cinema"
					}
				)
				this.Maid.Give(() => changeTooltip.destroy())

				changeButton.addEventListener(
					"click",
					() => SpotifyHistory.push("/BeautifulLyrics/Fullscreen")
				)
			}

		}

		// Now parent our container/header
		if (isLegacy) {
			page.style.containerType = "inline-size"
			this.Maid.Give(() => page.style.containerType = "")
		}
		container.appendChild(header)
		page.appendChild(container)

		// Handle watching for no-songs
		{
			const CheckForSongExistence = () => {
				if (Song === undefined) {
					this.Close()
				}
			}

			this.Maid.Give(SongChanged.Connect(CheckForSongExistence))
			this.Maid.Give(Timeout(1, CheckForSongExistence))
		}
	}

	// Public Methods
	public Close() {
		// If we have a last-page then go there
		if (LastPageLocation !== undefined) {
			return SpotifyHistory.push(LastPageLocation)
		}

		// Otherwise, send us home
		SpotifyHistory.push("/")
	}

	// Deconstructor
	public Destroy() {
		this.Maid.Destroy()
	}
}
