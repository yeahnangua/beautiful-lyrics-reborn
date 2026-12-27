import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { createFullscreenLoader } from '../Spices/AutoUpdate/FullscreenLoader.mjs';
import { lyricsOrigin, lyricsOrigins, selectedLyricsOrigin } from '../Spices/AutoUpdate/LyricsOrigin.ts';
import { createMetricsClient } from '../Spices/AutoUpdate/MetricsClient.mjs';
const bytes = new TextEncoder().encode('export const mountFolia = () => {};');
const hash = createHash('sha256').update(bytes).digest('hex');
const descriptor = { api: 1, sha256: hash, file: `beautiful-lyrics-reborn-fullscreen.${hash.slice(0,16)}.mjs` };
function fixture(fetch, stored) {
  const calls=[],cache=new Map(stored?[[descriptor.file,stored]]:[]);let imports=0,opens=0;
  const runtime={crypto:webcrypto,fetch:async(...args)=>{calls.push(args);return fetch(...args)},
    caches:{async open(){opens++;return {match:async()=>cache.get(descriptor.file)?.clone(),delete:async()=>cache.delete(descriptor.file),put:async(_key,response)=>cache.set(descriptor.file,response),keys:async()=>[]}}},
    URL:{createObjectURL:()=> 'blob:fullscreen',revokeObjectURL(){}},importModule:async()=>{imports++;return {mountFolia(){}}}};
  return {runtime,calls,cache,state:()=>({imports,opens})};
}
test('startup is inert, concurrent clicks share verified load, memory and persistent cache avoid downloads',async()=>{
 const f=fixture(async()=>new Response(bytes));const load=createFullscreenLoader(descriptor,f.runtime);
 assert.deepEqual(f.state(),{imports:0,opens:0});assert.equal(f.calls.length,0);
 const parent=new AbortController();const [a,b]=await Promise.all([load(parent.signal),load(parent.signal)]);
 assert.equal(a.source,'network');assert.equal(b.mountFolia,a.mountFolia);assert.equal(f.state().imports,1);
 await load(parent.signal);assert.equal(f.calls.length,2);
 const second=createFullscreenLoader(descriptor,f.runtime);assert.equal((await second(parent.signal)).source,'cache');assert.equal(f.calls.length,2);
});

for (const winner of lyricsOrigins) {
  test('verified fullscreen body selects ' + winner + ' for future requests and cache hits', async () => {
    const bodies = new Map(lyricsOrigins.map(origin => [origin, Promise.withResolvers()]));
    const f = fixture(async url => ({ ok: true, arrayBuffer: () => bodies.get(new URL(url).origin).promise }));
    const metrics = createMetricsClient(Object.assign(f.runtime, { setInterval() {}, clearInterval() {} }));
    metrics.emit('session');
    const load = createFullscreenLoader(descriptor, f.runtime);
    const signal = new AbortController().signal;
    const pending = load(signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.map(([url]) => new URL(url).origin), lyricsOrigins);
    assert.equal(selectedLyricsOrigin(f.runtime), undefined);
    bodies.get(winner).resolve(bytes);
    await pending;
    const [loser, options] = f.calls.find(([url]) => new URL(url).origin !== winner);
    assert.ok(options.signal.aborted);
    bodies.get(new URL(loser).origin).resolve(bytes);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lyricsOrigin(f.runtime), winner);
    await metrics.flush();
    assert.equal(f.calls.at(-1)[0], winner + '/metrics');
    metrics.destroy();
    const reopened = fixture(() => assert.fail('unexpected download'), f.cache.get(descriptor.file));
    assert.equal((await createFullscreenLoader(descriptor, reopened.runtime)(signal)).source, 'cache');
    assert.equal(selectedLyricsOrigin(reopened.runtime), winner);
  });
}

test('bad mirror bytes and untrusted cached origins cannot select a credential destination', async () => {
  const f = fixture(async url => new Response(url.startsWith(lyricsOrigins[0]) ? 'bad' : bytes));
  const signal = new AbortController().signal;
  await createFullscreenLoader(descriptor, f.runtime)(signal);
  assert.equal(selectedLyricsOrigin(f.runtime), lyricsOrigins[1]);
  const cached = new Response(bytes, { headers: { 'X-Lyrics-Origin': 'https://example.test' } });
  const next = fixture(() => assert.fail('unexpected download'), cached);
  await createFullscreenLoader(descriptor, next.runtime)(signal);
  assert.equal(lyricsOrigin(next.runtime), lyricsOrigins[0]);
});
test('corrupt cache and mirror bytes are rejected; verified CDN fallback is cached',async()=>{
 const f=fixture(async url=>new Response(url.includes('jsdelivr')?bytes:'corrupt'),new Response('corrupt'));
 const loaded=await createFullscreenLoader(descriptor,f.runtime)(new AbortController().signal);
 assert.equal(loaded.source,'network');assert.equal(f.calls.length,3);assert.equal(f.state().imports,1);
 assert.equal(selectedLyricsOrigin(f.runtime), undefined);
 assert.ok(f.calls.every(([,options])=>!options.headers?.['User-Agent']));
});
test('cancellation aborts both mirrors and prevents import; a later opening can retry',async()=>{
 let hang=true;const f=fixture(async(_url,{signal})=>hang?new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})):new Response(bytes));
 const load=createFullscreenLoader(descriptor,f.runtime),controller=new AbortController(),pending=load(controller.signal);
 await new Promise(r=>setImmediate(r));controller.abort();await assert.rejects(pending,{name:'AbortError'});
 assert.equal(f.state().imports,0);assert.ok(f.calls.every(([,o])=>o.signal.aborted));hang=false;
 assert.equal((await load(new AbortController().signal)).source,'network');
});
test('invalid descriptor and unavailable storage cannot bypass checksum validation',async()=>{
 const f=fixture(async()=>new Response(bytes));f.runtime.caches.open=async()=>{throw Error('restricted')};
 assert.equal((await createFullscreenLoader(descriptor,f.runtime)(new AbortController().signal)).source,'network');
 await assert.rejects(createFullscreenLoader({...descriptor,sha256:'0'.repeat(64)},f.runtime)(new AbortController().signal),/descriptor/);
});

test('a cold opening after rollback fetches the descriptor pinned by that main release',async()=>{
 const previousBytes = new TextEncoder().encode('export const mountFolia = () => "previous release";');
 const previousHash = createHash('sha256').update(previousBytes).digest('hex');
 const previous = { api: 1, sha256: previousHash, file: `beautiful-lyrics-reborn-fullscreen.${previousHash.slice(0,16)}.mjs` };
 const f=fixture(async url=>new Response(url.endsWith(previous.file)?previousBytes:bytes));
 f.runtime.caches=undefined;
 await createFullscreenLoader(descriptor,f.runtime)(new AbortController().signal);
 const before=f.calls.length;
 assert.equal((await createFullscreenLoader(previous,f.runtime)(new AbortController().signal)).source,'network');
 assert.ok(f.calls.slice(before).every(([url])=>url.endsWith(previous.file)));
 assert.equal(f.state().imports,2);
});
