import { createAccessTokenProvider, getPlatformToken } from "./AccessToken.ts"
import { createLyricsSessionClient } from "./LyricsSession.ts"
import { PluginFetch as fetch } from "@Universal/Modules/Http.ts"
// Imported Types
import type SpicetifyTypes from "../Types/App/Spicetify.ts"

// Web-Modules
import { Maid } from '@Universal/Modules/Maid.ts'
import { Defer, Timeout } from '@Universal/Modules/Scheduler.ts'

// Spotify Types
export type HistoryLocation = {
	pathname: string;
	search: string;
	hash: string;
	// Spotify's own navigations carry a state object, but locations pushed as plain
	// strings (including ours) have an undefined state on current Spotify versions
	// deno-lint-ignore no-explicit-any
	state: Record<string, any> | undefined;
}

// Create our Global-Maid (keeps track of all our sub-processes)
export const GlobalMaid: Maid = new Maid()

// Development Environment Flag (useful for testing purposes)
export const IsDevelopment: boolean = import.meta.url.includes("localhost")

// Store all our Spotify Services
// deno-lint-ignore no-explicit-any
export const Spotify: typeof SpicetifyTypes = (globalThis as any).Spicetify
export let SpotifyPlayer: typeof SpicetifyTypes.Player
export let SpotifyPlatform: typeof SpicetifyTypes.Platform
export let SpotifyHistory: {
	push: ((path: HistoryLocation | string) => void);
	replace: ((path: HistoryLocation | string) => void);
	goBack: (() => void);
	goForward: (() => void);
	listen: ((listener: (location: HistoryLocation) => void) => () => void);
	location: HistoryLocation;
	entries: HistoryLocation[];
}
export let SpotifyPlaybar: typeof Spotify.Playbar
// deno-lint-ignore no-explicit-any
export let SpotifySnackbar: any
export let SpotifyInternalFetch: typeof SpicetifyTypes.CosmosAsync
export let SpotifyURI: typeof SpicetifyTypes.URI
export let SpotifyRequestBuilder: typeof SpicetifyTypes.Platform.RequestBuilder

// Handle Spotify loaded process
let MakeSpotifyReady: () => void
const SpotifyReadyPromise: Promise<void> = new Promise(resolve => MakeSpotifyReady = resolve)
export const OnSpotifyReady = SpotifyReadyPromise
{
	const CheckForServices = () => {
		// Update our service references
		SpotifyPlayer = Spotify.Player
		SpotifyPlatform = Spotify.Platform
		SpotifyHistory = SpotifyPlatform?.History
		SpotifyPlaybar = Spotify.Playbar
		// deno-lint-ignore no-explicit-any
		SpotifySnackbar = (Spotify as any).Snackbar
		SpotifyInternalFetch = Spotify.CosmosAsync
		SpotifyURI = Spotify.URI

		// Determine if we have all our services
		if (
			(SpotifyPlayer === undefined)
			|| (SpotifyPlatform === undefined)
			|| (SpotifyHistory === undefined)
			|| (SpotifyPlaybar === undefined)
			|| (SpotifySnackbar === undefined)
			|| (SpotifyInternalFetch === undefined)
			|| (SpotifyURI === undefined)
		) {
			GlobalMaid.Give(Defer(CheckForServices))
			return
		}

		if (SpotifyRequestBuilder === undefined) {
			// If everything else loaded, our Platform.RequestBuilder should be as well
			SpotifyRequestBuilder = SpotifyPlatform.RequestBuilder

			// Couldn't find it directly so we'll have to search for it (older versions of Spotify primarily)
			if (SpotifyRequestBuilder === undefined) {
				const stack: Record<string, unknown>[] = [Spotify]
				const seenInStack = new Set()
					let inspected = 0
					while (stack.length > 0 && inspected++ < 2000) {
					const searchIn = stack.pop()!
					for (
						const key
						of [
							...Object.getOwnPropertyNames(searchIn),
							...Object.getOwnPropertyNames(Object.getPrototypeOf(searchIn) || [])
						]
					) {
						// It's possible that indexing into the object will throw an error
						try {
							const value = searchIn[key]
							if (seenInStack.has(value)) {
								continue
							} else if ((value === null) || (value === undefined)) {
								continue
							} else if (typeof value === "object") {
								const prototype = Object.getPrototypeOf(value)
								if (
									(typeof(prototype.resetPendingRequests) === "function")
									&& (typeof(prototype.build) === "function")
									&& (typeof((value as Record<string, unknown>).pendingRequests) === "object")
								) {
									SpotifyRequestBuilder = value
									break
								}
			
								stack.push(value as Record<string, unknown>)
							}
				
							seenInStack.add(value)
						} catch (_) { /* Do nothing */ }
					}

					if (SpotifyRequestBuilder !== undefined) {
						break
					}
				}
			}

			// Failed to find the SpotifyRequestBuilder
			if (SpotifyRequestBuilder === undefined) {
					console.warn("SpotifyRequestBuilder unavailable; continuing without request deduplication")
			}
		}

		GlobalMaid.Give(Defer(MakeSpotifyReady))
	}
	CheckForServices()
}

// Shared requests recover after failure; each caller can independently stop waiting.
export const GetSpotifyAccessToken = createAccessTokenProvider(
	() => SpotifyInternalFetch.get("sp://oauth/v2/token"),
	() => getPlatformToken(SpotifyPlatform)
)

export const FetchLyrics = createLyricsSessionClient({
	getSpotifyToken: GetSpotifyAccessToken,
	getSpotifyClient: () => ({ appPlatform: SpotifyPlatform.PlatformData.app_platform, appVersion: SpotifyPlatform.version }),
	invalidateSpotifyToken: token => GetSpotifyAccessToken.invalidate(token)
})

// Allows for Spotify API requests to be made without CosmosASYNC (which doesn't support all endpoints anymore)
export const SpotifyFetch = (url: string): Promise<Response> => {
	return (
		GetSpotifyAccessToken()
		.then(
			accessToken => fetch(
				url,
				{
					headers: {
						"Authorization": `Bearer ${accessToken}`,
						"Spotify-App-Version": SpotifyPlatform.version,
						"App-Platform": SpotifyPlatform.PlatformData.app_platform
					}
				}
			)
		)
	)
}

// Notifications are plain text, including errors supplied by upstream services.
export const ShowNotification = (
	text: string, variant: ("info" | "success" | "warning" | "error" | "default"),
	hideAfter: number
): void => {
	SpotifySnackbar.enqueueSnackbar(
		Spotify.React.createElement(
			"div",
			null,
			text.trim()
		), {
			variant: variant,
			autoHideDuration: (hideAfter * 1000)
		}
	)
}
