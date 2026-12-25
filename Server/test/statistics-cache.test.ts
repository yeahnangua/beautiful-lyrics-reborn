import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedStatistics, statisticsDays } from "../src/statistics-cache";
afterEach(() => vi.unstubAllGlobals());
describe("statistics caching", () => {
  it("bounds public keys to three windows and never caches degraded 200 responses", async () => {
    for (const [input, expected] of [['7', 7], ['30', 30], ['90', 90], ['1', 30], ['31', 30], ['999', 30], ['NaN', 30]]) {
      expect(statisticsDays(new URL('https://stats.test/stats?days=' + input))).toBe(expected);
    }
    const put = vi.fn();
    vi.stubGlobal('caches', { open: async () => ({ match: async () => undefined, put }) });
    const response = await cachedStatistics(new Request('https://stats.test/stats'), { limit: async () => ({ success: true }) },
      async () => Response.json({ metrics: { available: false } }, { headers: { 'Cache-Control': 'no-store' } }));
    expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(put).not.toHaveBeenCalled();
  });
  it("normalizes keys, isolates concurrent misses and reuses public results", async () => {
    const entries = new Map<string,Response>();
    vi.stubGlobal("caches",{open:async()=>({match:async(key:Request)=>entries.get(key.url)?.clone(),put:async(key:Request,value:Response)=>{entries.set(key.url,value)}})});
    let release!:()=>void;
    const ready=new Promise<void>(resolve=>release=resolve);
    const generate=vi.fn(async(url:URL)=>{await ready;return Response.json({days:Number(url.searchParams.get("days"))})});
    const limiter={limit:vi.fn(async()=>({success:true}))};
    const a=cachedStatistics(new Request("https://stats.test/stats?days=30&ignored=a"),limiter,generate);
    const b=cachedStatistics(new Request("https://stats.test/stats?days=30&ignored=b"),limiter,generate);
    await vi.waitFor(()=>expect(generate).toHaveBeenCalledTimes(2));release();
    const responses=await Promise.all([a,b]);
    expect(responses[0]!.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(await responses[1]!.json()).toEqual({days:30});
    await cachedStatistics(new Request("https://stats.test/stats?days=30"),limiter,generate);
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it("does not query analytics for a rate-limited miss or cache failures", async()=>{
    vi.stubGlobal("caches",{open:async()=>({match:async()=>undefined,put:vi.fn()})});
    const generate=vi.fn(async()=>new Response("unavailable",{status:503}));
    expect((await cachedStatistics(new Request("https://stats.test/stats?days=7"),{limit:async()=>({success:false})},generate)).status).toBe(429);
    expect(generate).not.toHaveBeenCalled();
    expect((await cachedStatistics(new Request("https://stats.test/stats?days=7"),{limit:async()=>({success:true})},generate)).status).toBe(503);
  });
});
