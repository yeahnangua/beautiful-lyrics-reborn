import { withSource, recordMatch } from "./matched-title";
import { contextFetch, getFetchContext, recordUpstreamResult } from "./request";
import { convertSpotifyLyricsPayload } from "../convert/spotify";
import type { BeautifulLyrics, RequestContext, SpotifyClientContext, SpotifyProvider, TrackMetadata } from "../types";

type FetchLike = typeof fetch;

type SpotifyTrackResponse = {
  id: string;
  name: string;
  duration_ms?: number;
  album?: {
    name?: string;
  };
  artists?: Array<{
    name?: string;
  }>;
  external_ids?: {
    isrc?: string;
  };
};

type SpotifyInternalTrackResponse = {
  gid?: string;
  name?: string;
  duration?: number;
  album?: {
    name?: string;
  };
  artist?: Array<{
    name?: string;
  }>;
  external_id?: Array<{
    type?: string;
    id?: string;
  }>;
};

const spotifyLyricsBaseUrl = "https://spclient.wg.spotify.com/color-lyrics/v2/track";
const spotifyTrackBaseUrl = "https://api.spotify.com/v1/tracks";
const spotifyInternalTrackBaseUrl = "https://spclient.wg.spotify.com/metadata/4/track";
const spotifyBase62Alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

function spotifyHeaders(accessToken: string, clientContext?: SpotifyClientContext): HeadersInit {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "App-Platform": clientContext?.appPlatform ?? "WebPlayer",
    "Spotify-App-Version": clientContext?.appVersion ?? "1.2.0"
  };
}

async function getJson(
  fetchImpl: FetchLike,
  url: string,
  accessToken: string,
  clientContext: SpotifyClientContext | undefined,
  operation: "lyrics" | "metadata"
): Promise<unknown | undefined> {
  const response = await fetchImpl(url, {
    headers: spotifyHeaders(accessToken, clientContext), redirect: "manual", cache: "no-store"
  });
  recordUpstreamResult(getFetchContext(fetchImpl), { operation });

  if (response.ok === false) {
    recordUpstreamResult(getFetchContext(fetchImpl), { result: operation === "lyrics" && response.status === 404 ? "no_lyrics" : "http_error" });
    return undefined;
  }

  try {
    return await response.json();
  } catch {
    recordUpstreamResult(getFetchContext(fetchImpl), { result: "invalid_payload" });
    return undefined;
  }
}

export function spotifyTrackIdToGid(trackId: string): string {
  let value = 0n;
  for (const character of trackId) {
    const digit = spotifyBase62Alphabet.indexOf(character);
    if (digit < 0) {
      throw new Error(`Invalid Spotify track id character: ${character}`);
    }

    value = value * 62n + BigInt(digit);
  }

  return value.toString(16).padStart(32, "0");
}

function convertWebTrack(trackId: string, payload: SpotifyTrackResponse): TrackMetadata {
  const track: TrackMetadata = {
    id: payload.id || trackId,
    name: payload.name,
    artists: payload.artists?.map((artist) => artist.name).filter((name): name is string => Boolean(name)) ?? []
  };

  if (payload.album?.name !== undefined) {
    track.album = payload.album.name;
  }

  if (payload.duration_ms !== undefined) {
    track.durationSeconds = payload.duration_ms / 1000;
  }

  if (payload.external_ids?.isrc !== undefined) {
    track.isrc = payload.external_ids.isrc;
  }

  return track;
}

function convertInternalTrack(trackId: string, payload: SpotifyInternalTrackResponse): TrackMetadata | undefined {
  if (payload.name === undefined) {
    return undefined;
  }

  const track: TrackMetadata = {
    id: trackId,
    name: payload.name,
    artists: payload.artist?.map((artist) => artist.name).filter((name): name is string => Boolean(name)) ?? []
  };

  if (payload.album?.name !== undefined) {
    track.album = payload.album.name;
  }

  if (payload.duration !== undefined) {
    if (Number.isFinite(payload.duration) && payload.duration > 0) track.durationSeconds = payload.duration / 1000;
  }

  const isrc = payload.external_id?.find((externalId) => externalId.type === "isrc")?.id;
  if (isrc !== undefined) {
    track.isrc = isrc;
  }

  return track;
}

function createSpotifyProviderImplementation(fetchImpl: FetchLike = fetch): SpotifyProvider {
  return {
    async getLyrics(
      trackId: string,
      accessToken: string,
      clientContext?: SpotifyClientContext
    ): Promise<BeautifulLyrics | undefined> {
      recordMatch(getFetchContext(fetchImpl), { Provider: "spotify", Transport: "direct", TrackId: trackId });
      const url = `${spotifyLyricsBaseUrl}/${encodeURIComponent(trackId)}?format=json&vocalRemoval=false&market=from_token`;
      const payload = await getJson(fetchImpl, url, accessToken, clientContext, "lyrics");
      if (payload === undefined) {
        return undefined;
      }

      const lyrics = convertSpotifyLyricsPayload(payload as Parameters<typeof convertSpotifyLyricsPayload>[0]);
      recordUpstreamResult(getFetchContext(fetchImpl), { result: lyrics ? "found" : "no_lyrics" });

      return withSource(lyrics, { Provider: "spotify", Transport: "direct", TrackId: trackId });
    },

    async getTrackMetadata(
      trackId: string,
      accessToken: string,
      clientContext?: SpotifyClientContext
    ): Promise<TrackMetadata | undefined> {
      const webUrl = `${spotifyTrackBaseUrl}/${encodeURIComponent(trackId)}?market=from_token`;
      const webPayload = (await getJson(
        fetchImpl,
        webUrl,
        accessToken,
        clientContext,
        "metadata"
      )) as
        | SpotifyTrackResponse
        | undefined;
      if (webPayload !== undefined) {
        recordUpstreamResult(getFetchContext(fetchImpl), { result: "found" });
        return convertWebTrack(trackId, webPayload);
      }

      const gid = spotifyTrackIdToGid(trackId);
      const internalUrl = `${spotifyInternalTrackBaseUrl}/${gid}`;
      const internalPayload = (await getJson(
        fetchImpl,
        internalUrl,
        accessToken,
        clientContext,
        "metadata"
      )) as
        | SpotifyInternalTrackResponse
        | undefined;
      if (internalPayload === undefined) {
        return undefined;
      }

      const metadata = convertInternalTrack(trackId, internalPayload);
      recordUpstreamResult(getFetchContext(fetchImpl), { result: metadata ? "found" : "invalid_payload" });
      return metadata;
    }
  };
}

export const spotifyProvider = createSpotifyProvider();

export function createSpotifyProvider(fetchImpl: typeof fetch = fetch): SpotifyProvider {
  const providerFor = (context?: RequestContext) =>
    createSpotifyProviderImplementation(contextFetch(fetchImpl, context, { preserveUserAgent: true }));
  return {
    getLyrics: (id, token, client, context) => providerFor(context).getLyrics(id, token, client),
    getTrackMetadata: (id, token, client, context) => providerFor(context).getTrackMetadata(id, token, client),
  };
}
