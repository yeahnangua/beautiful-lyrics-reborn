import { Abortable, CreateAbortScope } from "@Universal/Modules/Async.ts"
import { PluginFetch as fetch } from "@Universal/Modules/Http.ts"
import { lyricsOrigin } from "../../../AutoUpdate/LyricsOrigin.ts"
// Spotify Types
import type { TrackInformationResponse, TrackInformation, TrackReleaseDate } from "../../Types/API/InternalTrackInformation.ts"
import type TrackMetadata from "../../Types/App/TrackMetadata.ts"

// Web-Modules
import { Signal, type Event } from "@Universal/Modules/Signal.ts"
import { Maid } from "@Universal/Modules/Maid.ts"
import { Defer, Timeout } from "@Universal/Modules/Scheduler.ts"

// Spicetify Services
import {
	GlobalMaid,
	OnSpotifyReady,
	SpotifyPlayer, SpotifyPlatform, SpotifyURI, SpotifyRequestBuilder,
	FetchLyrics
} from "../Session.ts"
import { GetExpireStore, type ExpirationSettings } from '../Cache.ts'
import { createTrackInformationLoader, getTrackIsrc, resolveTrackIsrc } from '../TrackInformation.ts'

// Our Modules
import {
	TransformProviderLyrics,
	type ProviderLyrics, type TransformedLyrics
} from "./LyricUtilities.ts"
import { SimplifySearchText } from "./SearchText.ts"
import { GetCachedLyricsBlock } from "./LyricsPolicy.ts"
import { LyricsFailureReason, LyricsLoadError, RequestLyrics, type LyricsLookup } from "./LyricsFetch.ts"
import { BeginLyricsMeasurement, EmitMetric } from "../../../../Source/Modules/Metrics.ts"

// Re-export some useful types
export type { TransformedLyrics }

// Create our maid for the Player
const PlayerMaid = GlobalMaid.Give(new Maid())
const PausedSeekSignal = new Signal()

// Create our signals/expose events
type TimeStepped = (deltaTime: number, skipped?: true) => void
const [
	SongChangedSignal, SongContextChangedSignal,
	SongDetailsLoadedSignal, SongLyricsLoadedSignal,
	IsPlayingChangedSignal, TimeSteppedSignal,
	IsShufflingChangedSignal, LoopModeChangedSignal,
	IsLikedChangedSignal
] = PlayerMaid.GiveItems(
	new Signal(), new Signal(),
	new Signal(), new Signal(),
	new Signal(), new Signal<TimeStepped>(),
	new Signal(), new Signal(),
	new Signal()
)
export const SongChanged: Event = SongChangedSignal.GetEvent()
export const SongContextChanged: Event = SongContextChangedSignal.GetEvent()
export const SongDetailsLoaded: Event = SongDetailsLoadedSignal.GetEvent()
export const SongLyricsLoaded: Event = SongLyricsLoadedSignal.GetEvent()
export const IsPlayingChanged: Event = IsPlayingChangedSignal.GetEvent()
export const TimeStepped: Event<TimeStepped> = TimeSteppedSignal.GetEvent()
export const IsShufflingChanged: Event = IsShufflingChangedSignal.GetEvent()
export const LoopModeChanged: Event = LoopModeChangedSignal.GetEvent()
export const IsLikedChanged: Event = IsLikedChangedSignal.GetEvent()

// Store our song state
export type DJMetadata = {
	Type: "DJ";

	Uri: string;
	Action: string;
	CoverArt: {
		Large: string;
		Big: string;
		Default: string;
		Small: string;
	};
}
export type LocalSongMetadata = {
	Type: "Local";

	Uri: string;
	Duration: number;
	CoverArt?: string;
}
export type StreamedSongMetadata = {
	Type: "Streamed";

	Uri: string;
	Id: string;
	InternalId: string;
	Duration: number;
	CoverArt: {
		Large: string;
		Big: string;
		Default: string;
		Small: string;
	};
}
export type SongMetadata = (StreamedSongMetadata | LocalSongMetadata | DJMetadata)
export let Song: (SongMetadata | undefined) = undefined

export type SongContextDetails = (
	{
		Uri: string;
		Description: string;
		CoverArt?: string;
	}
	& (
		{
			Type: "Album",
			Id: string
		}
		| {
			Type: "Playlist",
			Id: string
		}
		| {
			Type: "LocalFiles"
		}
		| {
			Type: "Other"
		}
	)
)
export let SongContext: (SongContextDetails | undefined) = undefined

export let IsLiked = false
export let HasIsLikedLoaded = false

// Static Song Helpers
export const SetIsLiked = (isLiked: boolean): (false | void) => ((isLiked !== IsLiked) && SpotifyPlayer.setHeart(isLiked))
export const GetDurationString = (): string => {
	if (Song?.Type === "DJ") {
		throw new Error("Cannot get duration of a DJ track")
	}

	const duration = (Song?.Duration ?? 0)
	const minutes = Math.floor(duration / 60)
	const seconds = Math.floor(duration % 60)
	return `${(duration >= 600) ? minutes.toString().padStart(2, "0") : minutes}:${seconds.toString().padStart(2, "0")}`
}

// Store our Playback state
export let Timestamp: number = -1
export let IsPlaying: boolean = false
export let IsShuffling: boolean = false
type LoopModeOption = ("Off" | "Song" | "Context")
export let LoopMode: LoopModeOption = "Off"

// Static Playback Helpers
export const SetLoopMode = (loopMode: LoopModeOption): void => (
	SpotifyPlayer.setRepeat(
		(loopMode === "Off") ? 0
		: (loopMode === "Context") ? 1 : 2
	)
)
export const SetIsShuffling = (isShuffling: boolean): void => SpotifyPlayer.setShuffle(isShuffling)
export const SetIsPlaying = (isPlaying: boolean): (false | void) => (
	(isPlaying !== IsPlaying)
	&& (isPlaying ? SpotifyPlayer.play() : SpotifyPlayer.pause())
)
export const SeekTo = (timestamp: number): void => {
	if (!Number.isFinite(timestamp)) return
	const positionMs = Math.round(Math.max(0, timestamp) * 1000)
	SpotifyPlayer.seek(positionMs)
	Timestamp = positionMs / 1000
	if (!IsPlaying) PausedSeekSignal.Fire()
	TimeSteppedSignal.Fire(0, true)
}
export const GetTimestampString = (): string => {
	if (Song?.Type === "DJ") {
		throw new Error("Cannot get Timestamp of a DJ track")
	}

	const duration = (Song?.Duration ?? 0)
	const minutes = Math.floor(Timestamp / 60)
	const seconds = Math.floor(Timestamp % 60)
	return `${(duration >= 600) ? minutes.toString().padStart(2, "0") : minutes}:${seconds.toString().padStart(2, "0")}`
}

// Handle our Details
export type LocalSongDetails = {
	IsLocal: true;

	Name: string;
	Album: string;
	Artists?: string[];
}
type StreamedArtistsDetails = {
	InternalId: string;
	Id: string;
	Name: string;
}
export type StreamedSongDetails = {
	IsLocal: false;

	ISRC: string | undefined;
	Name: string;
	Artists: StreamedArtistsDetails[];
	Album: {
		InternalId: string;
		Id: string;
		Artists: StreamedArtistsDetails[];
		ReleaseDate: TrackReleaseDate;
	};

	Raw: TrackInformation;
}
export type LoadedSongDetails = (LocalSongDetails | StreamedSongDetails)
export let SongDetails: (LoadedSongDetails | undefined) = undefined
export let HaveSongDetailsLoaded: boolean = false

const TrackInformationStore = GetExpireStore<TrackInformation>(
	"Player_TrackInformation", 2,
	{
		Duration: 2,
		Unit: "Weeks"
	},
	true
)
const LoadTrackInformation = createTrackInformationLoader({
	getCached: songId => TrackInformationStore.GetItem(songId),
	setCached: (songId, information) => TrackInformationStore.SetItem(songId, information),
	async fetchTrack(songId) {
		const internalId = SpotifyURI.idToHex(songId)
			if (!SpotifyRequestBuilder) throw new Error("Spotify metadata service unavailable")
		const requestBuilder = SpotifyRequestBuilder.build()
			.withHost("https://spclient.wg.spotify.com/metadata/4")
			.withPath(`/track/${internalId}`)
			.withEndpointIdentifier(`/track/${internalId}`)
		requestBuilder.UseExistingPromise = true
		const response = await requestBuilder.send() as TrackInformationResponse
		if (!response.ok) throw new Error(`Failed to load Track (${songId}) Information`)
		return response.body
	}
})
PlayerMaid.Give(() => LoadTrackInformation.destroy())
const ResolveTrackIsrc = (songId: string, parent: AbortSignal) => resolveTrackIsrc(LoadTrackInformation, songId, parent)
const SongNameFilters = [
	/\s*(?:\-|\/)\s*(?:(?:Stereo|Mono)\s*)?Remastered(?:\s*\d+)?/,
	/\s*\-\s*(?:Stereo|Mono)(?:\s*Version|\s*Mix)?/,
	/\s*\(\s*(?:Stereo|Mono)(?:\s*Mix)?\)?/
]
const FilterSongName = (songName: string): string => {
	let transformedName = songName
	for (const filter of SongNameFilters) {
		transformedName = transformedName.replace(filter, "")
	}

	return transformedName
}
const LoadSongDetails = () => {
	// Remove our prior details state
	SongDetails = undefined, HaveSongDetailsLoaded = false

	// If we have no song then we have no details
	const songAtUpdate = Song
	if ((songAtUpdate === undefined) || (songAtUpdate.Type === "DJ")) {
		HaveSongDetailsLoaded = true
		SongDetailsLoadedSignal.Fire()
		return
	}

	// If we're a local song, as of now, there will be no details stored
	if (songAtUpdate.Type === "Local") {
		SongDetails = {
			IsLocal: true,

			Name: SpotifyPlayer.data.item.name,
			Album: SpotifyPlayer.data.item.album.name,
			Artists: SpotifyPlayer.data.item.artists?.map(artist => artist.name)
		}, HaveSongDetailsLoaded = true
		SongDetailsLoadedSignal.Fire()

		return
	}

	// Otherwise, fetch our details
	{
		LoadTrackInformation(songAtUpdate.Id)
		.then(
			trackInformation => {
				// Make sure we still have the same song active
				if (Song !== songAtUpdate) {
					return
				}

				// Filter our name of any gunk we may not want
				const transformedName = FilterSongName(trackInformation.name)

				// Update our details
				SongDetails = {
					IsLocal: false,

					ISRC: getTrackIsrc(trackInformation),
					Name: transformedName,
					Artists: trackInformation.artist.map(
						artist => (
							{
								InternalId: artist.gid,
								Id: SpotifyURI.hexToId(artist.gid),
								Name: artist.name
							}
						)
					),
					Album: {
						InternalId: trackInformation.album.gid,
						Id: SpotifyURI.hexToId(trackInformation.album.gid),
						Artists: trackInformation.album.artist.map(
							artist => (
								{
									InternalId: artist.gid,
									Id: SpotifyURI.hexToId(artist.gid),
									Name: artist.name
								}
							)
						),
						ReleaseDate: trackInformation.album.date
					},

					Raw: trackInformation
				}, HaveSongDetailsLoaded = true
				SongDetailsLoadedSignal.Fire()
			}
		)
		.catch(error => {
			if (Song !== songAtUpdate) return
			console.warn("Could not load song details", error)
			HaveSongDetailsLoaded = true
			SongDetailsLoadedSignal.Fire()
		})
	}
}

// Handle our Lyrics
// Version 15 invalidates incorrect LRCLIB matches and entity/timing boundaries.
const ProviderLyricsStore = GetExpireStore<ProviderLyrics | false>(
	"Player_ProviderLyrics", 15,
	{
		Duration: 2,
		Unit: "Days"
	},
	true
)
const TransformedLyricsStore = GetExpireStore<TransformedLyrics | false>(
	"Player_TransformedLyrics", 15,
	{
		Duration: 2,
		Unit: "Days"
	},
	true
)
export const ClearLyricsCache = (): Promise<void> => (
	Promise.all(
		[
			ProviderLyricsStore.Clear(),
			TransformedLyricsStore.Clear()
		]
	).then(() => undefined)
)

// Community submissions can change at any time, including syllable lyrics.
const UnisonLyricsExpiration: ExpirationSettings = {
	Duration: 10,
	Unit: "Minutes"
}
// Other syllable lyrics can live for 30 days; lower-quality results keep the short default.
const SyllableLyricsExpiration: ExpirationSettings = {
	Duration: 30,
	Unit: "Days"
}
const LyricsCacheExpiration = (lyrics: (ProviderLyrics | TransformedLyrics | false)): (ExpirationSettings | undefined) => {
	if (lyrics === false) return undefined
	if (lyrics.Attribution?.provider === "unison") return UnisonLyricsExpiration
	return lyrics.Type === "Syllable" ? SyllableLyricsExpiration : undefined
}

export let SongProviderLyrics: (ProviderLyrics | undefined) = undefined
export let SongLyricsFromCache = false
export let SongLyrics: (TransformedLyrics | undefined) = undefined
export let HaveSongLyricsLoaded: boolean = false
const BuildLyricsRequestURL = (songId: string, songDuration: number, track = SpotifyPlayer.data?.item): string => {
	const url = new URL(`${lyricsOrigin()}/lyrics/${encodeURIComponent(songId)}`)
	const metadata = track?.metadata as unknown as (TrackMetadata | undefined)

	const trackName = metadata?.title || track?.name
	if (trackName !== undefined && trackName.length > 0) {
		url.searchParams.set("track_name", SimplifySearchText(FilterSongName(trackName)))
	}

	const artistNames = (
		track?.artists
		?.map(artist => artist.name)
		.filter((artistName): artistName is string => artistName !== undefined && artistName.length > 0)
		?? []
	)
	if ((artistNames.length === 0) && (metadata?.artist_name !== undefined) && (metadata.artist_name.length > 0)) {
		artistNames.push(metadata.artist_name)
	}
	for (const artistName of artistNames) {
		url.searchParams.append("artist_name", SimplifySearchText(artistName))
	}

	const albumName = metadata?.album_title || track?.album?.name
	if (albumName !== undefined && albumName.length > 0) {
		url.searchParams.set("album_name", SimplifySearchText(albumName))
	}

	if (Number.isFinite(songDuration) && songDuration > 0) {
		url.searchParams.set("duration", String(songDuration))
	}
	if (Song?.Type === "Streamed" && Song.Id === songId && SongDetails?.IsLocal === false && SongDetails.ISRC) {
		url.searchParams.set("isrc", SongDetails.ISRC)
	}

	return url.toString()
}
// iTunes rate-limits Cloudflare's shared egress IPs, so the Apple Music id is resolved
// client-side from the user's own IP and handed to the server via apple_id.
type AppleMusicMatch = { id: string; title: string }
const appleMusicMatches = new Map<string, AppleMusicMatch>()
// null is a completed lookup with no match; undefined is an unavailable lookup.
const ResolveAppleMusicId = (lyricsRequestURL: string, parent: AbortSignal): Promise<AppleMusicMatch | null | undefined> => {
	const cachedMatch = appleMusicMatches.get(lyricsRequestURL)
	if (cachedMatch) return Promise.resolve(cachedMatch)
	const lyricsUrl = new URL(lyricsRequestURL)
	const trackName = lyricsUrl.searchParams.get("track_name")
	const artistNames = lyricsUrl.searchParams.getAll("artist_name").filter(name => name.trim())
	const duration = Number(lyricsUrl.searchParams.get("duration"))
	if (!trackName?.trim() || artistNames.length === 0) {
		return Promise.resolve(null)
	}
	const normalize = (text: string) => SimplifySearchText(text).normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "")
	const expectedTitle = normalize(FilterSongName(trackName))
	const expectedArtists = artistNames.map(normalize).filter(Boolean)
	if (!expectedTitle || !expectedArtists.length) return Promise.resolve(null)

	const searchUrl = new URL("https://itunes.apple.com/search")
	searchUrl.searchParams.set("term", SimplifySearchText(`${trackName} ${artistNames[0]}`.trim()))
	searchUrl.searchParams.set("media", "music")
	searchUrl.searchParams.set("entity", "song")
	searchUrl.searchParams.set("limit", "10")

	const scope = CreateAbortScope(4000, parent)
	return Abortable(scope.Signal, () => (
		fetch(searchUrl.toString(), { signal: scope.Signal })
		.then(response => ((response.ok === false) ? undefined : response.json()))
		.then(
			(payload?: { results?: { trackId?: number; trackName?: string; artistName?: string; trackTimeMillis?: number }[] }) => {
				if (!Array.isArray(payload?.results)) return undefined
				const results = payload.results
				const matched = results.find(result => {
					if (!result || !Number.isSafeInteger(result.trackId) || result.trackId! <= 0
						|| typeof result.trackName !== "string" || typeof result.artistName !== "string") {
						return false
					}
					const resultArtists = [result.artistName, ...result.artistName.split(/[、,，;；&/＋+]|(?:\s+(?:feat|ft|with)\.?\s+)/i)]
						.map(normalize).filter(Boolean)
					return (
						normalize(FilterSongName(result.trackName)) === expectedTitle
						&& expectedArtists.some(artist => resultArtists.includes(artist))
						&& (
							(Number.isFinite(duration) === false) || (duration <= 0)
							|| (typeof result.trackTimeMillis === "number" && Number.isFinite(result.trackTimeMillis)
								&& result.trackTimeMillis > 0 && Math.abs((result.trackTimeMillis / 1000) - duration) <= 5)
						)
					)
				})
				return ((matched?.trackId === undefined || matched.trackName === undefined)
					? null : { id: String(matched.trackId), title: matched.trackName })
			}
		)
	 )).then(value => { if (value) { appleMusicMatches.set(lyricsRequestURL, value); while (appleMusicMatches.size > 128) appleMusicMatches.delete(appleMusicMatches.keys().next().value!) } return value }).catch(() => undefined).finally(() => scope.Destroy())
}
let lyricsController: AbortController | undefined
PlayerMaid.Give(() => lyricsController?.abort())
const lyricsPrefetches = new Map<string, {
	Controller: AbortController
	Cached: Promise<ProviderLyrics | false | undefined>
	Initial: Promise<ProviderLyrics>
	Promise: Promise<LyricsLookup<ProviderLyrics>>
}>()
const recentMisses = new Map<string, { ExpiresAt: number; ConfirmedMiss: boolean }>()
const negativeExpiration: ExpirationSettings = { Duration: 6 * 60, Unit: "Minutes" }
PlayerMaid.Give(() => {
	for (const prefetch of lyricsPrefetches.values()) prefetch.Controller.abort()
	lyricsPrefetches.clear()
	recentMisses.clear()
})

const GetRecentMiss = (songId: string): LyricsLookup<ProviderLyrics> | undefined => {
	const miss = recentMisses.get(songId)
	if (!miss) return undefined
	if (Date.now() >= miss.ExpiresAt) {
		recentMisses.delete(songId)
		return undefined
	}
	return { Value: false, ConfirmedMiss: miss.ConfirmedMiss }
}

const LyricsQuality = (lyrics: ProviderLyrics | false) => {
	if (!lyrics) return 0
	if (lyrics.ReportFallback) return 0.5
	if (lyrics.Type === "Static") return 1
	return lyrics.Type === "Line" ? 2 : 3
}

const FetchProviderLyrics = async (
	songId: string, lyricsRequestURL: string, parent: AbortSignal, foreground: boolean,
	onInitial: (lyrics: ProviderLyrics) => void | Promise<void>, refresh = false, keepCurrent = false
): Promise<LyricsLookup<ProviderLyrics>> => {
	let resolvedIsrc: string | null | undefined
	let resolvedApple: AppleMusicMatch | null | undefined
	const apple = ResolveAppleMusicId(lyricsRequestURL, parent).then(value => { resolvedApple = value; return value })
	const isrc = ResolveTrackIsrc(songId, parent).then(value => { resolvedIsrc = value }, () => undefined)

	const headers = { "X-Spotify-App-Platform": SpotifyPlatform.PlatformData.app_platform, "X-Spotify-App-Version": SpotifyPlatform.version }
	const requestURL = (code?: string | null, match?: AppleMusicMatch | null) => {
		const url = new URL(lyricsRequestURL)
		if (code) url.searchParams.set("isrc", code)
		if (match) {
			url.searchParams.set("apple_id", match.id)
			url.searchParams.set("apple_title", match.title)
		}
		if (refresh) url.searchParams.set("refresh", "1")
		return url
	}

	// Include immediately available metadata without delaying the first request.
	await Promise.resolve()
	const url = requestURL(resolvedIsrc, resolvedApple)
	let result = await RequestLyrics<ProviderLyrics>(FetchLyrics, url, headers, parent, foreground)
	parent.throwIfAborted()
	if (!result.Value || result.Value.ReportFallback || result.Value.Type !== "Syllable") {
		if (result.Value) await onInitial(result.Value)
		const matched = await Abortable(parent, () => apple)
		const newApple = matched && matched.id !== url.searchParams.get("apple_id") ? matched : undefined
		// A reported rendition is a last resort, even if it has syllable timing.
		if (!result.Value || result.Value.ReportFallback) await Abortable(parent, () => isrc)
		if ((!result.Value || result.Value.ReportFallback) && resolvedIsrc && resolvedIsrc !== url.searchParams.get("isrc")) {
			const retryURL = requestURL(resolvedIsrc, newApple)
			const candidate = await RequestLyrics<ProviderLyrics>(FetchLyrics, retryURL, headers, parent, false)
				.catch((error): LyricsLookup<ProviderLyrics> => {
					if (!result.Value) throw error
					return { Value: false }
				})
			// Apple may have been queried only in the first pass, which must also have confirmed its miss.
			if (!candidate.Value && url.searchParams.has("apple_id") && !result.ConfirmedMiss) candidate.ConfirmedMiss = false
			if (!result.Value || LyricsQuality(candidate.Value) > LyricsQuality(result.Value)) result = candidate
		} else if (newApple) {
			const supplement = requestURL(undefined, newApple)
			supplement.searchParams.set("lookup", "apple")
			const candidate = await RequestLyrics<ProviderLyrics>(FetchLyrics, supplement, headers, parent, false)
				.catch((): LyricsLookup<ProviderLyrics> => ({ Value: false }))
			if (LyricsQuality(candidate.Value) > LyricsQuality(result.Value)) result = candidate
			else if (!result.Value && !candidate.ConfirmedMiss) result.ConfirmedMiss = false
		}
		const missingMetadata = resolvedIsrc === undefined && !url.searchParams.has("isrc")
		if (!result.Value && (matched === undefined || missingMetadata)) result.ConfirmedMiss = false
	}
	parent.throwIfAborted()
	recentMisses.delete(songId)
	if (keepCurrent && !result.Value) return result
	if (!result.Value) {
		if (recentMisses.size >= 32) recentMisses.delete(recentMisses.keys().next().value!)
		recentMisses.set(songId, { ExpiresAt: Date.now() + 60_000, ConfirmedMiss: result.ConfirmedMiss === true })
	}
	if (result.Value || result.ConfirmedMiss) {
		const expiration = result.Value ? LyricsCacheExpiration(result.Value) : negativeExpiration
		await ProviderLyricsStore.SetItem(songId, result.Value, expiration).catch(error => console.warn("Could not cache lyrics", error))
	} else if (refresh) {
		await ProviderLyricsStore.DeleteItem(songId).catch(() => {})
	}
	return result
}
// Warm the lyrics cache for the upcoming queue so the next song loads from cache.
const PrefetchUpcomingLyrics = () => {
	const currentId = Song?.Type === "Streamed" ? Song.Id : undefined
	const upcoming = new Map<string, string>()
	for (const track of (SpotifyPlayer.data?.nextItems ?? []).slice(0, 2)) {
		if ((track.type !== "track") || (track.isLocal === true)) continue
		const id = SpotifyURI.from(track.uri)?.id
		if ((id === undefined) || id === currentId) continue
		const duration = (track.duration?.milliseconds ?? 0) / 1000
		upcoming.set(id, BuildLyricsRequestURL(id, duration, track))
	}
	// Keep a request when it becomes current or remains in the upcoming queue.
	for (const [id, prefetch] of lyricsPrefetches) {
		if (id !== currentId && !upcoming.has(id)) {
			prefetch.Controller.abort()
			lyricsPrefetches.delete(id)
		}
	}
	for (const [id, requestURL] of upcoming) {
		if (lyricsPrefetches.has(id) || GetRecentMiss(id)) continue
		const controller = new AbortController()
		// Retain a preview for a future foreground listener without publishing to the current song.
		let publishInitial!: (lyrics: ProviderLyrics) => void
		const initial = new Promise<ProviderLyrics>(resolve => { publishInitial = resolve })
		const cached = ProviderLyricsStore.GetItem(id).catch(() => undefined)
		const promise = cached
			.then(stored => {
				controller.signal.throwIfAborted()
				if (stored !== undefined) return { Value: stored, ConfirmedMiss: stored === false }
				return FetchProviderLyrics(id, requestURL, controller.signal, false, publishInitial)
			})
			.finally(() => {
				if (lyricsPrefetches.get(id)?.Controller === controller) lyricsPrefetches.delete(id)
			})
		lyricsPrefetches.set(id, { Controller: controller, Cached: cached, Initial: initial, Promise: promise })
		// Background failures are handled here; foreground consumers can still retry.
		promise.catch(() => undefined)
	}
}
const LoadSongLyrics = (skipCache = false, refresh = false, keepCurrent = false) => {
	BeginLyricsMeasurement()
	const measurementStarted = performance.now()
	let measurementSource = "network"
	lyricsController?.abort()
	const controller = lyricsController = new AbortController()
	PrefetchUpcomingLyrics()
	// Keep the current rendition visible during a user-initiated source change.
	if (!keepCurrent) {
		HaveSongLyricsLoaded = false, SongLyrics = undefined, SongProviderLyrics = undefined, SongLyricsFromCache = false
	}
	if (refresh) SongLyricsLoadedSignal.Fire()

	// Check if we can even possibly have lyrics
	const songAtUpdate = Song
	if ((songAtUpdate === undefined) || (songAtUpdate.Type !== "Streamed")) {
		HaveSongLyricsLoaded = true
		SongLyricsLoadedSignal.Fire()
		return
	}
	if (skipCache) {
		lyricsPrefetches.get(songAtUpdate.Id)?.Controller.abort()
		lyricsPrefetches.delete(songAtUpdate.Id)
		recentMisses.delete(songAtUpdate.Id)
	}
	let fromCache = false
	let confirmedMiss = false
	let originalLyrics: ProviderLyrics | undefined
	const lyricsRequestURL = BuildLyricsRequestURL(songAtUpdate.Id, songAtUpdate.Duration)
	const prefetch = lyricsPrefetches.get(songAtUpdate.Id)
	const showInitial = async (lyrics: ProviderLyrics) => {
		const transformed = await TransformProviderLyrics(lyrics).catch(() => { throw new LyricsLoadError("transform") })
		if (controller.signal.aborted || Song !== songAtUpdate) return
		originalLyrics = lyrics
		SongProviderLyrics = lyrics
		SongLyrics = transformed
		HaveSongLyricsLoaded = true
		SongLyricsFromCache = false
		SongLyricsLoadedSignal.Fire()
	}
	const FetchSongLyrics = async (): Promise<ProviderLyrics | false> => {
		let lookup = skipCache ? undefined : GetRecentMiss(songAtUpdate.Id)
		if (!lookup && prefetch) {
			lookup = await Abortable(controller.signal, async () => {
				const first = await Promise.race([prefetch.Promise, prefetch.Initial])
				controller.signal.throwIfAborted()
				if ("Value" in first) return first
				await showInitial(first)
				return prefetch.Promise
			}).catch(() => {
				controller.signal.throwIfAborted()
				return undefined
			})
		}
		if (lookup) measurementSource = "prefetch"
		else lookup = await FetchProviderLyrics(songAtUpdate.Id, lyricsRequestURL, controller.signal, true, showInitial, refresh, keepCurrent)
		confirmedMiss = lookup.ConfirmedMiss === true
		return lookup.Value
	}

	// Now go through the process of loading our lyrics
	{
		// First determine if we have our lyrics stored already
		return (skipCache ? Promise.resolve(undefined) : prefetch?.Cached ?? ProviderLyricsStore.GetItem(songAtUpdate.Id))
		.catch(() => undefined)
		.then(
			async providerLyrics => {
				controller.signal.throwIfAborted()
				if (providerLyrics === undefined) return FetchSongLyrics()
				fromCache = true
				confirmedMiss = providerLyrics === false
				measurementSource = "cache"
				return providerLyrics
			}
		)
		.then(async providerLyrics => {
			controller.signal.throwIfAborted()
			if (!providerLyrics || Song !== songAtUpdate) return undefined
			// The preview may already be the final response. Persist it without a second transform.
			let transformed = providerLyrics === originalLyrics ? SongLyrics : undefined
			originalLyrics = providerLyrics
			if (!transformed && !skipCache) {
				const snapshot = await TransformedLyricsStore.GetItem(songAtUpdate.Id).catch(() => undefined)
				controller.signal.throwIfAborted()
				if (snapshot && snapshot.RequestId === providerLyrics.RequestId && snapshot.LyricsHash === providerLyrics.LyricsHash) {
					return snapshot
				}
			}
			transformed ??= await TransformProviderLyrics(providerLyrics).catch(() => { throw new LyricsLoadError("transform") })
			controller.signal.throwIfAborted()
			TransformedLyricsStore.SetItem(songAtUpdate.Id, transformed, LyricsCacheExpiration(transformed))
				.catch(error => console.warn("Could not cache transformed lyrics", error))
			return transformed
		})
		.then(
			transformedLyrics => {
				// Make sure we still have the same song active
				if (Song !== songAtUpdate || controller.signal.aborted) {
					return
				}

				if (keepCurrent && !transformedLyrics) return
				// Update our lyrics
				const changed = SongLyrics !== transformedLyrics || SongProviderLyrics !== originalLyrics || !HaveSongLyricsLoaded
				SongLyrics = transformedLyrics, SongProviderLyrics = originalLyrics, SongLyricsFromCache = fromCache, HaveSongLyricsLoaded = true
				EmitMetric("lyrics_load", { durationMs: Math.round(performance.now() - measurementStarted), source: measurementSource, outcome: transformedLyrics ? "success" : "none", lyricsType: transformedLyrics?.Type ?? "none",
					...(!transformedLyrics && !confirmedMiss ? { reason: "unconfirmed" } : {}) })
				if (changed) SongLyricsLoadedSignal.Fire()
				if (fromCache && originalLyrics) {
					const capturedLyrics = originalLyrics
					void GetCachedLyricsBlock(songAtUpdate.Id, capturedLyrics, controller.signal).then(async kind => {
						if (!kind || controller.signal.aborted || Song !== songAtUpdate || SongProviderLyrics !== capturedLyrics) return
						await DeleteLyricsCache(songAtUpdate.Id)
						if (!controller.signal.aborted && Song === songAtUpdate) LoadSongLyrics(true, false, kind === "auto")
					}).catch(() => {})
				}
			}
		)
		.catch(
			error => {
				// Make sure we still have the same song active
				if (Song !== songAtUpdate || controller.signal.aborted) {
					return
				}

				console.warn(`Failed to load Lyrics for Track (${songAtUpdate.Id})`)
				console.error(error)
				EmitMetric("lyrics_load", { durationMs: Math.round(performance.now() - measurementStarted), source: measurementSource, outcome: "failed", lyricsType: "none", reason: LyricsFailureReason(error) })

				if (keepCurrent) return
				SongLyrics = undefined, SongProviderLyrics = undefined, SongLyricsFromCache = false, HaveSongLyricsLoaded = true
				SongLyricsLoadedSignal.Fire()
			}
		)
	}
}

const DeleteLyricsCache = async (id: string) => {
	lyricsPrefetches.get(id)?.Controller.abort()
	lyricsPrefetches.delete(id)
	await Promise.all([ProviderLyricsStore.DeleteItem(id), TransformedLyricsStore.DeleteItem(id)])
		.catch(() => console.warn("Could not delete blocked lyrics cache"))
}

export const RefreshReportedLyrics = async (id: string, provider: string, type: ProviderLyrics["Type"]): Promise<"saved" | "kept" | "switched"> => {
	const matches = (lyrics: ProviderLyrics | false | undefined) =>
		!!lyrics && lyrics.Source?.Provider === provider && lyrics.Type === type
	const song = Song
	const current = SongProviderLyrics
	const cached = await ProviderLyricsStore.GetItem(id).catch(() => undefined)
	if (matches(cached)) await DeleteLyricsCache(id)
	if (song?.Type !== "Streamed" || song.Id !== id || Song !== song || SongProviderLyrics !== current || !matches(current)) return "saved"
	await LoadSongLyrics(true, false, true)
	if (Song !== song) return "saved"
	return matches(SongProviderLyrics) || !SongProviderLyrics ? "kept" : "switched"
}

export const RetrySongLyricsIfMissing = () => {
	if (HaveSongLyricsLoaded && SongLyrics === undefined && Song?.Type === "Streamed") LoadSongLyrics(true, true)
}

// Wait for Spotify to be ready
OnSpotifyReady.then(
	() => {
		/*
			We override the RequestBuilder so we can store
			Send promises for track information requests.

			This is so we don't pollute the console with faulty errors/warnings
			about duplicate requests being sent around the same time.
		*/
			if (SpotifyRequestBuilder) {
				// Reset any pending requests
			SpotifyRequestBuilder.resetPendingRequests()

			// Create our override
			const originalBuildMethod = SpotifyRequestBuilder.build

			const trackPromises = new Map<string, Promise<unknown>>()
			SpotifyRequestBuilder.build = (...buildArguments: unknown[]) => {
				const builder = originalBuildMethod.call(SpotifyRequestBuilder, ...buildArguments)

				const originalOnAfterSendMethod = builder.onAfterSend
				let removeTrackPromiseId: (string | undefined)
				builder.onAfterSend = (...onAfterSendArguments: unknown[]) => {
					if (removeTrackPromiseId !== undefined) {
						trackPromises.delete(removeTrackPromiseId)
					}
					return originalOnAfterSendMethod.call(builder, ...onAfterSendArguments)
				}

				const originalSendMethod = builder.send
				builder.send = (...sendArguments: unknown[]) => {
					const isTrackInformationRequest = (
						(builder.host === "https://spclient.wg.spotify.com/metadata/4")
						&& builder.path.startsWith("/track/")
						&& builder.endpointIdentifier?.startsWith("/track/")
					)

					if (isTrackInformationRequest) {
						const existingPromise = trackPromises.get(`${builder.host}${builder.path}`)
						if (existingPromise !== undefined) {
							return existingPromise
						}
					}

					const sendPromise = originalSendMethod.call(builder, ...sendArguments)
					if (isTrackInformationRequest) {
						const trackPromiseId = `${builder.host}${builder.path}`
						trackPromises.set(trackPromiseId, sendPromise)
                        const release = () => { if (trackPromises.get(trackPromiseId) === sendPromise) trackPromises.delete(trackPromiseId) }
                        void Promise.resolve(sendPromise).then(release, release)
						removeTrackPromiseId = trackPromiseId
					}

					return sendPromise
				}

				return builder
			}

			PlayerMaid.Give(
				() => SpotifyRequestBuilder.build = originalBuildMethod,
				"RequestBuilderOverride"
			)
		}

		// Handle song updates
		{
			let startupAttempts = 0
				const OnSongChange = () => {
				PlayerMaid.Clean("SongChangeUpdate")
				if (SpotifyPlayer.data === undefined) {
					if (startupAttempts++ < 8) return PlayerMaid.Give(Timeout(Math.min(2, 0.05 * 2 ** startupAttempts), OnSongChange), "SongChangeUpdate")
                        return
				}
				if (SpotifyPlayer.data === null || SpotifyPlayer.data.item == null) {
					Song = undefined
					Timestamp = 0
					IsPlaying = false
					SongContext = undefined
					HasIsLikedLoaded = true
					IsLiked = false
					LoadSongDetails()
					LoadSongLyrics()
					SongChangedSignal.Fire()
					SongContextChangedSignal.Fire()
					IsPlayingChangedSignal.Fire()
					IsLikedChangedSignal.Fire()
					return
				}
                    startupAttempts = 0

				// Make sure that this is a Song and not any other type of track
				const track = SpotifyPlayer.data.item
				const isASong = (track.type === "track")
				const isDJ = ((track.type === "unknown") && (track.provider?.startsWith("narration") === true))
				if ((track === undefined) || ((isASong === false) && (isDJ === false))) {
					Song = undefined
				} else {
					// Set our Timestamp to 0 immediately
					Timestamp = 0

					// Create our song-information
					const metadata = (track.metadata ?? {}) as unknown as TrackMetadata
					const uri = SpotifyURI.from(track.uri)
					Song = !isDJ && metadata.is_local !== "true" && !uri?.id ? undefined : Object.freeze(
                            isDJ ? {
							Type: "DJ",

							Uri: track.uri,
							Action: track.name,
							CoverArt: {
								Large: metadata.image_xlarge_url,
								Big: metadata.image_large_url,
								Default: metadata.image_url,
								Small: metadata.image_small_url
							}
						}
						: (metadata.is_local === "true") ? {
							Type: "Local",

							Uri: track.uri,
							Duration: (SpotifyPlayer.data.duration / 1000),
							CoverArt: SpotifyPlayer.data.item.images?.[0]?.url
						}
						: {
							Type: "Streamed",

							Uri: track.uri,
							Id: uri!.id!,
							InternalId: SpotifyURI.idToHex(uri!.id!),
							Duration: (SpotifyPlayer.data.duration / 1000),
							CoverArt: {
								Large: metadata.image_xlarge_url,
								Big: metadata.image_large_url,
								Default: metadata.image_url,
								Small: metadata.image_small_url
							}
						}
					)
				}

				// Load our song details AND lyrics
				HasIsLikedLoaded = false
				LoadSongDetails()
				LoadSongLyrics()

				// Fire our events
				SongChangedSignal.Fire()

				// Determine if our context changed
				if (!SpotifyPlayer.data.hasContext || !SpotifyPlayer.data.context?.uri) {
                        if (SongContext !== undefined) { SongContext = undefined; SongContextChangedSignal.Fire() }
				} else if (
					(SongContext === undefined)
					|| (SongContext.Uri !== SpotifyPlayer.data.context.uri)
				) {
					const contextMetadata = (SpotifyPlayer.data.context.metadata ?? {}) as unknown as {
						context_description: string;
						image_url: string;
					}
					const baseSongContext = {
						Uri: SpotifyPlayer.data.context.uri,
						CoverArt: ((contextMetadata.image_url === "") ? undefined : contextMetadata.image_url),
						Description: contextMetadata.context_description
					}

					if (baseSongContext.Uri === "spotify:internal:local-files") {
						SongContext = {
							Type: "LocalFiles",
							...baseSongContext
						}
					} else {
						const uri = SpotifyURI.from(SpotifyPlayer.data.context.uri)
						if (uri?.type?.startsWith("playlist")) {
							SongContext = {
								Type: "Playlist",
								Id: uri.id!,
								...baseSongContext
							}
						} else if (uri?.type === "album") {
							SongContext = {
								Type: "Album",
								Id: uri.id!,
								...baseSongContext
							}
						} else {
							SongContext = {
								Type: "Other",
								...baseSongContext
							}
						}
					}

					SongContextChangedSignal.Fire()
				}
			}
			OnSongChange()
			SpotifyPlayer.addEventListener("songchange", OnSongChange)
			PlayerMaid.Give(() => SpotifyPlayer.removeEventListener("songchange", OnSongChange))
		}

		// Hande loop/shuffle updates
		{
			const OnUpdate = () => {
				const newIsLiked = ((Song === undefined) ? false : SpotifyPlayer.getHeart())
				if ((HasIsLikedLoaded === false) || (IsLiked !== newIsLiked)) {
					IsLiked = newIsLiked
					HasIsLikedLoaded = true
					IsLikedChangedSignal.Fire()
				}

				const newShuffleState = SpotifyPlayer.getShuffle()
				if (IsShuffling !== newShuffleState) {
					IsShuffling = newShuffleState
					IsShufflingChangedSignal.Fire()
				}

				const loopSetting = SpotifyPlayer.getRepeat()
				const newLoopMode = ((loopSetting === 0) ? "Off" : (loopSetting === 1) ? "Context" : "Song")
				if (LoopMode !== newLoopMode) {
					LoopMode = newLoopMode
					LoopModeChangedSignal.Fire()
				}
			}
			OnUpdate()
			SpotifyPlatform.PlayerAPI._events.addListener("update", OnUpdate)
			PlayerMaid.Give(() => SpotifyPlatform.PlayerAPI._events.removeListener("update", OnUpdate))
		}

		// Handle playing updates
		{
			const Update = () => {
				// If we have no data, then wait until we do
				if ((SpotifyPlayer.data === undefined) || (SpotifyPlayer.data === null)) {
					return PlayerMaid.Give(Defer(Update), "PlayingUpdate")
				}

				// Now fire our event
				const isPaused = SpotifyPlayer.data.isPaused
				if (IsPlaying === isPaused) {
					// Trigger an update and reflect our new state
					IsPlaying = !isPaused
					IsPlayingChangedSignal.Fire()

					// If we pause then stop our automatic-sync since we are guaranteed to be synced on play
					if (IsPlaying === false) {
						PlayerMaid.Clean("TimestampPositionSync")
					}
				}
			}
			Update()
			SpotifyPlayer.addEventListener("onplaypause", Update)
			PlayerMaid.Give(() => SpotifyPlayer.removeEventListener("onplaypause", Update))
		}

		// Handle timestamp updates
		{
			// Handle position syncing
			type SyncedPosition = ({ StartedSyncAt?: number; Position: number; })
			let syncedPosition: (SyncedPosition | undefined)
			let runFrame: (() => void) | undefined
			const positionController = new AbortController()
			PlayerMaid.Give(() => positionController.abort())
			let positionRevision = 0

			const syncTimings = [0.05, 0.1, 0.15, 0.75]
			let canSyncNonLocalTimestamp = (IsPlaying ? syncTimings.length : 0)
			const resetPositionSync = () => {
				positionRevision++
				syncedPosition = undefined
				canSyncNonLocalTimestamp = IsPlaying ? syncTimings.length : 0
				PlayerMaid.Clean("Timestep")
				PlayerMaid.Clean("TimestampPositionSync")
				if (IsPlaying) runFrame?.()
				void RequestPositionSync()
			}
			PlayerMaid.Give(SongChangedSignal.Connect(resetPositionSync))
			PlayerMaid.Give(IsPlayingChangedSignal.Connect(resetPositionSync))
			PlayerMaid.Give(PausedSeekSignal.Connect(() => {
				// A paused player can accept a seek without publishing a position update.
				// Recheck the last preview once, using the same timer cancelled by song/play changes.
				PlayerMaid.Give(Timeout(0.75, () => void RequestPositionSync()), "TimestampPositionSync")
			}))

			const RequestPositionSync = async () => {
				if (positionController.signal.aborted) return
				const revision = positionRevision
				const scope = CreateAbortScope(2000, positionController.signal)
				let nextSyncDelay = 1
				try {
					const isLocallyPlaying = SpotifyPlatform.PlaybackAPI._isLocal
					// Remote playback needs a bounded resync after device/song changes.
					if (isLocallyPlaying === false && canSyncNonLocalTimestamp > 0) {
						await Abortable(scope.Signal, () => SpotifyPlatform.PlayerAPI._contextPlayer.resume({}))
					}
					scope.Signal.throwIfAborted()
					if (revision !== positionRevision) return
					// Position and its monotonic anchor must describe the same instant,
					// after the async resync; otherwise its latency gets counted twice.
					const sampledAt = performance.now()
					const state = SpotifyPlatform.PlayerAPI._state
					const position = state?.positionAsOfTimestamp + (IsPlaying ? Date.now() - state?.timestamp : 0)
					if (!Number.isFinite(position)) throw new Error("Playback position unavailable")
					syncedPosition = IsPlaying ? { StartedSyncAt: sampledAt, Position: position } : { Position: position }
					if (!IsPlaying) runFrame?.()
					if (isLocallyPlaying === false) canSyncNonLocalTimestamp = Math.max(0, canSyncNonLocalTimestamp - 1)
					nextSyncDelay = isLocallyPlaying || canSyncNonLocalTimestamp === 0
							? 1 : syncTimings[syncTimings.length - canSyncNonLocalTimestamp]
				} catch { /* Playback may disconnect temporarily; retry while frames continue. */ }
				finally {
					scope.Destroy()
					if (!positionController.signal.aborted && IsPlaying && revision === positionRevision) {
						PlayerMaid.Give(Timeout(nextSyncDelay, () => void RequestPositionSync()), "TimestampPositionSync")
					}
				}
			}

			// Handle frame updating
			let lastUpdatedAt = performance.now()
			const Update = () => {
				if (positionController.signal.aborted) return
				// Make sure we have an update
				if (lastUpdatedAt === undefined) {
					lastUpdatedAt = performance.now()
					return PlayerMaid.Give(Defer(Update), "Timestep")
				}

				// Determine our frame variables
				const updatedAt = performance.now()
				const deltaTime = ((updatedAt - lastUpdatedAt) / 1000)

				// Determine if we can update our timestamp at all
				if (Song !== undefined) {
					// Store our state for determination later
					let newTimestamp: (number | undefined), fireDeltaTime = deltaTime

					// Determine if we have a synced timestamp or not
					const syncedTimestamp = (
						(syncedPosition === undefined) ? undefined
						: (
							(syncedPosition.Position / 1000)
							+ (
								(syncedPosition.StartedSyncAt === undefined) ? 0
								: ((updatedAt - syncedPosition.StartedSyncAt) / 1000)
							)
						)
					)
					syncedPosition = undefined

					// Determine how we update our newTimestamp
					if (IsPlaying) {
						if (
							(syncedTimestamp === undefined)
							|| (Math.abs(syncedTimestamp - (Timestamp + deltaTime)) < 0.075)
						) {
							newTimestamp = (Timestamp + deltaTime), fireDeltaTime = deltaTime
						} else {
							newTimestamp = syncedTimestamp, fireDeltaTime = 0
						}
					} else if (syncedTimestamp !== undefined && syncedTimestamp !== Timestamp) {
						newTimestamp = syncedTimestamp, fireDeltaTime = 0
					}

					// Determine if we should even fire
					if (newTimestamp !== undefined) {
						Timestamp = newTimestamp
						TimeSteppedSignal.Fire(fireDeltaTime, ((fireDeltaTime === 0) || undefined))
					}
				}

				// Update our monitor state
				lastUpdatedAt = updatedAt

				// Schedule us for another update
				if (IsPlaying) PlayerMaid.Give(Defer(Update), "Timestep")
			}
			runFrame = () => { lastUpdatedAt = performance.now(); Update() }

			const onPositionUpdate = () => {
				const state = SpotifyPlatform.PlayerAPI._state
				const position = state?.positionAsOfTimestamp
				if (!Number.isFinite(position)) return
				if (!IsPlaying) {
					if (position / 1000 !== Timestamp) void RequestPositionSync()
					return
				}
				if (SpotifyPlatform.PlaybackAPI._isLocal && Math.abs(position + Date.now() - state.timestamp - Timestamp * 1000) > 150) {
					PlayerMaid.Clean("TimestampPositionSync")
					void RequestPositionSync()
				}
			}
			SpotifyPlatform.PlayerAPI._events.addListener("update", onPositionUpdate)
			PlayerMaid.Give(() => SpotifyPlatform.PlayerAPI._events.removeListener("update", onPositionUpdate))

			// Rendering must start even if the first remote sync fails or hangs.
			void RequestPositionSync()
			Update()
		}
	}
)
