import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { Miniflare, Response as RuntimeResponse } from 'miniflare';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { expect, it, vi } from 'vitest';

it('concurrent stats misses keep upstream response I/O inside each workerd request', async () => {
  const dependencies = await Promise.all(['../src/statistics-cache.ts', '../src/request-boundaries.ts'].map(async relative => {
    const path = fileURLToPath(new URL(relative, import.meta.url));
    return { type: 'ESModule' as const, path: path.replace(/\.ts$/, ''), contents: transpileModule(await readFile(path, 'utf8'), {
      compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext }
    }).outputText };
  }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const upstream = vi.fn(async () => { await gate; return RuntimeResponse.json({ days: 30 }); });
  const worker = new Miniflare({
    modulesRoot: fileURLToPath(new URL('../../', import.meta.url)), compatibilityDate: '2026-05-22', outboundService: upstream,
    modules: [{ type: 'ESModule', path: fileURLToPath(new URL('./statistics-runtime-worker.mjs', import.meta.url)),
      contents: `import { cachedStatistics } from '../src/statistics-cache';
        export default {fetch(request) { return cachedStatistics(request, {limit: async () => ({success:true})},
          () => fetch('https://analytics.test/data')); }};` }, ...dependencies]
  });
  const requests: ReturnType<typeof worker.dispatchFetch>[] = [];
  try {
    await worker.ready;
    requests.push(worker.dispatchFetch('https://stats.test/stats?days=30&a=1'), worker.dispatchFetch('https://stats.test/stats?days=30&a=2'));
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2), { timeout: 5000 });
    release();
    const responses = await Promise.all(requests);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(await Promise.all(responses.map(response => response.json()))).toEqual([{ days: 30 }, { days: 30 }]);
    expect((await worker.dispatchFetch('https://stats.test/stats?days=30')).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally { release(); await Promise.allSettled(requests); await worker.dispose(); }
}, 20000);
