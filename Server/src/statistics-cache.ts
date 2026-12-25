import { clientNetwork } from "./request-boundaries";

export const statisticsDays = (url: URL): number => {
  const days = Number(url.searchParams.get("days"));
  return [7, 30, 90].includes(days) ? days : 30;
};
/** Public aggregate data only; cache keys ignore all unknown query parameters. */
export async function cachedStatistics(request: Request, limiter: RateLimit | undefined,
  generate: (url: URL) => Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  const days = statisticsDays(url);
  const key = new Request(`${url.origin}/stats?days=${days}`);
  const cache = typeof caches === "undefined" ? undefined : await caches.open("lyrics-statistics-v3").catch(() => undefined);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return hit;
  if (!limiter || !(await limiter.limit({ key: clientNetwork(request) })).success) {
    return new Response("Statistics temporarily unavailable", { status: limiter ? 429 : 503, headers: { "Retry-After": "60", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  }
  // A Response body belongs to its workerd request. Only Cache API entries may
  // cross request boundaries; never share an in-flight fetch/body promise.
  const generated = await generate(new URL(key.url));
  const response = new Response(generated.body, generated);
  if (response.ok && !/\bno-store\b/i.test(response.headers.get("Cache-Control") ?? "")) {
    response.headers.set("Cache-Control", "public, max-age=600");
    await cache?.put(key, response.clone()).catch(() => {});
  }
  return response;
}
