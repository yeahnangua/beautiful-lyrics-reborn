import { Abortable, CreateAbortScope, Delay } from "@Universal/Modules/Async.ts"
import { LyricsSessionError } from "../LyricsSession.ts"

export type LyricsLookup<T> = { Value: T | false; ConfirmedMiss?: boolean }
type FailureReason = "auth" | "rate_limited" | "server" | "timeout" | "network" | "response" | "transform" | "unknown"

export class LyricsLoadError extends Error {
	constructor(readonly Reason: FailureReason, readonly RetryAfterMs?: number) {
		super(`Lyrics load failed (${Reason})`)
	}
}

export function LyricsFailureReason(error: unknown): FailureReason {
	if (error instanceof LyricsLoadError) return error.Reason
	if (error instanceof Error && error.name === "TimeoutError") return "timeout"
	return "unknown"
}

function retryDelay(value: string | null) {
	if (!value) return 500
	const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
	return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 500
}

export async function RequestLyrics<T>(
	fetcher: (url: string, init?: RequestInit) => Promise<Response>, url: URL, headers: HeadersInit, parent: AbortSignal, retry: boolean
): Promise<LyricsLookup<T>> {
	const scope = CreateAbortScope(35_000, parent)
	const request = async (): Promise<LyricsLookup<T>> => {
		let response: Response
		try {
			response = await fetcher(url.toString(), { method: "GET", cache: "no-store", headers, signal: scope.Signal })
		} catch (error) {
			scope.Signal.throwIfAborted()
			if (error instanceof LyricsSessionError) {
				throw new LyricsLoadError(error.status === 429 ? "rate_limited" : "auth", error.status === 503 ? 500 : undefined)
			}
			if (error instanceof Error && error.name === "TimeoutError") throw new LyricsLoadError("timeout", 500)
			throw new LyricsLoadError(error instanceof TypeError ? "network" : "unknown", error instanceof TypeError ? 500 : undefined)
		}
		if (!response.ok) {
			const transient = response.status === 502 || response.status === 503
			const retryAfter = transient ? retryDelay(response.headers.get("Retry-After")) : undefined
			void response.body?.cancel().catch(() => {})
			throw new LyricsLoadError(
				response.status === 401 || response.status === 403 ? "auth"
					: response.status === 429 ? "rate_limited" : response.status >= 500 ? "server" : "response",
				retryAfter
			)
		}
		let text: string
		try { text = await response.text() }
		catch { throw new LyricsLoadError("network", 500) }
		if (!text) return { Value: false, ConfirmedMiss: response.headers.get("X-Lyrics-Result") === "none" }
		try {
			const value = JSON.parse(text) as { Type?: unknown; Content?: unknown; Lines?: unknown } | null
			if (!value || (value.Type === "Static" ? !Array.isArray(value.Lines)
				: (value.Type !== "Line" && value.Type !== "Syllable") || !Array.isArray(value.Content))) {
				throw new Error("Invalid lyrics")
			}
			return { Value: value as T }
		} catch { throw new LyricsLoadError("response") }
	}
	try {
		return await Abortable(scope.Signal, request)
	} catch (error) {
		scope.Signal.throwIfAborted()
		if (!(error instanceof LyricsLoadError) || !retry || error.RetryAfterMs === undefined || error.RetryAfterMs >= scope.Remaining()) throw error
		await Delay(error.RetryAfterMs, scope.Signal)
		return await Abortable(scope.Signal, request)
	} finally { scope.Destroy() }
}
